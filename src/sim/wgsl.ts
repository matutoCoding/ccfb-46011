// 雾滴推演 compute shader（WGSL）。
// 与 src/core/physics.ts 的 CPU 参考实现保持同一套公式与确定性哈希；
// 格网计数/质量使用 u32 原子加（整数加法与顺序无关），保证同参数两次推演逐格一致。
export const SIM_WGSL = /* wgsl */ `
struct SimUniforms {
  dt: f32,
  time: f32,
  windX: f32,
  windZ: f32,
  windSpeed: f32,
  tempC: f32,
  humidity: f32,
  seedU: u32,
  droneX: f32,
  droneY: f32,
  droneZ: f32,
  droneVX: f32,
  droneVZ: f32,
  droneSpeed: f32,
  sprayOn: f32,
  rotorRadius: f32,
  downwashStrength: f32,
  downwashWidth: f32,
  ejectDown: f32,
  boomHalf: f32,
  gridMinX: f32,
  gridMinZ: f32,
  gridCell: f32,
  terMinX: f32,
  terMinZ: f32,
  terCell: f32,
  domainMinX: f32,
  domainMinZ: f32,
  domainMaxX: f32,
  domainMaxZ: f32,
  maxAge: f32,
  evapK0: f32,
  dMin: f32,
  massUnitNg: f32,
  particleCount: u32,
  gridNx: u32,
  gridNz: u32,
  terNx: u32,
  terNz: u32,
  rotorCount: u32,
  binCount: u32,
  tick: u32,
};

struct Particle {
  px: f32, py: f32, pz: f32,
  vx: f32, vy: f32, vz: f32,
  d: f32, age: f32,
  gen: u32, alive: u32,
};

@group(0) @binding(0) var<uniform> u: SimUniforms;
@group(0) @binding(1) var<storage, read_write> particles: array<Particle>;
@group(0) @binding(2) var<storage, read_write> posOut: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> gridCount: array<atomic<u32>>;
@group(0) @binding(4) var<storage, read_write> gridMass: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read> terrain: array<f32>;
@group(0) @binding(6) var<storage, read> bins: array<vec4<f32>>;

fn hashU32(x: u32) -> u32 {
  var h: u32 = x + 0x9e3779b9u;
  h = (h ^ (h >> 16u)) * 0x85ebca6bu;
  h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
  h = h ^ (h >> 16u);
  return h;
}

fn rand01(seed: u32, index: u32, salt: u32) -> f32 {
  let x: u32 = (seed * 0x27d4eb2du) ^ (index * 0x165667b1u) ^ (salt * 0x9e3779b9u);
  return f32(hashU32(x)) / 4294967296.0;
}

fn sampleDiameter(slot: u32, gen: u32) -> f32 {
  let key: u32 = ((slot + 1u) * 2654435761u) ^ ((gen + 1u) * 2246822507u);
  var total: f32 = 0.0;
  for (var i: u32 = 0u; i < u.binCount; i = i + 1u) {
    total = total + max(0.0, bins[i].z);
  }
  var r: f32 = rand01(u.seedU, key, 1u) * total;
  for (var i: u32 = 0u; i < u.binCount; i = i + 1u) {
    let w: f32 = max(0.0, bins[i].z);
    r = r - w;
    if (r <= 0.0 || i == u.binCount - 1u) {
      let uu: f32 = rand01(u.seedU, key, 2u);
      let lo: f32 = bins[i].x * 0.000001;
      let hi: f32 = bins[i].y * 0.000001;
      return lo + (hi - lo) * uu;
    }
  }
  return 0.0002;
}

fn terrainH(x: f32, z: f32) -> f32 {
  var fx: f32 = (x - u.terMinX) / u.terCell;
  var fz: f32 = (z - u.terMinZ) / u.terCell;
  fx = clamp(fx, 0.0, f32(u.terNx) - 1.001);
  fz = clamp(fz, 0.0, f32(u.terNz) - 1.001);
  let ix: u32 = u32(floor(fx));
  let iz: u32 = u32(floor(fz));
  let tx: f32 = fx - f32(ix);
  let tz: f32 = fz - f32(iz);
  let ix1: u32 = min(ix + 1u, u.terNx - 1u);
  let iz1: u32 = min(iz + 1u, u.terNz - 1u);
  let h00: f32 = terrain[iz * u.terNx + ix];
  let h10: f32 = terrain[iz * u.terNx + ix1];
  let h01: f32 = terrain[iz1 * u.terNx + ix];
  let h11: f32 = terrain[iz1 * u.terNx + ix1];
  return (h00 * (1.0 - tx) + h10 * tx) * (1.0 - tz) + (h01 * (1.0 - tx) + h11 * tx) * tz;
}

fn downwash(p: vec3<f32>) -> vec3<f32> {
  var wx: f32 = 0.0;
  var wy: f32 = 0.0;
  var wz: f32 = 0.0;
  let rotorY: f32 = u.droneY + 0.2;
  let th: f32 = terrainH(p.x, p.z);
  let agl: f32 = p.y - th;
  let gf: f32 = clamp(1.5 - agl / 1.5, 0.0, 1.0);
  for (var k: u32 = 0u; k < u.rotorCount; k = k + 1u) {
    let a: f32 = f32(k) / f32(u.rotorCount) * 6.2831853 + 0.35;
    let rx: f32 = u.droneX + cos(a) * u.rotorRadius;
    let rz: f32 = u.droneZ + sin(a) * u.rotorRadius;
    let dxr: f32 = p.x - rx;
    let dzr: f32 = p.z - rz;
    let r2: f32 = dxr * dxr + dzr * dzr;
    let hBelow: f32 = rotorY - p.y;
    if (hBelow < -2.0) { continue; }
    let hb: f32 = max(0.0, hBelow);
    let sigma: f32 = u.downwashWidth + 0.22 * hb;
    let g: f32 = exp(-r2 / (2.0 * sigma * sigma));
    let decay: f32 = exp(-hb / 7.0);
    let vd: f32 = u.downwashStrength * g * decay;
    wy = wy - vd;
    let r: f32 = sqrt(r2);
    if (r > 0.0001) {
      let spread: f32 = 0.3 * vd * min(1.0, r / sigma) * gf;
      wx = wx + (dxr / r) * spread;
      wz = wz + (dzr / r) * spread;
    }
  }
  return vec3<f32>(wx, wy, wz);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i: u32 = gid.x;
  if (i >= u.particleCount) { return; }
  var p: Particle = particles[i];
  var outPos: vec4<f32> = vec4<f32>(0.0, -1000.0, 0.0, 0.0);

  if (p.alive == 1u) {
    p.age = p.age + u.dt;
    let dw: vec3<f32> = downwash(vec3<f32>(p.px, p.py, p.pz));
    let ux: f32 = u.windX + dw.x;
    let uy: f32 = dw.y;
    let uz: f32 = u.windZ + dw.z;

    let vrx: f32 = p.vx - ux;
    let vry: f32 = p.vy - uy;
    let vrz: f32 = p.vz - uz;
    let s: f32 = sqrt(vrx * vrx + vry * vry + vrz * vrz);

    var tau: f32;
    if (s < 0.001) {
      tau = 1000.0 * p.d * p.d / (18.0 * 1.81e-5);
    } else {
      let re: f32 = 1.225 * s * p.d / 1.81e-5;
      var cd: f32;
      if (re < 1000.0) {
        cd = (24.0 / re) * (1.0 + 0.15 * pow(re, 0.687));
      } else {
        cd = 0.44;
      }
      let kd: f32 = (3.0 * cd * 1.225) / (4.0 * 1000.0 * p.d);
      tau = 1.0 / (kd * max(s, 0.000001));
    }

    let e: f32 = exp(-u.dt / max(tau, 0.00001));
    let eqVy: f32 = uy - 9.81 * tau;
    p.vx = ux + (p.vx - ux) * e;
    p.vy = eqVy + (p.vy - eqVy) * e;
    p.vz = uz + (p.vz - uz) * e;
    p.px = p.px + p.vx * u.dt;
    p.py = p.py + p.vy * u.dt;
    p.pz = p.pz + p.vz * u.dt;

    let kEvap: f32 = u.evapK0 * (1.0 - u.humidity / 100.0) * (1.0 + 0.05 * (u.tempC - 20.0));
    let d2: f32 = p.d * p.d - kEvap * u.dt;

    var terminated: u32 = 0u;
    if (d2 <= u.dMin * u.dMin) {
      terminated = 2u;
    } else {
      p.d = sqrt(d2);
      let th: f32 = terrainH(p.px, p.pz);
      if (p.py <= th + 0.03) {
        p.py = th + 0.02;
        terminated = 1u;
      } else if (p.px < u.domainMinX || p.px > u.domainMaxX ||
                 p.pz < u.domainMinZ || p.pz > u.domainMaxZ || p.py < -2.0) {
        terminated = 3u;
      } else if (p.age > u.maxAge) {
        terminated = 2u;
      }
    }

    if (terminated == 1u) {
      let gx: f32 = floor((p.px - u.gridMinX) / u.gridCell);
      let gz: f32 = floor((p.pz - u.gridMinZ) / u.gridCell);
      if (gx >= 0.0 && gz >= 0.0 && gx < f32(u.gridNx) && gz < f32(u.gridNz)) {
        let idx: u32 = u32(gz) * u.gridNx + u32(gx);
        atomicAdd(&gridCount[idx], 1u);
        let massNg: f32 = 1000.0 * (3.14159265 / 6.0) * p.d * p.d * p.d * 1.0e12;
        let units: u32 = max(1u, u32(round(massNg / u.massUnitNg)));
        atomicAdd(&gridMass[idx], units);
      }
      p.alive = 0u;
      outPos = vec4<f32>(0.0, -1000.0, 0.0, 0.0);
    } else if (terminated == 2u || terminated == 3u) {
      p.alive = 0u;
      outPos = vec4<f32>(0.0, -1000.0, 0.0, 0.0);
    } else {
      outPos = vec4<f32>(p.px, p.py, p.pz, p.d);
    }
  } else {
    if (u.sprayOn > 0.5) {
      p.gen = p.gen + 1u;
      let sd: f32 = sampleDiameter(i, p.gen);
      let key: u32 = ((i + 1u) * 2654435761u) ^ ((p.gen + 1u) * 2246822507u);
      let rLat: f32 = rand01(u.seedU, key, 10u);
      let rLon: f32 = rand01(u.seedU, key, 11u);
      let rY: f32 = rand01(u.seedU, key, 12u);
      let hl: f32 = sqrt(u.droneVX * u.droneVX + u.droneVZ * u.droneVZ);
      let dx: f32 = u.droneVX / max(hl, 0.000001);
      let dz: f32 = u.droneVZ / max(hl, 0.000001);
      let rx: f32 = -dz;
      let rz: f32 = dx;
      let lat: f32 = (rLat * 2.0 - 1.0) * u.boomHalf;
      let lon: f32 = (rLon * 2.0 - 1.0) * 0.4;
      p.px = u.droneX + rx * lat + dx * lon;
      p.pz = u.droneZ + rz * lat + dz * lon;
      p.py = u.droneY + rY * 0.25;
      p.vx = u.droneVX + (rand01(u.seedU, key, 13u) * 2.0 - 1.0) * 0.3;
      p.vz = u.droneVZ + (rand01(u.seedU, key, 14u) * 2.0 - 1.0) * 0.3;
      p.vy = -u.ejectDown;
      p.d = sd;
      p.age = 0.0;
      p.alive = 1u;
      outPos = vec4<f32>(p.px, p.py, p.pz, p.d);
    } else {
      outPos = vec4<f32>(0.0, -1000.0, 0.0, 0.0);
    }
  }

  particles[i] = p;
  posOut[i] = outPos;
}
`;

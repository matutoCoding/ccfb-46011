// 雾滴飘移物理模型（CPU 参考实现与 WGSL compute shader 严格对应）。
// 所有随机性来自确定性哈希 hashU32/rand01(seed, slot, gen, salt)，
// 因此同一 seed + 同一固定 tick 序列，两次推演的格网累加结果逐整数一致。
import type { SimConfig, Weather, Route } from './types';
import { dirFromWindDeg } from './geo';
import { rand01 } from './rng';

export const G = 9.81;
export const RHO_AIR = 1.225; // kg/m³
export const MU_AIR = 1.81e-5; // Pa·s
export const RHO_WATER = 1000; // kg/m³
export const D_MIN_M = 18e-6; // 小于此粒径视为蒸发消失
export const MASS_UNIT_NG = 10; // 格网质量定点单位：10 ng
export const MAX_AGE_S = 24; // 单颗雾滴最大寿命（兜底）
export const SETTLE_TAIL_S = 10; // 航线结束后继续沉降的时间

/** 蒸发 d² 律系数基准 m²/s（随温湿度修正） */
export const EVAP_K0 = 1.15e-9;

export interface Env {
  dt: number;
  time: number;
  windX: number;
  windZ: number;
  windSpeed: number;
  tempC: number;
  humidity: number;
  seed: number;
  droneX: number;
  droneY: number;
  droneZ: number;
  droneVX: number;
  droneVZ: number;
  droneSpeed: number;
  sprayOn: number; // 0/1
  rotorCount: number;
  rotorRadius: number;
  downwashStrength: number;
  downwashWidth: number;
  ejectDown: number;
  boomHalf: number;
  gridMinX: number;
  gridMinZ: number;
  gridCell: number;
  gridNx: number;
  gridNz: number;
  terMinX: number;
  terMinZ: number;
  terCell: number;
  terNx: number;
  terNz: number;
  domainMinX: number;
  domainMinZ: number;
  domainMaxX: number;
  domainMaxZ: number;
  maxAge: number;
  binsLo: Float64Array;
  binsHi: Float64Array;
  binsW: Float64Array;
  binCount: number;
  terrain: Float32Array;
}

export function windVector(w: Weather): { x: number; z: number } {
  const d = dirFromWindDeg(w.windDirDeg);
  return { x: d.x * w.windSpeed, z: d.z * w.windSpeed };
}

/** 双线性采样高程（与 WGSL terrainH 对应） */
export function sampleTerrain(ter: Float32Array, nx: number, nz: number, minX: number, minZ: number, cell: number, x: number, z: number): number {
  let fx = (x - minX) / cell;
  let fz = (z - minZ) / cell;
  fx = Math.max(0, Math.min(nx - 1.001, fx));
  fz = Math.max(0, Math.min(nz - 1.001, fz));
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const h00 = ter[iz * nx + ix];
  const h10 = ter[iz * nx + Math.min(nx - 1, ix + 1)];
  const h01 = ter[Math.min(nz - 1, iz + 1) * nx + ix];
  const h11 = ter[Math.min(nz - 1, iz + 1) * nx + Math.min(nx - 1, ix + 1)];
  return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
}

export interface RouteTrack {
  cum: Float64Array; // 每段起点累计长度
  total: number;
}

export function buildRouteTrack(route: Route): RouteTrack {
  const cum = new Float64Array(route.segments.length + 1);
  for (let i = 0; i < route.segments.length; i++) {
    const s = route.segments[i];
    cum[i + 1] = cum[i] + Math.hypot(s.bx - s.ax, s.bz - s.az);
  }
  return { cum, total: cum[route.segments.length] };
}

export interface DroneState {
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  speed: number;
  spray: boolean;
  dist: number;
  segIndex: number;
  kind: string;
}

/** 按沿航线距离采样无人机状态（y 由调用方用地形+高度填充） */
export function sampleRoute(track: RouteTrack, route: Route, dist: number, heightM: number, terrainAt: (x: number, z: number) => number): DroneState {
  const d = Math.max(0, Math.min(track.total, dist));
  // 二分找段
  let lo = 0;
  let hi = route.segments.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (track.cum[mid] <= d) lo = mid;
    else hi = mid - 1;
  }
  const seg = route.segments[lo];
  const segLen = track.cum[lo + 1] - track.cum[lo] || 1e-9;
  const t = Math.max(0, Math.min(1, (d - track.cum[lo]) / segLen));
  const x = seg.ax + (seg.bx - seg.ax) * t;
  const z = seg.az + (seg.bz - seg.az) * t;
  const dx = (seg.bx - seg.ax) / segLen;
  const dz = (seg.bz - seg.az) / segLen;
  const speed = route.speedMs;
  const groundH = terrainAt(x, z);
  return {
    x,
    y: groundH + heightM,
    z,
    vx: dx * speed,
    vz: dz * speed,
    speed,
    spray: seg.spray,
    dist: d,
    segIndex: lo,
    kind: seg.kind,
  };
}

/** 由 SimConfig 构造每 tick 环境（drone 部分每 tick 更新） */
export function makeBaseEnv(cfg: SimConfig, gridNx: number, gridNz: number, gridMinX: number, gridMinZ: number, gridCell: number, domain: { minX: number; minZ: number; maxX: number; maxZ: number }): Env {
  const w = windVector(cfg.weather);
  const nozzle = cfg.nozzle;
  const binsLo = new Float64Array(16);
  const binsHi = new Float64Array(16);
  const binsW = new Float64Array(16);
  const n = Math.min(16, nozzle.bins.length);
  for (let i = 0; i < n; i++) {
    binsLo[i] = nozzle.bins[i].loUm;
    binsHi[i] = nozzle.bins[i].hiUm;
    binsW[i] = nozzle.bins[i].weight;
  }
  const dem = cfg.plot.dem;
  return {
    dt: cfg.spray.dt,
    time: 0,
    windX: w.x,
    windZ: w.z,
    windSpeed: cfg.weather.windSpeed,
    tempC: cfg.weather.tempC,
    humidity: cfg.weather.humidityPct,
    seed: cfg.spray.seed >>> 0,
    droneX: 0, droneY: 0, droneZ: 0, droneVX: 0, droneVZ: 0, droneSpeed: cfg.spray.speedMs,
    sprayOn: 0,
    rotorCount: cfg.aircraft.rotorCount,
    rotorRadius: cfg.aircraft.rotorRadiusM,
    downwashStrength: cfg.aircraft.downwashStrength,
    downwashWidth: cfg.aircraft.downwashWidth,
    ejectDown: cfg.spray.ejectDownMs,
    boomHalf: cfg.spray.swathM * 0.42,
    gridMinX, gridMinZ, gridCell, gridNx, gridNz,
    terMinX: dem.minX, terMinZ: dem.minZ, terCell: dem.cell, terNx: dem.nx, terNz: dem.nz,
    domainMinX: domain.minX, domainMinZ: domain.minZ, domainMaxX: domain.maxX, domainMaxZ: domain.maxZ,
    maxAge: MAX_AGE_S,
    binsLo, binsHi, binsW, binCount: n,
    terrain: dem.heights instanceof Float32Array ? dem.heights : Float32Array.from(dem.heights),
  };
}

/** 确定性粒径采样（米）。key 已包含 slot 与 generation */
export function sampleDiameterM(env: Env, slot: number, gen: number): number {
  const key = (Math.imul(slot + 1, 2654435761) ^ Math.imul(gen + 1, 2246822507)) >>> 0;
  let total = 0;
  for (let i = 0; i < env.binCount; i++) total += Math.max(0, env.binsW[i]);
  const r = rand01(env.seed, key, 1) * total;
  let acc = 0;
  for (let i = 0; i < env.binCount; i++) {
    const w = Math.max(0, env.binsW[i]);
    acc += w;
    if (r <= acc || i === env.binCount - 1) {
      const u = rand01(env.seed, key, 2);
      const lo = env.binsLo[i] * 1e-6;
      const hi = env.binsHi[i] * 1e-6;
      return lo + (hi - lo) * u;
    }
  }
  return 200e-6;
}

/** 下洗气流场（返回空气速度增量 m/s，y 向上）。与 WGSL downwash 对应 */
export function downwashVelocity(env: Env, px: number, py: number, pz: number, out: { x: number; y: number; z: number }): void {
  let wx = 0;
  let wy = 0;
  let wz = 0;
  const rotorY = env.droneY + 0.2;
  const th = sampleTerrain(env.terrain, env.terNx, env.terNz, env.terMinX, env.terMinZ, env.terCell, px, pz);
  const agl = py - th;
  const groundFactor = Math.max(0, Math.min(1, 1.5 - agl / 1.5));
  for (let k = 0; k < env.rotorCount; k++) {
    const a = (k / env.rotorCount) * Math.PI * 2 + 0.35;
    const rx = env.droneX + Math.cos(a) * env.rotorRadius;
    const rz = env.droneZ + Math.sin(a) * env.rotorRadius;
    const dxr = px - rx;
    const dzr = pz - rz;
    const r2 = dxr * dxr + dzr * dzr;
    const hBelow = rotorY - py;
    if (hBelow < -2) continue;
    const hb = Math.max(0, hBelow);
    const sigma = env.downwashWidth + 0.22 * hb;
    const g = Math.exp(-r2 / (2 * sigma * sigma));
    const decay = Math.exp(-hb / 7.0);
    const vd = env.downwashStrength * g * decay;
    wy -= vd;
    const r = Math.sqrt(r2);
    if (r > 1e-4) {
      const spread = 0.3 * vd * Math.min(1, r / sigma) * groundFactor;
      wx += (dxr / r) * spread;
      wz += (dzr / r) * spread;
    }
  }
  out.x = wx;
  out.y = wy;
  out.z = wz;
}

export interface ParticleState {
  px: number; py: number; pz: number;
  vx: number; vy: number; vz: number;
  d: number;
  age: number;
  gen: number;
  alive: number;
}

export type Termination = 0 | 'land' | 'evap' | 'out';

/**
 * 推进单颗雾滴一个固定步长。返回终止类型（0 表示仍存活）。
 * 严格对应 WGSL main 中的积分段。
 */
export function integrateParticle(p: ParticleState, env: Env, slot: number): Termination {
  const dt = env.dt;
  p.age += dt;
  const d = p.d;

  // 空气速度 = 环境风 + 旋翼下洗
  const dw = { x: 0, y: 0, z: 0 };
  downwashVelocity(env, p.px, p.py, p.pz, dw);
  const ux = env.windX + dw.x;
  const uy = dw.y; // 环境风无垂直分量
  const uz = env.windZ + dw.z;

  // 阻力松弛时间（Schiller-Naumann 线性化）
  const vrx = p.vx - ux;
  const vry = p.vy - uy;
  const vrz = p.vz - uz;
  const s = Math.hypot(vrx, vry, vrz);
  let tau: number;
  if (s < 1e-3) {
    tau = (RHO_WATER * d * d) / (18 * MU_AIR);
  } else {
    const re = (RHO_AIR * s * d) / MU_AIR;
    let cd: number;
    if (re < 1000) {
      cd = (24 / re) * (1 + 0.15 * Math.pow(re, 0.687));
    } else {
      cd = 0.44;
    }
    const kd = (3 * cd * RHO_AIR) / (4 * RHO_WATER * d); // 1/m
    tau = 1 / (kd * s);
  }

  // 指数松弛（大 dt 稳定）：v -> vEq，vEq = U + 重力终端
  const e = Math.exp(-dt / Math.max(tau, 1e-5));
  const eqVy = uy - G * tau;
  p.vx = ux + (p.vx - ux) * e;
  p.vy = eqVy + (p.vy - eqVy) * e;
  p.vz = uz + (p.vz - uz) * e;

  p.px += p.vx * dt;
  p.py += p.vy * dt;
  p.pz += p.vz * dt;

  // 蒸发（d² 律）
  const kEvap = EVAP_K0 * (1 - env.humidity / 100) * (1 + 0.05 * (env.tempC - 20));
  const d2 = d * d - kEvap * dt;
  if (d2 <= D_MIN_M * D_MIN_M) {
    return 'evap';
  }
  p.d = Math.sqrt(d2);

  // 地形碰撞
  const th = sampleTerrain(env.terrain, env.terNx, env.terNz, env.terMinX, env.terMinZ, env.terCell, p.px, p.pz);
  if (p.py <= th + 0.03) {
    p.py = th + 0.02;
    return 'land';
  }

  // 出域
  if (p.px < env.domainMinX || p.px > env.domainMaxX || p.pz < env.domainMinZ || p.pz > env.domainMaxZ || p.py < -2) {
    return 'out';
  }

  // 寿命兜底
  if (p.age > env.maxAge) {
    return 'evap';
  }
  return 0;
}

/** 在无人机喷嘴处生成一颗新雾滴（确定性） */
export function spawnParticle(p: ParticleState, env: Env, slot: number, drone: DroneState): void {
  p.gen += 1;
  p.d = sampleDiameterM(env, slot, p.gen);
  const key = (Math.imul(slot + 1, 2654435761) ^ Math.imul(p.gen + 1, 2246822507)) >>> 0;
  const rLat = rand01(env.seed, key, 10);
  const rLon = rand01(env.seed, key, 11);
  const rY = rand01(env.seed, key, 12);
  // 航向单位向量与右侧向量（x 东 z 南）
  const hl = Math.hypot(drone.vx, drone.vz) || 1;
  const dx = drone.vx / hl;
  const dz = drone.vz / hl;
  const rx = -dz; // 面向航向的右侧
  const rz = dx;
  const lat = (rLat * 2 - 1) * env.boomHalf;
  const lon = (rLon * 2 - 1) * 0.4;
  p.px = drone.x + rx * lat + dx * lon;
  p.pz = drone.z + rz * lat + dz * lon;
  p.py = drone.y + rY * 0.25;
  p.vx = drone.vx + (rand01(env.seed, key, 13) * 2 - 1) * 0.3;
  p.vz = drone.vz + (rand01(env.seed, key, 14) * 2 - 1) * 0.3;
  p.vy = -env.ejectDown;
  p.age = 0;
  p.alive = 1;
}

/** 雾滴质量（ng） */
export function dropletMassNg(diameterM: number): number {
  const v = (Math.PI / 6) * diameterM ** 3;
  return RHO_WATER * v * 1e12; // kg -> ng
}

/** 格网坐标索引；不在格网内返回 -1 */
export function gridIndex(env: Env, x: number, z: number): number {
  const ix = Math.floor((x - env.gridMinX) / env.gridCell);
  const iz = Math.floor((z - env.gridMinZ) / env.gridCell);
  if (ix < 0 || iz < 0 || ix >= env.gridNx || iz >= env.gridNz) return -1;
  return iz * env.gridNx + ix;
}

// CPU 参考仿真引擎：与 WGSL compute shader 同一物理模型、同一确定性哈希。
// 用于无 WebGPU 环境的回退、Node 自检、性能基线测量与种子记录生成。
import type { SimConfig, GridRaw } from '../core/types';
import {
  makeBaseEnv, buildRouteTrack, sampleRoute, integrateParticle, spawnParticle,
  dropletMassNg, gridIndex, MASS_UNIT_NG, windVector, type Env, type ParticleState, type DroneState,
} from '../core/physics';
import { chooseGrid, computeDomain } from '../core/analysis';
import { gridChecksum } from '../core/analysis';

export interface EngineTiming {
  avgMs: number;
  p95Ms: number;
  maxMs: number;
  samples: number;
}

export interface SimEngine {
  readonly kind: 'webgpu' | 'cpu';
  readonly N: number;
  readonly cfg: SimConfig;
  time: number;
  ticks: number;
  landed: number;
  evaporated: number;
  outOfDomain: number;
  readonly renderPositions: Float32Array; // N*3，供 Three 渲染
  step(): void;
  reset(): void;
  readGrid(): Promise<GridRaw> | GridRaw;
  checksum(): Promise<string> | string;
  benchmark(ticks?: number): Promise<EngineTiming> | EngineTiming;
  dispose(): void;
  /** GPU 异步读回位置；CPU 为空操作 */
  pollReadback(): void;
  /** 等待在途 GPU 工作完成（CPU 为 noop） */
  flush(): Promise<void> | void;
}

export class CpuSimEngine implements SimEngine {
  readonly kind = 'cpu' as const;
  readonly N: number;
  readonly cfg: SimConfig;
  time = 0;
  ticks = 0;
  landed = 0;
  evaporated = 0;
  outOfDomain = 0;
  readonly renderPositions: Float32Array;

  private env: Env;
  private track;
  private raw: GridRaw;
  // SoA 粒子状态
  private px: Float64Array;
  private py: Float64Array;
  private pz: Float64Array;
  private vx: Float64Array;
  private vy: Float64Array;
  private vz: Float64Array;
  private diam: Float64Array;
  private age: Float64Array;
  private gen: Uint32Array;
  private alive: Uint8Array;
  private tmp: ParticleState;

  constructor(cfg: SimConfig) {
    this.cfg = cfg;
    this.N = cfg.spray.particleCount;
    const domain = computeDomain(cfg.plot, cfg.weather.windSpeed);
    const g = chooseGrid(domain, cfg.gridMaxCells);
    this.raw = {
      nx: g.nx, nz: g.nz, minX: g.minX, minZ: g.minZ, cell: g.cell,
      count: new Uint32Array(g.nx * g.nz),
      massNg: new Uint32Array(g.nx * g.nz), // 存质量单位数（1 单位 = 10ng）
    };
    this.env = makeBaseEnv(cfg, g.nx, g.nz, g.minX, g.minZ, g.cell, domain);
    this.track = buildRouteTrack(cfg.route);
    this.px = new Float64Array(this.N);
    this.py = new Float64Array(this.N);
    this.pz = new Float64Array(this.N);
    this.vx = new Float64Array(this.N);
    this.vy = new Float64Array(this.N);
    this.vz = new Float64Array(this.N);
    this.diam = new Float64Array(this.N);
    this.age = new Float64Array(this.N);
    this.gen = new Uint32Array(this.N);
    this.alive = new Uint8Array(this.N);
    this.renderPositions = new Float32Array(this.N * 3);
    this.tmp = { px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, d: 0, age: 0, gen: 0, alive: 0 };
    for (let i = 0; i < this.N; i++) this.renderPositions[i * 3 + 1] = -1000;
  }

  reset(): void {
    this.time = 0;
    this.ticks = 0;
    this.landed = 0;
    this.evaporated = 0;
    this.outOfDomain = 0;
    this.raw.count.fill(0);
    this.raw.massNg.fill(0);
    this.alive.fill(0);
    this.gen.fill(0);
    this.age.fill(0);
    for (let i = 0; i < this.N; i++) this.renderPositions[i * 3 + 1] = -1000;
  }

  private writeEnvDrone(): DroneState {
    const drone = sampleRoute(
      this.track, this.cfg.route, this.time * this.cfg.spray.speedMs,
      this.cfg.spray.heightM,
      (x, z) => {
        const dem = this.cfg.plot.dem;
        // 内联双线性采样避免闭包开销
        let fx = (x - dem.minX) / dem.cell;
        let fz = (z - dem.minZ) / dem.cell;
        fx = Math.max(0, Math.min(dem.nx - 1.001, fx));
        fz = Math.max(0, Math.min(dem.nz - 1.001, fz));
        const ix = Math.floor(fx);
        const iz = Math.floor(fz);
        const tx = fx - ix;
        const tz = fz - iz;
        const h = dem.heights;
        const at = (ix2: number, iz2: number) => h[iz2 * dem.nx + ix2] as number;
        const h00 = at(ix, iz);
        const h10 = at(Math.min(dem.nx - 1, ix + 1), iz);
        const h01 = at(ix, Math.min(dem.nz - 1, iz + 1));
        const h11 = at(Math.min(dem.nx - 1, ix + 1), Math.min(dem.nz - 1, iz + 1));
        return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
      },
    );
    const e = this.env;
    e.time = this.time;
    e.droneX = drone.x;
    e.droneY = drone.y;
    e.droneZ = drone.z;
    e.droneVX = drone.vx;
    e.droneVZ = drone.vz;
    e.droneSpeed = drone.speed;
    e.sprayOn = drone.spray ? 1 : 0;
    return drone;
  }

  step(): void {
    // 实时同步天气/步长（UI 滑块直接改 cfg.weather / cfg.spray）
    const e0 = this.env;
    const w = windVector(this.cfg.weather);
    e0.windX = w.x;
    e0.windZ = w.z;
    e0.windSpeed = this.cfg.weather.windSpeed;
    e0.tempC = this.cfg.weather.tempC;
    e0.humidity = this.cfg.weather.humidityPct;
    e0.dt = this.cfg.spray.dt;
    e0.ejectDown = this.cfg.spray.ejectDownMs;
    e0.boomHalf = this.cfg.spray.swathM * 0.42;
    const drone = this.writeEnvDrone();
    const e = this.env;
    const rp = this.renderPositions;
    for (let i = 0; i < this.N; i++) {
      const i3 = i * 3;
      if (this.alive[i] === 1) {
        const p = this.tmp;
        p.px = this.px[i]; p.py = this.py[i]; p.pz = this.pz[i];
        p.vx = this.vx[i]; p.vy = this.vy[i]; p.vz = this.vz[i];
        p.d = this.diam[i]; p.age = this.age[i]; p.gen = this.gen[i]; p.alive = 1;
        const term = integrateParticle(p, e, i);
        this.px[i] = p.px; this.py[i] = p.py; this.pz[i] = p.pz;
        this.vx[i] = p.vx; this.vy[i] = p.vy; this.vz[i] = p.vz;
        this.diam[i] = p.d; this.age[i] = p.age; this.gen[i] = p.gen;
        if (term === 'land') {
          const idx = gridIndex(e, p.px, p.pz);
          if (idx >= 0) {
            const massNg = dropletMassNg(p.d);
            const units = Math.max(1, Math.round(massNg / MASS_UNIT_NG));
            this.raw.count[idx] = (this.raw.count[idx] + 1) >>> 0;
            this.raw.massNg[idx] = (this.raw.massNg[idx] + units) >>> 0;
          }
          this.landed++;
          this.alive[i] = 0;
          rp[i3] = 0; rp[i3 + 1] = -1000; rp[i3 + 2] = 0;
          continue;
        }
        if (term === 'evap') {
          this.evaporated++;
          this.alive[i] = 0;
          rp[i3 + 1] = -1000;
          continue;
        }
        if (term === 'out') {
          this.outOfDomain++;
          this.alive[i] = 0;
          rp[i3 + 1] = -1000;
          continue;
        }
        rp[i3] = p.px; rp[i3 + 1] = p.py; rp[i3 + 2] = p.pz;
      } else if (e.sprayOn > 0.5) {
        const p = this.tmp;
        p.px = 0; p.py = 0; p.pz = 0; p.vx = 0; p.vy = 0; p.vz = 0;
        p.d = 200e-6; p.age = 0; p.gen = this.gen[i]; p.alive = 0;
        spawnParticle(p, e, i, drone);
        this.px[i] = p.px; this.py[i] = p.py; this.pz[i] = p.pz;
        this.vx[i] = p.vx; this.vy[i] = p.vy; this.vz[i] = p.vz;
        this.diam[i] = p.d; this.age[i] = 0; this.gen[i] = p.gen; this.alive[i] = 1;
        rp[i3] = p.px; rp[i3 + 1] = p.py; rp[i3 + 2] = p.pz;
      } else {
        rp[i3 + 1] = -1000;
      }
    }
    this.time += e.dt;
    this.ticks++;
  }

  pollReadback(): void {
    // CPU 直接使用 renderPositions
  }

  readGrid(): GridRaw {
    return this.raw;
  }

  checksum(): string {
    return gridChecksum(this.raw);
  }

  benchmark(ticks = 60): EngineTiming {
    this.reset();
    for (let i = 0; i < 10; i++) this.step(); // 预热（含首批发射）
    const samples: number[] = [];
    for (let i = 0; i < ticks; i++) {
      const t0 = performance.now();
      this.step();
      samples.push(performance.now() - t0);
    }
    samples.sort((a, b) => a - b);
    const avg = samples.reduce((s, x) => s + x, 0) / samples.length;
    return {
      avgMs: avg,
      p95Ms: samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))],
      maxMs: samples[samples.length - 1],
      samples: ticks,
    };
  }

  dispose(): void {
    // 无资源
  }

  async flush(): Promise<void> {
    // CPU 同步执行，无需等待
  }
}

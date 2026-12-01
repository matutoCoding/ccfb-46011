// 引擎共享装配：格网几何、无人机轨迹采样（CPU/GPU 引擎一致）。
import type { SimConfig, GridRaw } from '../core/types';
import { chooseGrid, computeDomain } from '../core/analysis';
import { buildRouteTrack, sampleRoute, type RouteTrack } from '../core/physics';

export interface GridSetup {
  domain: { minX: number; minZ: number; maxX: number; maxZ: number };
  nx: number;
  nz: number;
  cell: number;
  minX: number;
  minZ: number;
  raw: GridRaw;
}

export function buildGridSetup(cfg: SimConfig): GridSetup {
  const domain = computeDomain(cfg.plot, cfg.weather.windSpeed);
  const g = chooseGrid(domain, cfg.gridMaxCells);
  return {
    domain,
    nx: g.nx,
    nz: g.nz,
    cell: g.cell,
    minX: g.minX,
    minZ: g.minZ,
    raw: {
      nx: g.nx, nz: g.nz, minX: g.minX, minZ: g.minZ, cell: g.cell,
      count: new Uint32Array(g.nx * g.nz),
      massNg: new Uint32Array(g.nx * g.nz),
    },
  };
}

export function buildTrack(cfg: SimConfig): RouteTrack {
  return buildRouteTrack(cfg.route);
}

/** 地形高度查询（与 physics.sampleTerrain 相同的双线性） */
export function terrainHeightAt(cfg: SimConfig, x: number, z: number): number {
  const dem = cfg.plot.dem;
  const h = dem.heights instanceof Float32Array ? dem.heights : Float32Array.from(dem.heights);
  let fx = (x - dem.minX) / dem.cell;
  let fz = (z - dem.minZ) / dem.cell;
  fx = Math.max(0, Math.min(dem.nx - 1.001, fx));
  fz = Math.max(0, Math.min(dem.nz - 1.001, fz));
  const ix = Math.floor(fx);
  const iz = Math.floor(fz);
  const tx = fx - ix;
  const tz = fz - iz;
  const at = (ix2: number, iz2: number) => h[iz2 * dem.nx + ix2];
  const h00 = at(ix, iz);
  const h10 = at(Math.min(dem.nx - 1, ix + 1), iz);
  const h01 = at(ix, Math.min(dem.nz - 1, iz + 1));
  const h11 = at(Math.min(dem.nx - 1, ix + 1), Math.min(dem.nz - 1, iz + 1));
  return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
}

export function sampleDrone(cfg: SimConfig, track: RouteTrack, time: number) {
  return sampleRoute(track, cfg.route, time * cfg.spray.speedMs, cfg.spray.heightM, (x, z) => terrainHeightAt(cfg, x, z));
}

/** 均匀缓冲布局偏移（必须与 wgsl.ts 中 SimUniforms 字段顺序一致） */
export const UNIFORM_LAYOUT: { name: string; offset: number; kind: 'f32' | 'u32' }[] = [
  { name: 'dt', offset: 0, kind: 'f32' },
  { name: 'time', offset: 4, kind: 'f32' },
  { name: 'windX', offset: 8, kind: 'f32' },
  { name: 'windZ', offset: 12, kind: 'f32' },
  { name: 'windSpeed', offset: 16, kind: 'f32' },
  { name: 'tempC', offset: 20, kind: 'f32' },
  { name: 'humidity', offset: 24, kind: 'f32' },
  { name: 'seedU', offset: 28, kind: 'u32' },
  { name: 'droneX', offset: 32, kind: 'f32' },
  { name: 'droneY', offset: 36, kind: 'f32' },
  { name: 'droneZ', offset: 40, kind: 'f32' },
  { name: 'droneVX', offset: 44, kind: 'f32' },
  { name: 'droneVZ', offset: 48, kind: 'f32' },
  { name: 'droneSpeed', offset: 52, kind: 'f32' },
  { name: 'sprayOn', offset: 56, kind: 'f32' },
  { name: 'rotorRadius', offset: 60, kind: 'f32' },
  { name: 'downwashStrength', offset: 64, kind: 'f32' },
  { name: 'downwashWidth', offset: 68, kind: 'f32' },
  { name: 'ejectDown', offset: 72, kind: 'f32' },
  { name: 'boomHalf', offset: 76, kind: 'f32' },
  { name: 'gridMinX', offset: 80, kind: 'f32' },
  { name: 'gridMinZ', offset: 84, kind: 'f32' },
  { name: 'gridCell', offset: 88, kind: 'f32' },
  { name: 'terMinX', offset: 92, kind: 'f32' },
  { name: 'terMinZ', offset: 96, kind: 'f32' },
  { name: 'terCell', offset: 100, kind: 'f32' },
  { name: 'domainMinX', offset: 104, kind: 'f32' },
  { name: 'domainMinZ', offset: 108, kind: 'f32' },
  { name: 'domainMaxX', offset: 112, kind: 'f32' },
  { name: 'domainMaxZ', offset: 116, kind: 'f32' },
  { name: 'maxAge', offset: 120, kind: 'f32' },
  { name: 'evapK0', offset: 124, kind: 'f32' },
  { name: 'dMin', offset: 128, kind: 'f32' },
  { name: 'massUnitNg', offset: 132, kind: 'f32' },
  { name: 'particleCount', offset: 136, kind: 'u32' },
  { name: 'gridNx', offset: 140, kind: 'u32' },
  { name: 'gridNz', offset: 144, kind: 'u32' },
  { name: 'terNx', offset: 148, kind: 'u32' },
  { name: 'terNz', offset: 152, kind: 'u32' },
  { name: 'rotorCount', offset: 156, kind: 'u32' },
  { name: 'binCount', offset: 160, kind: 'u32' },
  { name: 'tick', offset: 164, kind: 'u32' },
];

export const UNIFORM_BYTES = 256;
export const PARTICLE_STRIDE = 40; // 7 f32 + 2 u32
export const MASS_UNIT_NG = 10;

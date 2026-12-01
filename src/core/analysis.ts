// 沉积分析：格网标定、覆盖率、均匀度 CV、敏感区报警、漂移衰减曲线与安全缓冲反推。
import type {
  GridRaw, GridSnapshot, Plot, Route, SimConfig, RunSummary, SensitiveResult, DriftBin, Vec2,
} from './types';
import { pointInPolygon, polygonCentroid, dist, boundsOf } from './geo';
import { cyrb53 } from './rng';
import { windVector } from './physics';

export const COUNT_COVER_THRESHOLD = 6; // 每个 2m 级格网内达到该雾滴数计为覆盖

/** 原始定点格网 → 标定后的密度快照（按施药总量质量守恒标定） */
export function buildGridSnapshot(raw: GridRaw, appliedG: number): GridSnapshot {
  const n = raw.nx * raw.nz;
  let sumMassUnits = 0;
  let sumCount = 0;
  for (let i = 0; i < n; i++) {
    sumMassUnits += raw.massNg[i]; // 注意：massNg 数组里存的是“质量单位数”(每单位 10ng)
    sumCount += raw.count[i];
  }
  const simMassG = (sumMassUnits * 10) / 1e9; // 单位 10ng → g
  const k = simMassG > 1e-12 ? appliedG / simMassG : 1;
  const cellArea = raw.cell * raw.cell;
  const density = new Array<number>(n);
  const count = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const massG = (raw.massNg[i] * 10) / 1e9;
    density[i] = (massG * k) / cellArea; // g/m²
    count[i] = raw.count[i];
  }
  return {
    nx: raw.nx, nz: raw.nz, minX: raw.minX, minZ: raw.minZ, cell: raw.cell,
    density, count, calibrationK: k,
  };
}

/** 格网校验和（两次推演一致性比对） */
export function gridChecksum(raw: GridRaw): string {
  let s = '';
  // 分块拼接，避免超大字符串；cyrb53 对长串也可处理，这里采样+全量混合
  for (let i = 0; i < raw.count.length; i += 1) {
    s += raw.count[i].toString(16) + ',' + raw.massNg[i].toString(16) + ';';
  }
  return cyrb53(s, 0x5eed);
}

function cellCenter(g: GridSnapshot, ix: number, iz: number): { x: number; z: number } {
  return { x: g.minX + (ix + 0.5) * g.cell, z: g.minZ + (iz + 0.5) * g.cell };
}

/** 地块内覆盖率与均匀度 CV（密度先做 3×3 平滑以抑制格网蒙特卡洛噪声） */
export function plotUniformity(g: GridSnapshot, plot: Plot): { coveragePct: number; cvPct: number; meanDensityGM2: number; plotCells: number; coveredCells: number } {
  // 3×3 盒式平滑密度
  const sm = new Float64Array(g.nx * g.nz);
  for (let iz = 0; iz < g.nz; iz++) {
    for (let ix = 0; ix < g.nx; ix++) {
      let sum = 0;
      let n = 0;
      for (let dz = -1; dz <= 1; dz++) {
        const zz = iz + dz;
        if (zz < 0 || zz >= g.nz) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = ix + dx;
          if (xx < 0 || xx >= g.nx) continue;
          sum += g.density[zz * g.nx + xx];
          n++;
        }
      }
      sm[iz * g.nx + ix] = sum / n;
    }
  }
  let plotCells = 0;
  let coveredCells = 0;
  let sum = 0;
  let sum2 = 0;
  const vals: number[] = [];
  for (let iz = 0; iz < g.nz; iz++) {
    for (let ix = 0; ix < g.nx; ix++) {
      const c = cellCenter(g, ix, iz);
      if (!pointInPolygon(c, plot.boundary)) continue;
      plotCells++;
      const idx = iz * g.nx + ix;
      const dens = sm[idx];
      const cnt = g.count[idx];
      if (cnt >= COUNT_COVER_THRESHOLD) coveredCells++;
      if (cnt > 0) {
        sum += dens;
        sum2 += dens * dens;
        vals.push(dens);
      }
    }
  }
  const coveragePct = plotCells > 0 ? (coveredCells / plotCells) * 100 : 0;
  const mean = vals.length ? sum / vals.length : 0;
  const variance = vals.length > 1 ? Math.max(0, sum2 / vals.length - mean * mean) : 0;
  const cvPct = mean > 1e-9 ? (Math.sqrt(variance) / mean) * 100 : 0;
  return { coveragePct, cvPct, meanDensityGM2: mean, plotCells, coveredCells };
}

/** 两多边形间最近距离（顶点↔边采样，足够用于间距估算） */
export function polygonGap(a: { points: { x: number; z: number }[] }, b: { points: { x: number; z: number }[] }): number {
  let m = Infinity;
  const edgeDist = (p: { x: number; z: number }, poly: { x: number; z: number }[]) => {
    let d = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const A = poly[i];
      const B = poly[(i + 1) % poly.length];
      const dx = B.x - A.x;
      const dz = B.z - A.z;
      const l2 = dx * dx + dz * dz || 1e-12;
      let t = ((p.x - A.x) * dx + (p.z - A.z) * dz) / l2;
      t = Math.max(0, Math.min(1, t));
      d = Math.min(d, Math.hypot(p.x - (A.x + dx * t), p.z - (A.z + dz * t)));
    }
    return d;
  };
  for (const p of a.points) m = Math.min(m, edgeDist(p, b.points));
  for (const p of b.points) m = Math.min(m, edgeDist(p, a.points));
  return m === Infinity ? 0 : m;
}

/**
 * 沿风吹向构建漂移衰减曲线 D(d)：d = 格点相对地块下风向边缘的距离。
 * 用沿风投影坐标分箱平均沉积密度。
 */
export function driftProfile(g: GridSnapshot, plot: Plot, windDeg: number, maxD = 140, binW = 2): DriftBin[] {
  const w = windVector({ windSpeed: 1, windDirDeg: windDeg, tempC: 20, humidityPct: 50 });
  const c = polygonCentroid(plot.boundary);
  let sEdge = -Infinity;
  for (const v of plot.boundary) {
    const s = (v.x - c.x) * w.x + (v.z - c.z) * w.z;
    if (s > sEdge) sEdge = s;
  }
  const nb = Math.ceil(maxD / binW);
  const sums = new Float64Array(nb);
  const areas = new Float64Array(nb); // 该箱格网面积权重（每格 cell²）
  const cnt = new Int32Array(nb);
  for (let iz = 0; iz < g.nz; iz++) {
    for (let ix = 0; ix < g.nx; ix++) {
      const p = cellCenter(g, ix, iz);
      const s = (p.x - c.x) * w.x + (p.z - c.z) * w.z;
      const d = s - sEdge;
      if (d < 0 || d > maxD) continue;
      const b = Math.min(nb - 1, Math.floor(d / binW));
      const idx = iz * g.nx + ix;
      sums[b] += g.density[idx] * 1000; // mg/m²
      areas[b] += g.cell * g.cell;
      cnt[b]++;
    }
  }
  const bins: DriftBin[] = [];
  for (let b = 0; b < nb; b++) {
    if (cnt[b] === 0) continue;
    bins.push({
      dM: b * binW + binW / 2,
      densityMgM2: sums[b] / cnt[b], // 格点平均（每格等面积）
      cells: cnt[b],
    });
  }
  return bins;
}

/**
 * 单个敏感区专属“风廊”漂移曲线：只统计沿风向投影落在该敏感区横向跨度内的格网，
 * 得到从地块下风向边缘起、沿风距离 d 上的沉积密度，用于该区域的缓冲反推。
 */
export function zoneDriftProfile(g: GridSnapshot, plot: Plot, zone: { points: Vec2[] }, windDeg: number, maxD = 160, binW = 2): DriftBin[] {
  const w = windVector({ windSpeed: 1, windDirDeg: windDeg, tempC: 20, humidityPct: 50 });
  const c = { x: -w.z, z: w.x }; // 风向的横向单位向量
  const cen = polygonCentroid(plot.boundary);
  let sEdge = -Infinity;
  for (const v of plot.boundary) {
    sEdge = Math.max(sEdge, (v.x - cen.x) * w.x + (v.z - cen.z) * w.z);
  }
  let crossMin = Infinity;
  let crossMax = -Infinity;
  for (const p of zone.points) {
    const cc = (p.x - cen.x) * c.x + (p.z - cen.z) * c.z;
    crossMin = Math.min(crossMin, cc);
    crossMax = Math.max(crossMax, cc);
  }
  const crossPad = 8;
  const nb = Math.ceil(maxD / binW);
  const sums = new Float64Array(nb);
  const cnt = new Int32Array(nb);
  for (let iz = 0; iz < g.nz; iz++) {
    for (let ix = 0; ix < g.nx; ix++) {
      const p = cellCenter(g, ix, iz);
      const s = (p.x - cen.x) * w.x + (p.z - cen.z) * w.z;
      const cc = (p.x - cen.x) * c.x + (p.z - cen.z) * c.z;
      const d = s - sEdge;
      if (d < 0 || d > maxD) continue;
      if (cc < crossMin - crossPad || cc > crossMax + crossPad) continue;
      const b = Math.min(nb - 1, Math.floor(d / binW));
      sums[b] += g.density[iz * g.nx + ix] * 1000;
      cnt[b]++;
    }
  }
  const bins: DriftBin[] = [];
  for (let b = 0; b < nb; b++) {
    if (cnt[b] === 0) continue;
    bins.push({ dM: b * binW + binW / 2, densityMgM2: sums[b] / cnt[b], cells: cnt[b] });
  }
  return bins;
}

/** 在衰减曲线上反推密度降到阈值以下所需的最小距离 m（线性插值 + 平滑） */
export function invertSafeDistance(profile: DriftBin[], thresholdMgM2: number): number | null {
  if (profile.length === 0) return null;
  // 简单滑动平均平滑
  const sm = profile.map((b, i) => {
    const a = profile[Math.max(0, i - 1)].densityMgM2;
    const c = profile[Math.min(profile.length - 1, i + 1)].densityMgM2;
    return (a + b.densityMgM2 * 2 + c) / 4;
  });
  // 从近到远找首次低于阈值
  for (let i = 1; i < profile.length; i++) {
    if (sm[i - 1] >= thresholdMgM2 && sm[i] < thresholdMgM2) {
      const d0 = profile[i - 1].dM;
      const d1 = profile[i].dM;
      const v0 = sm[i - 1];
      const v1 = sm[i];
      const t = (v0 - thresholdMgM2) / (v0 - v1 || 1e-9);
      return d0 + (d1 - d0) * Math.max(0, Math.min(1, t));
    }
  }
  // 最近处已低于阈值
  if (sm[0] < thresholdMgM2) return profile[0].dM;
  return null; // 范围内仍超标 → 需要更大缓冲/改变参数
}

/** 评估全部敏感区并生成报警与缓冲建议（缓冲反推使用各区专属风廊曲线） */
export function evaluateSensitive(g: GridSnapshot, plot: Plot, profile: DriftBin[], windDeg: number): { zones: SensitiveResult[]; alarm: boolean; recommendedBufferM: number } {
  const zones: SensitiveResult[] = plot.sensitive.map((z) => {
    let sumMg = 0;
    let cells = 0;
    for (let iz = 0; iz < g.nz; iz++) {
      for (let ix = 0; ix < g.nx; ix++) {
        const p = cellCenter(g, ix, iz);
        if (!pointInPolygon(p, z.points)) continue;
        const idx = iz * g.nx + ix;
        sumMg += g.density[idx] * 1000 * g.cell * g.cell; // mg
        cells++;
      }
    }
    const areaM2 = cells * g.cell * g.cell;
    const densityMgM2 = areaM2 > 0 ? sumMg / areaM2 : 0;
    const loadG = sumMg / 1000;
    const exceeded = densityMgM2 > z.thresholdMgM2;
    const ratio = z.thresholdMgM2 > 0 ? densityMgM2 / z.thresholdMgM2 : 0;
    const currentGapM = polygonGap({ points: plot.boundary }, z);
    // 优先用本区风廊曲线反推；风廊样本不足时回退全局曲线
    const corridor = zoneDriftProfile(g, plot, z, windDeg);
    const curve = corridor.length >= 4 ? corridor : profile;
    const safeD = invertSafeDistance(curve, z.thresholdMgM2);
    // 安全系数 1.25（距离裕量），并向上取整到 0.5m
    const requiredGapM = safeD == null ? 200 : Math.ceil(safeD * 1.25 * 2) / 2;
    const bufferM = safeD == null
      ? Math.max(currentGapM + 40, 60) // 曲线范围内未达标：给保守大缓冲
      : Math.max(0, Math.ceil((requiredGapM - currentGapM) * 2) / 2);
    return {
      zoneId: z.id,
      name: z.name,
      crop: z.crop ?? z.kind,
      kind: z.kind,
      densityMgM2,
      loadG,
      thresholdMgM2: z.thresholdMgM2,
      exceeded,
      ratio,
      requiredGapM: Math.round(requiredGapM * 10) / 10,
      currentGapM: Math.round(currentGapM * 10) / 10,
      bufferM: Math.round(bufferM * 10) / 10,
    };
  });
  const alarm = zones.some((z) => z.exceeded);
  // 推荐缓冲只针对超限敏感区；无报警时为 0（保持现状间距即可）
  const recommendedBufferM = zones.filter((z) => z.exceeded).reduce((m, z) => Math.max(m, z.bufferM), 0);
  return { zones, alarm, recommendedBufferM: Math.round(recommendedBufferM * 10) / 10 };
}

/** 施药总量 g（按整机流量与喷段作业时间） */
export function appliedMassG(cfg: SimConfig, route: Route): number {
  const spraySeconds = route.stats.sprayLengthM / Math.max(0.1, cfg.spray.speedMs);
  const liters = (cfg.spray.flowLMin / 60) * spraySeconds;
  return liters * 1000; // 水基药液密度 ~1 kg/L
}

export function summarizeRun(opts: {
  raw: GridRaw;
  grid: GridSnapshot;
  cfg: SimConfig;
  route: Route;
  engineKind: 'webgpu' | 'cpu';
  ticks: number;
  simTimeS: number;
  landed: number;
  evaporated?: number;
  outOfDomain?: number;
  perf?: RunSummary['perf'];
  determinism?: RunSummary['determinism'];
  finished: boolean;
}): RunSummary {
  const { grid, cfg, route } = opts;
  const uni = plotUniformity(grid, cfg.plot);
  const profile = driftProfile(grid, cfg.plot, cfg.weather.windDirDeg);
  const ev = evaluateSensitive(grid, cfg.plot, profile, cfg.weather.windDirDeg);
  const appliedG = appliedMassG(cfg, route);
  const totalDepositedG = grid.density.reduce((a, d, i) => a + d * grid.cell * grid.cell, 0);
  const missionDurationS = route.stats.totalLengthM / Math.max(0.1, cfg.spray.speedMs);
  return {
    ticks: opts.ticks,
    simTimeS: opts.simTimeS,
    missionDurationS,
    landed: opts.landed,
    evaporated: opts.evaporated ?? 0,
    outOfDomain: opts.outOfDomain ?? 0,
    coveragePct: Math.round(uni.coveragePct * 10) / 10,
    cvPct: Math.round(uni.cvPct * 10) / 10,
    meanDensityGM2: Math.round(uni.meanDensityGM2 * 1000) / 1000,
    totalDepositedG: Math.round(totalDepositedG * 10) / 10,
    appliedG: Math.round(appliedG * 10) / 10,
    countThreshold: COUNT_COVER_THRESHOLD,
    sensitive: ev.zones,
    alarm: ev.alarm,
    recommendedBufferM: ev.recommendedBufferM,
    driftProfile: profile,
    engineKind: opts.engineKind,
    perf: opts.perf,
    determinism: opts.determinism,
    finished: opts.finished,
  };
}

/** 推荐网格范围：所有要素包围盒 + 漂移余量 */
export function computeDomain(plot: Plot, windSpeed: number): { minX: number; minZ: number; maxX: number; maxZ: number } {
  const pts: { x: number; z: number }[] = [...plot.boundary];
  for (const z of plot.sensitive) pts.push(...z.points);
  for (const p of plot.ponds) pts.push(...p.points);
  for (const o of plot.obstacles) pts.push(...o.points);
  const b = boundsOf(pts);
  const margin = Math.max(45, windSpeed * 14);
  return { minX: b.minX - margin, minZ: b.minZ - margin, maxX: b.maxX + margin, maxZ: b.maxZ + margin };
}

/** 选择格网分辨率（目标格距 ~2m，上限 240 格） */
export function chooseGrid(domain: { minX: number; minZ: number; maxX: number; maxZ: number }, maxCells = 220): { nx: number; nz: number; cell: number; minX: number; minZ: number } {
  const sx = domain.maxX - domain.minX;
  const sz = domain.maxZ - domain.minZ;
  let cell = 2.0;
  let nx = Math.ceil(sx / cell);
  let nz = Math.ceil(sz / cell);
  const m = Math.max(nx, nz);
  if (m > maxCells) {
    cell = Math.max(sx, sz) / maxCells;
    nx = Math.ceil(sx / cell);
    nz = Math.ceil(sz / cell);
  }
  return { nx, nz, cell, minX: domain.minX, minZ: domain.minZ };
}

export { dist };

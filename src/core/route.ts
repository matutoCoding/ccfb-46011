// 航线规划：按喷幅生成弓字形（boustrophedon）作业航线，
// 扫描线与地块边界求交得到作业行；对障碍物/水塘膨胀后在扫描线上求阻挡区间，
// 插入真正的绕障折线（绕出→沿偏移行→绕回，全部 spray=false）；
// 行间转弯段同样 spray=false（转弯处关喷）。
import type { Plot, Route, RouteSegment, Vec2 } from './types';
import { polygonAreaM2, bufferPolygon, uid } from './geo';

export interface RouteOptions {
  angleRad: number;
  swathM: number;
  overlapPct: number;
  clearanceM: number;
  speedMs: number;
  heightM: number;
  nozzleId: string;
  aircraftId: string;
}

interface Frame {
  u: Vec2; // 作业行方向（沿 s）
  v: Vec2; // 行间方向（沿 t）
}

function makeFrame(angleRad: number): Frame {
  return { u: { x: Math.cos(angleRad), z: Math.sin(angleRad) }, v: { x: -Math.sin(angleRad), z: Math.cos(angleRad) } };
}

function toFrame(p: Vec2, f: Frame): { s: number; t: number } {
  return { s: p.x * f.u.x + p.z * f.u.z, t: p.x * f.v.x + p.z * f.v.z };
}

function toWorld(s: number, t: number, f: Frame): Vec2 {
  return { x: f.u.x * s + f.v.x * t, z: f.u.z * s + f.v.z * t };
}

/** 扫描线 t=tk 与多边形求交，返回内部 s 区间（已排序配对） */
function scanlineIntervals(poly: Vec2[], f: Frame, tk: number): [number, number][] {
  const fp = poly.map((p) => toFrame(p, f));
  const crossings: number[] = [];
  const eps = 1e-7;
  for (let i = 0; i < fp.length; i++) {
    const a = fp[i];
    const b = fp[(i + 1) % fp.length];
    const ta = a.t;
    const tb = b.t;
    const straddle = (ta <= tk + eps && tb > tk + eps) || (tb <= tk + eps && ta > tk + eps);
    const vertexHit = Math.abs(ta - tk) < eps || Math.abs(tb - tk) < eps;
    if (!straddle && !vertexHit) continue;
    if (Math.abs(tb - ta) < 1e-12) continue;
    const s = a.s + ((tk - ta) * (b.s - a.s)) / (tb - ta);
    crossings.push(s);
  }
  crossings.sort((a, b) => a - b);
  const dedup: number[] = [];
  for (const s of crossings) {
    if (!dedup.length || Math.abs(s - dedup[dedup.length - 1]) > 1e-4) dedup.push(s);
  }
  const intervals: [number, number][] = [];
  for (let i = 0; i + 1 < dedup.length; i += 2) {
    if (dedup[i + 1] - dedup[i] > 0.5) intervals.push([dedup[i], dedup[i + 1]]);
  }
  return intervals;
}

/** 合并重叠/相邻区间 */
function mergeIntervals(ivs: [number, number][]): [number, number][] {
  const sorted = ivs.slice().sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const iv of sorted) {
    if (!out.length || iv[0] > out[out.length - 1][1] + 0.3) out.push([iv[0], iv[1]]);
    else out[out.length - 1][1] = Math.max(out[out.length - 1][1], iv[1]);
  }
  return out;
}

interface Avoidance {
  poly: Vec2[]; // 已膨胀
  radius: number; // 膨胀后外接半径（绕障偏移用）
}

export function generateRoute(plot: Plot, opts: RouteOptions): Route {
  const f = makeFrame(opts.angleRad);
  const spacing = Math.max(1.5, opts.swathM * (1 - opts.overlapPct / 100));

  const boundaryFrame = plot.boundary.map((p) => toFrame(p, f));
  let tMin = Infinity;
  let tMax = -Infinity;
  for (const p of boundaryFrame) {
    tMin = Math.min(tMin, p.t);
    tMax = Math.max(tMax, p.t);
  }
  const span = tMax - tMin;
  const nLanes = Math.max(1, Math.ceil(span / spacing));
  const laneTs: number[] = [];
  for (let k = 0; k < nLanes; k++) laneTs.push(tMin + ((k + 0.5) * span) / nLanes);
  const actualSpacing = span / nLanes;

  const avoidSrc: { points: Vec2[]; radius: number }[] = [
    ...plot.obstacles.map((o) => ({ points: o.points, radius: obstacleRadius(o.points) })),
    ...plot.ponds.map((p) => ({ points: p.points, radius: obstacleRadius(p.points) })),
  ];
  const avoidances: Avoidance[] = avoidSrc.map((a) => ({
    poly: bufferPolygon(a.points, opts.clearanceM),
    radius: a.radius + opts.clearanceM,
  }));

  const segments: RouteSegment[] = [];
  let detourCount = 0;
  let turnCount = 0;
  let prevLaneEnd: Vec2 | null = null;

  const pushSeg = (a: Vec2, b: Vec2, spray: boolean, kind: RouteSegment['kind']) => {
    if (Math.hypot(b.x - a.x, b.z - a.z) < 1e-6) return;
    segments.push({ ax: a.x, az: a.z, bx: b.x, bz: b.z, spray, kind });
  };

  for (let lane = 0; lane < laneTs.length; lane++) {
    const tk = laneTs[lane];
    const forward = lane % 2 === 0; // 偶数行沿 +s

    // 地块内该行的作业区间（可能因凹边界有多段）
    const inside = scanlineIntervals(plot.boundary, f, tk);

    // 收集该行所有障碍/水塘阻挡区间并合并
    const blocked: [number, number][] = [];
    for (const av of avoidances) {
      for (const iv of scanlineIntervals(av.poly, f, tk)) blocked.push(iv);
    }
    const blockedMerged = mergeIntervals(blocked);

    // 构造本行沿 +s 方向的有序路径片段
    type Item = { a: Vec2; b: Vec2; spray: boolean; kind: RouteSegment['kind'] };
    const items: Item[] = [];

    for (const [s0, s1] of inside) {
      const cuts = blockedMerged
        .filter(([c0, c1]) => c1 > s0 && c0 < s1)
        .map(([c0, c1]) => [Math.max(c0, s0), Math.min(c1, s1)] as [number, number])
        .sort((a, b) => a[0] - b[0]);

      let cursor = s0;
      for (const [bs0, bs1] of cuts) {
        // 作业喷段：cursor → 阻挡起点
        if (bs0 - cursor > 0.5) {
          items.push({ a: toWorld(cursor, tk, f), b: toWorld(bs0, tk, f), spray: true, kind: 'pass' });
        }
        // 绕障：向地块 t 空间更宽的一侧偏移，偏移量超过阻挡体膨胀半径
        const roomLow = tk - tMin;
        const roomHigh = tMax - tk;
        const sign = roomHigh >= roomLow ? 1 : -1;
        let rad = opts.clearanceM + 4;
        for (const av of avoidances) {
          const ivs = scanlineIntervals(av.poly, f, tk);
          if (ivs.some(([c0, c1]) => c1 > bs0 - 1 && c0 < bs1 + 1)) rad = Math.max(rad, av.radius + 1.0);
        }
        const offset = sign * rad;
        const P0 = toWorld(bs0, tk, f);
        const P1 = toWorld(bs0, tk + offset, f);
        const P2 = toWorld(bs1, tk + offset, f);
        const P3 = toWorld(bs1, tk, f);
        items.push({ a: P0, b: P1, spray: false, kind: 'link' });
        items.push({ a: P1, b: P2, spray: false, kind: 'detour' });
        items.push({ a: P2, b: P3, spray: false, kind: 'link' });
        detourCount++;
        cursor = bs1;
      }
      if (s1 - cursor > 0.5) {
        items.push({ a: toWorld(cursor, tk, f), b: toWorld(s1, tk, f), spray: true, kind: 'pass' });
      }
    }

    // 奇数次行反向（弓字掉头）：反转片段顺序并交换端点
    const ordered: Item[] = forward ? items : items.slice().reverse().map((it) => ({ ...it, a: it.b, b: it.a }));
    if (ordered.length === 0) continue;

    const laneStart = ordered[0].a;
    const laneEnd = ordered[ordered.length - 1].b;

    if (prevLaneEnd) {
      pushSeg(prevLaneEnd, laneStart, false, 'turn');
      turnCount++;
    }
    for (const it of ordered) pushSeg(it.a, it.b, it.spray, it.kind);
    prevLaneEnd = laneEnd;
  }

  let totalLengthM = 0;
  let sprayLengthM = 0;
  for (const s of segments) {
    const l = Math.hypot(s.bx - s.ax, s.bz - s.az);
    totalLengthM += l;
    if (s.spray) sprayLengthM += l;
  }
  const plotArea = polygonAreaM2(plot.boundary);
  const coveredAreaM2 = sprayLengthM * actualSpacing;
  const route: Route = {
    id: uid('route'),
    plotId: plot.id,
    aircraftId: opts.aircraftId,
    nozzleId: opts.nozzleId,
    angleRad: opts.angleRad,
    swathM: opts.swathM,
    spacingM: Math.round(actualSpacing * 100) / 100,
    overlapPct: opts.overlapPct,
    clearanceM: opts.clearanceM,
    speedMs: opts.speedMs,
    heightM: opts.heightM,
    segments,
    createdAt: Date.now(),
    stats: {
      totalLengthM: Math.round(totalLengthM),
      sprayLengthM: Math.round(sprayLengthM),
      turnCount,
      detourCount,
      estimatedMin: Math.round((totalLengthM / Math.max(0.1, opts.speedMs) / 60) * 10) / 10,
      coveredAreaM2: Math.round(coveredAreaM2),
      coveragePct: Math.round(Math.min(100, (coveredAreaM2 / plotArea) * 100) * 10) / 10,
    },
  };
  return route;
}

function obstacleRadius(points: Vec2[]): number {
  let cx = 0;
  let cz = 0;
  for (const p of points) {
    cx += p.x;
    cz += p.z;
  }
  cx /= points.length;
  cz /= points.length;
  let r = 0;
  for (const p of points) r = Math.max(r, Math.hypot(p.x - cx, p.z - cz));
  return r;
}

/** 自动推荐方向：沿地块最长边方向（弧度，atan2(dz,dx)） */
export function autoAngleForPlot(plot: Plot): number {
  const pts = plot.boundary;
  let best = 0;
  let bestLen = -1;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const l = Math.hypot(b.x - a.x, b.z - a.z);
    if (l > bestLen) {
      bestLen = l;
      best = Math.atan2(b.z - a.z, b.x - a.x);
    }
  }
  return best;
}

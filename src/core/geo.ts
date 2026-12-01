// 二维几何工具：多边形面积、点在多边形内、线段相交、距离、缓冲等。
import type { Vec2, Polygon } from './types';

export const TAU = Math.PI * 2;
export const MU_PER_M2 = 1 / 666.6667; // 1 亩 = 666.6667 m²

export function dist2(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return dx * dx + dz * dz;
}

export function dist(a: Vec2, b: Vec2): number {
  return Math.sqrt(dist2(a, b));
}

/** 鞋带公式面积（m²，恒正） */
export function polygonAreaM2(points: Vec2[]): number {
  let s = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    s += a.x * b.z - b.x * a.z;
  }
  return Math.abs(s) * 0.5;
}

export function areaMu(points: Vec2[]): number {
  return polygonAreaM2(points) * MU_PER_M2;
}

export function polygonCentroid(points: Vec2[]): Vec2 {
  let x = 0;
  let z = 0;
  for (const p of points) {
    x += p.x;
    z += p.z;
  }
  return { x: x / points.length, z: z / points.length };
}

export function boundsOf(points: Vec2[]): { minX: number; minZ: number; maxX: number; maxZ: number } {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.z > maxZ) maxZ = p.z;
  }
  return { minX, minZ, maxX, maxZ };
}

export function allBounds(polys: Polygon[]): { minX: number; minZ: number; maxX: number; maxZ: number } {
  const b = { minX: Infinity, minZ: Infinity, maxX: -Infinity, maxZ: -Infinity };
  for (const p of polys) {
    const pb = boundsOf(p.points);
    b.minX = Math.min(b.minX, pb.minX);
    b.minZ = Math.min(b.minZ, pb.minZ);
    b.maxX = Math.max(b.maxX, pb.maxX);
    b.maxZ = Math.max(b.maxZ, pb.maxZ);
  }
  return b;
}

/** 射线法判断点是否在多边形内（边界算内） */
export function pointInPolygon(p: Vec2, poly: Vec2[]): boolean {
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i].x;
    const zi = poly[i].z;
    const xj = poly[j].x;
    const zj = poly[j].z;
    const intersect =
      zi > p.z !== zj > p.z && p.x < ((xj - xi) * (p.z - zi)) / (zj - zi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** 点到线段的最近距离 */
export function pointToSegmentDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const len2 = dx * dx + dz * dz;
  if (len2 < 1e-12) return dist(p, a);
  let t = ((p.x - a.x) * dx + (p.z - a.z) * dz) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * dx;
  const cz = a.z + t * dz;
  return Math.hypot(p.x - cx, p.z - cz);
}

/** 点到多边形边界的最近距离 */
export function pointToPolygonEdgeDistance(p: Vec2, poly: Vec2[]): number {
  let m = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const d = pointToSegmentDistance(p, poly[i], poly[(i + 1) % poly.length]);
    if (d < m) m = d;
  }
  return m;
}

/** 两线段是否相交（含端点） */
export function segmentsIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const d1 = cross(c, d, a);
  const d2 = cross(c, d, b);
  const d3 = cross(a, b, c);
  const d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function cross(a: Vec2, b: Vec2, p: Vec2): number {
  return (b.x - a.x) * (p.z - a.z) - (b.z - a.z) * (p.x - a.x);
}

/** 线段与多边形是否相交（线段端点在内部也算） */
export function segmentHitsPolygon(a: Vec2, b: Vec2, poly: Vec2[]): boolean {
  if (pointInPolygon(a, poly) || pointInPolygon(b, poly)) return true;
  for (let i = 0; i < poly.length; i++) {
    if (segmentsIntersect(a, b, poly[i], poly[(i + 1) % poly.length])) return true;
  }
  return false;
}

/** 多边形向外/向内缓冲（近似：对每个顶点沿角平分线偏移）。delta>0 外扩 */
export function bufferPolygon(poly: Vec2[], delta: number): Vec2[] {
  const n = poly.length;
  // 确保逆时针（在 x-east,z-south 屏幕坐标里，鞋带正=？ 统一用面积符号判断）
  const area = polygonAreaM2(poly); // 恒正绝对值，需带符号
  let signed = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    signed += a.x * b.z - b.x * a.z;
  }
  // 在 x 东 z 南 的坐标系，signed>0 对应顺时针（屏幕）。外扩方向取法线。
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const prev = poly[(i - 1 + n) % n];
    const cur = poly[i];
    const next = poly[(i + 1) % n];
    const e1 = norm({ x: cur.x - prev.x, z: cur.z - prev.z });
    const e2 = norm({ x: next.x - cur.x, z: next.z - cur.z });
    // 边的左法线（在 x-z 平面）：(-ez, ex)
    const n1 = { x: -e1.z, z: e1.x };
    const n2 = { x: -e2.z, z: e2.x };
    let mx = n1.x + n2.x;
    let mz = n1.z + n2.z;
    const ml = Math.hypot(mx, mz) || 1;
    mx /= ml;
    mz /= ml;
    // 若多边形为顺时针（signed>0 in this coord），左法线指向内部，需反向
    const sign = signed > 0 ? -1 : 1;
    // 斜接长度修正
    const cosHalf = Math.max(0.35, Math.abs(mx * n1.x + mz * n1.z));
    const miter = delta / cosHalf;
    out.push({ x: cur.x + mx * sign * miter, z: cur.z + mz * sign * miter });
  }
  return out;
}

function norm(v: Vec2): Vec2 {
  const l = Math.hypot(v.x, v.z) || 1;
  return { x: v.x / l, z: v.z / l };
}

/** 把点限制到矩形内 */
export function clampToBounds(p: Vec2, b: { minX: number; minZ: number; maxX: number; maxZ: number }): Vec2 {
  return {
    x: Math.max(b.minX, Math.min(b.maxX, p.x)),
    z: Math.max(b.minZ, Math.min(b.maxZ, p.z)),
  };
}

/** 角度归一化到 [0,2π) */
export function normAngle(a: number): number {
  let r = a % TAU;
  if (r < 0) r += TAU;
  return r;
}

/** 方位角（度，顺时针自正北）→ 单位向量（x 东, z 南） */
export function dirFromWindDeg(deg: number): Vec2 {
  const r = (deg * Math.PI) / 180;
  // 0°=北 → (x=0,z=-1)；90°=东 → (1,0)
  return { x: Math.sin(r), z: -Math.cos(r) };
}

/** 两点方位角（度，顺时针自正北） */
export function bearingDeg(from: Vec2, to: Vec2): number {
  const dx = to.x - from.x;
  const dz = to.z - from.z;
  // atan2(东向分量, 北向分量=-dz)
  let deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

let uidCounter = 0;
export function uid(prefix = 'id'): string {
  uidCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${uidCounter}_${Math.floor(Math.random() * 1e6).toString(36)}`;
}

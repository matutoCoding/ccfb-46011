// 2D 地图视图：世界米制坐标 ↔ 画布像素；渲染地块边界、DEM、敏感区、水塘、障碍、航线、沉积热图；
// 支持绘制交互（点击加点、双击/回车闭合、撤销、取消）与悬停坐标。
import type { Plot, Route, GridSnapshot, Vec2, SensitiveZone } from '../core/types';
import { pointInPolygon } from '../core/geo';

export type DrawMode = 'none' | 'boundary' | 'sensitive' | 'pond' | 'obstacle';

export interface MapViewOptions {
  showDem?: boolean;
  showSensitive?: boolean;
  showPonds?: boolean;
  showObstacles?: boolean;
  showRoute?: boolean;
  route?: Route | null;
  heatmap?: GridSnapshot | null;
  windDirDeg?: number;
  windSpeed?: number;
  drawMode?: DrawMode;
  onDrawComplete?: (points: Vec2[], mode: DrawMode) => void;
  onHover?: (p: Vec2 | null, density?: number) => void;
  onSelectFeature?: (kind: 'sensitive' | 'pond' | 'obstacle' | 'boundary', id: string) => void;
  selectedId?: string | null;
  padding?: number;
}

const SENS_COLORS: Record<string, { fill: string; stroke: string }> = {
  mulberry: { fill: 'rgba(124,58,237,0.20)', stroke: '#7c3aed' },
  rice: { fill: 'rgba(14,165,233,0.18)', stroke: '#0284c7' },
  tea: { fill: 'rgba(101,163,13,0.20)', stroke: '#4d7c0f' },
  orchard: { fill: 'rgba(217,119,6,0.18)', stroke: '#b45309' },
  vegetable: { fill: 'rgba(234,88,12,0.16)', stroke: '#c2410c' },
  aquaculture: { fill: 'rgba(2,132,199,0.22)', stroke: '#0369a1' },
  other: { fill: 'rgba(100,116,139,0.18)', stroke: '#475569' },
};

/** 沉积色带（低→高） */
export const HEAT_RAMP: [number, [number, number, number, number]][] = [
  [0.0, [37, 99, 235, 0]],
  [0.12, [56, 189, 248, 150]],
  [0.3, [34, 197, 94, 175]],
  [0.55, [234, 179, 8, 190]],
  [0.8, [249, 115, 22, 205]],
  [1.0, [220, 38, 38, 220]],
];

export function heatColor(t: number): string {
  const x = Math.max(0, Math.min(1, t));
  for (let i = 1; i < HEAT_RAMP.length; i++) {
    if (x <= HEAT_RAMP[i][0]) {
      const [t0, c0] = HEAT_RAMP[i - 1];
      const [t1, c1] = HEAT_RAMP[i];
      const k = (x - t0) / (t1 - t0 || 1);
      const r = Math.round(c0[0] + (c1[0] - c0[0]) * k);
      const g = Math.round(c0[1] + (c1[1] - c0[1]) * k);
      const b = Math.round(c0[2] + (c1[2] - c0[2]) * k);
      const a = Math.round(c0[3] + (c1[3] - c0[3]) * k);
      return `rgba(${r},${g},${b},${a / 255})`;
    }
  }
  const c = HEAT_RAMP[HEAT_RAMP.length - 1][1];
  return `rgba(${c[0]},${c[1]},${c[2]},${c[3] / 255})`;
}

export class MapView {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private wrap: HTMLElement;
  private ro: ResizeObserver;
  private plot: Plot | null = null;
  private opts: MapViewOptions = {};
  private w = 0;
  private h = 0;
  private dpr = 1;
  private bounds = { minX: -100, minZ: -50, maxX: 100, maxZ: 50 };
  private scale = 4;
  private ox = 0;
  private oz = 0; // 世界原点(0,0)的屏幕像素
  drawPoints: Vec2[] = [];
  private mouse: Vec2 | null = null;
  private rafPending = false;
  private destroyed = false;

  constructor(wrap: HTMLElement, canvas?: HTMLCanvasElement) {
    this.wrap = wrap;
    this.canvas = canvas ?? document.createElement('canvas');
    this.canvas.className = 'map-canvas';
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D 不可用');
    this.ctx = ctx;
    if (!canvas) wrap.appendChild(this.canvas);
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(wrap);
    this.canvas.addEventListener('click', this.onClick);
    this.canvas.addEventListener('dblclick', this.onDblClick);
    this.canvas.addEventListener('mousemove', this.onMove);
    this.canvas.addEventListener('mouseleave', this.onLeave);
    this.canvas.addEventListener('contextmenu', this.onContext);
    window.addEventListener('keydown', this.onKey);
    this.resize();
  }

  destroy(): void {
    this.destroyed = true;
    this.ro.disconnect();
    this.canvas.removeEventListener('click', this.onClick);
    this.canvas.removeEventListener('dblclick', this.onDblClick);
    this.canvas.removeEventListener('mousemove', this.onMove);
    this.canvas.removeEventListener('mouseleave', this.onLeave);
    this.canvas.removeEventListener('contextmenu', this.onContext);
    window.removeEventListener('keydown', this.onKey);
  }

  setPlot(plot: Plot): void {
    this.plot = plot;
    this.fit();
    this.scheduleRender();
  }

  setOptions(opts: MapViewOptions): void {
    const modeChanged = opts.drawMode !== this.opts.drawMode;
    this.opts = opts;
    if (modeChanged && opts.drawMode === 'none') this.drawPoints = [];
    this.fit();
    this.scheduleRender();
  }

  /** 开始新绘制 */
  startDraw(mode: DrawMode): void {
    this.drawPoints = [];
    this.opts = { ...this.opts, drawMode: mode };
    this.scheduleRender();
  }
  undoDraw(): void {
    this.drawPoints.pop();
    this.scheduleRender();
  }
  cancelDraw(): void {
    this.drawPoints = [];
    this.opts = { ...this.opts, drawMode: 'none' };
    this.scheduleRender();
  }
  finishDraw(): void {
    const mode = this.opts.drawMode;
    if (!mode || mode === 'none' || this.drawPoints.length < 3) return;
    const pts = this.drawPoints.slice();
    this.drawPoints = [];
    this.opts = { ...this.opts, drawMode: 'none' };
    this.opts.onDrawComplete?.(pts, mode);
    this.scheduleRender();
  }

  private onKey = (e: KeyboardEvent) => {
    if (!this.opts.drawMode || this.opts.drawMode === 'none') return;
    if (e.key === 'Enter') { e.preventDefault(); this.finishDraw(); }
    if (e.key === 'Escape') this.cancelDraw();
    if ((e.ctrlKey || e.metaKey) && e.key === 'z') { e.preventDefault(); this.undoDraw(); }
  };

  private onContext = (e: MouseEvent) => {
    if (this.opts.drawMode && this.opts.drawMode !== 'none') {
      e.preventDefault();
      this.undoDraw();
    }
  };

  private eventWorld(e: MouseEvent): Vec2 {
    const r = this.canvas.getBoundingClientRect();
    const sx = e.clientX - r.left;
    const sy = e.clientY - r.top;
    return this.screenToWorld(sx, sy);
  }

  private onClick = (e: MouseEvent) => {
    if (this.opts.drawMode && this.opts.drawMode !== 'none') {
      const p = this.eventWorld(e);
      this.drawPoints.push(p);
      this.scheduleRender();
      return;
    }
    // 点选要素
    const p = this.eventWorld(e);
    if (!this.plot) return;
    const hit = this.pickFeature(p);
    if (hit) this.opts.onSelectFeature?.(hit.kind, hit.id);
  };

  private onDblClick = (e: MouseEvent) => {
    if (this.opts.drawMode && this.opts.drawMode !== 'none') {
      e.preventDefault();
      this.finishDraw();
    }
  };

  private onMove = (e: MouseEvent) => {
    const p = this.eventWorld(e);
    this.mouse = p;
    let density: number | undefined;
    if (this.opts.heatmap) {
      const g = this.opts.heatmap;
      const ix = Math.floor((p.x - g.minX) / g.cell);
      const iz = Math.floor((p.z - g.minZ) / g.cell);
      if (ix >= 0 && iz >= 0 && ix < g.nx && iz < g.nz) density = g.density[iz * g.nx + ix];
    }
    this.opts.onHover?.(p, density);
    this.scheduleRender();
  };
  private onLeave = () => {
    this.mouse = null;
    this.opts.onHover?.(null);
    this.scheduleRender();
  };

  private pickFeature(p: Vec2): { kind: 'sensitive' | 'pond' | 'obstacle' | 'boundary'; id: string } | null {
    if (!this.plot) return null;
    for (const s of this.plot.sensitive) if (pointInPolygon(p, s.points)) return { kind: 'sensitive', id: s.id };
    for (const pd of this.plot.ponds) if (pointInPolygon(p, pd.points)) return { kind: 'pond', id: pd.id };
    for (const o of this.plot.obstacles) if (pointInPolygon(p, o.points)) return { kind: 'obstacle', id: o.id };
    if (pointInPolygon(p, this.plot.boundary)) return { kind: 'boundary', id: this.plot.id };
    return null;
  }

  screenToWorld(sx: number, sy: number): Vec2 {
    return { x: (sx - this.ox) / this.scale, z: (sy - this.oz) / this.scale };
  }
  worldToScreen(p: Vec2): { x: number; y: number } {
    return { x: this.ox + p.x * this.scale, y: this.oz + p.z * this.scale };
  }

  private resize(): void {
    const rect = this.wrap.getBoundingClientRect();
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.w = Math.max(50, rect.width);
    this.h = Math.max(50, rect.height);
    this.canvas.width = Math.round(this.w * this.dpr);
    this.canvas.height = Math.round(this.h * this.dpr);
    this.canvas.style.width = `${this.w}px`;
    this.canvas.style.height = `${this.h}px`;
    this.fit();
    this.scheduleRender();
  }

  private fit(): void {
    const pts: Vec2[] = [];
    if (this.plot) {
      pts.push(...this.plot.boundary);
      if (this.opts.showSensitive !== false) this.plot.sensitive.forEach((s) => pts.push(...s.points));
      if (this.opts.showPonds !== false) this.plot.ponds.forEach((p) => pts.push(...p.points));
      if (this.opts.showObstacles !== false) this.plot.obstacles.forEach((o) => pts.push(...o.points));
    }
    if (this.opts.route) this.opts.route.segments.forEach((s) => pts.push({ x: s.ax, z: s.az }, { x: s.bx, z: s.bz }));
    if (this.opts.heatmap) {
      const g = this.opts.heatmap;
      pts.push({ x: g.minX, z: g.minZ }, { x: g.minX + g.nx * g.cell, z: g.minZ + g.nz * g.cell });
    }
    if (pts.length === 0) pts.push({ x: -100, z: -50 }, { x: 100, z: 50 });
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
    }
    const pad = this.opts.padding ?? 34;
    const sx = Math.max(1, maxX - minX);
    const sz = Math.max(1, maxZ - minZ);
    this.scale = Math.min((this.w - pad * 2) / sx, (this.h - pad * 2) / sz);
    this.bounds = { minX, minZ, maxX, maxZ };
    // 居中：让世界包围盒中心映射到画布中心
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    this.ox = this.w / 2 - cx * this.scale;
    this.oz = this.h / 2 - cz * this.scale;
  }

  scheduleRender(): void {
    if (this.rafPending || this.destroyed) return;
    this.rafPending = true;
    requestAnimationFrame(() => {
      this.rafPending = false;
      this.render();
    });
  }

  render(): void {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // 底图
    ctx.fillStyle = '#e7efe8';
    ctx.fillRect(0, 0, this.w, this.h);
    this.drawGridPaper(ctx);
    if (this.plot) {
      if (this.opts.showDem !== false) this.drawDem(ctx);
      if (this.opts.heatmap) this.drawHeat(ctx, this.opts.heatmap);
      this.drawPonds(ctx);
      this.drawSensitive(ctx);
      this.drawObstacles(ctx);
      this.drawBoundary(ctx);
    }
    if (this.opts.route && this.opts.showRoute !== false) this.drawRoute(ctx, this.opts.route);
    this.drawWindArrow(ctx);
    if (this.opts.drawMode && this.opts.drawMode !== 'none') this.drawDraft(ctx);
    if (this.mouse && !this.opts.drawMode) this.drawCrosshair(ctx);
  }

  private drawGridPaper(ctx: CanvasRenderingContext2D) {
    // 每 20m 淡网格
    const step = 20;
    ctx.strokeStyle = 'rgba(90,120,100,0.10)';
    ctx.lineWidth = 1;
    const b = this.bounds;
    const x0 = Math.floor(b.minX / step) * step;
    const z0 = Math.floor(b.minZ / step) * step;
    ctx.beginPath();
    for (let x = x0; x <= b.maxX + step; x += step) {
      const a = this.worldToScreen({ x, z: b.minZ });
      const c = this.worldToScreen({ x, z: b.maxZ });
      ctx.moveTo(a.x, a.y); ctx.lineTo(c.x, c.y);
    }
    for (let z = z0; z <= b.maxZ + step; z += step) {
      const a = this.worldToScreen({ x: b.minX, z });
      const c = this.worldToScreen({ x: b.maxX, z });
      ctx.moveTo(a.x, a.y); ctx.lineTo(c.x, c.y);
    }
    ctx.stroke();
  }

  private drawDem(ctx: CanvasRenderingContext2D) {
    const dem = this.plot!.dem;
    const h = dem.heights instanceof Float32Array ? dem.heights : Float32Array.from(dem.heights);
    let hmin = Infinity, hmax = -Infinity;
    for (let i = 0; i < h.length; i++) { hmin = Math.min(hmin, h[i]); hmax = Math.max(hmax, h[i]); }
    const range = hmax - hmin || 1;
    const c0 = [214, 236, 205]; // 低：浅绿
    const c1 = [196, 178, 148]; // 高：土黄
    for (let iz = 0; iz < dem.nz; iz++) {
      for (let ix = 0; ix < dem.nx; ix++) {
        const hv = h[iz * dem.nx + ix];
        const t = (hv - hmin) / range;
        const r = Math.round(c0[0] + (c1[0] - c0[0]) * t);
        const g = Math.round(c0[1] + (c1[1] - c0[1]) * t);
        const b = Math.round(c0[2] + (c1[2] - c0[2]) * t);
        const p = this.worldToScreen({ x: dem.minX + ix * dem.cell, z: dem.minZ + iz * dem.cell });
        const s = dem.cell * this.scale + 0.6;
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(p.x - s / 2 + this.scale * dem.cell / 2 - s / 2, p.y - s / 2, s, s);
      }
    }
    // 等高线（每 1m）
    if (range > 0.5) {
      ctx.strokeStyle = 'rgba(120,90,50,0.35)';
      ctx.lineWidth = 1;
      ctx.font = '10px monospace';
      ctx.fillStyle = 'rgba(90,66,36,0.8)';
      for (let level = Math.ceil(hmin); level <= hmax; level += 1) {
        ctx.beginPath();
        for (let iz = 0; iz < dem.nz - 1; iz++) {
          for (let ix = 0; ix < dem.nx - 1; ix++) {
            const x = dem.minX + ix * dem.cell;
            const z = dem.minZ + iz * dem.cell;
            const corners = [
              { x, z, h: h[iz * dem.nx + ix] },
              { x: x + dem.cell, z, h: h[iz * dem.nx + ix + 1] },
              { x: x + dem.cell, z: z + dem.cell, h: h[(iz + 1) * dem.nx + ix + 1] },
              { x, z: z + dem.cell, h: h[(iz + 1) * dem.nx + ix] },
            ];
            const pts: Vec2[] = [];
            for (let e = 0; e < 4; e++) {
              const a = corners[e];
              const bq = corners[(e + 1) % 4];
              if ((a.h < level && bq.h >= level) || (bq.h < level && a.h >= level)) {
                const tt = (level - a.h) / (bq.h - a.h || 1e-6);
                pts.push({ x: a.x + (bq.x - a.x) * tt, z: a.z + (bq.z - a.z) * tt });
              }
            }
            if (pts.length >= 2) {
              const pA = this.worldToScreen(pts[0]);
              const pB = this.worldToScreen(pts[1]);
              ctx.moveTo(pA.x, pA.y);
              ctx.lineTo(pB.x, pB.y);
            }
          }
        }
        ctx.stroke();
      }
    }
  }

  private tracePolygon(ctx: CanvasRenderingContext2D, pts: Vec2[]): void {
    ctx.beginPath();
    pts.forEach((p, i) => {
      const s = this.worldToScreen(p);
      if (i === 0) ctx.moveTo(s.x, s.y);
      else ctx.lineTo(s.x, s.y);
    });
    ctx.closePath();
  }

  private drawBoundary(ctx: CanvasRenderingContext2D) {
    const plot = this.plot!;
    this.tracePolygon(ctx, plot.boundary);
    ctx.fillStyle = 'rgba(21,147,90,0.10)';
    ctx.fill();
    ctx.lineJoin = 'round';
    ctx.strokeStyle = this.opts.selectedId === plot.id ? '#0f7a49' : '#15935a';
    ctx.lineWidth = this.opts.selectedId === plot.id ? 3.5 : 2.4;
    ctx.stroke();
    this.label(ctx, plot.boundary, plot.name, '#0f5132', 'rgba(255,255,255,0.85)', 12);
  }

  private drawSensitive(ctx: CanvasRenderingContext2D) {
    if (this.opts.showSensitive === false) return;
    for (const z of this.plot!.sensitive) {
      const c = SENS_COLORS[z.kind] ?? SENS_COLORS.other;
      this.tracePolygon(ctx, z.points);
      ctx.fillStyle = c.fill;
      ctx.fill();
      ctx.setLineDash([7, 4]);
      ctx.strokeStyle = this.opts.selectedId === z.id ? '#dc2626' : c.stroke;
      ctx.lineWidth = this.opts.selectedId === z.id ? 3 : 2;
      ctx.stroke();
      ctx.setLineDash([]);
      // 敏感作物圆点标记（先画，标签上移避免遮挡）
      const ctr = centroid(z.points);
      const s = this.worldToScreen(ctr);
      ctx.beginPath();
      ctx.arc(s.x, s.y, 4, 0, Math.PI * 2);
      ctx.fillStyle = c.stroke;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.stroke();
      this.label(ctx, z.points, `${z.name} · 阈值${z.thresholdMgM2}`, c.stroke, 'rgba(255,255,255,0.92)', 11.5, -15);
    }
  }

  private drawPonds(ctx: CanvasRenderingContext2D) {
    if (this.opts.showPonds === false) return;
    for (const p of this.plot!.ponds) {
      this.tracePolygon(ctx, p.points);
      ctx.fillStyle = 'rgba(56,189,248,0.55)';
      ctx.fill();
      ctx.strokeStyle = '#0284c7';
      ctx.lineWidth = 1.8;
      ctx.stroke();
      this.label(ctx, p.points, p.name, '#075985', 'rgba(255,255,255,0.85)', 11);
    }
  }

  private drawObstacles(ctx: CanvasRenderingContext2D) {
    if (this.opts.showObstacles === false) return;
    for (const o of this.plot!.obstacles) {
      const isTree = o.kind === 'tree';
      this.tracePolygon(ctx, o.points);
      ctx.fillStyle = isTree ? 'rgba(21,128,61,0.82)' : o.kind === 'pole' ? 'rgba(30,41,59,0.85)' : 'rgba(100,116,139,0.75)';
      ctx.fill();
      ctx.strokeStyle = isTree ? '#14532d' : '#334155';
      ctx.lineWidth = 1.6;
      ctx.stroke();
      const ctr = centroid(o.points);
      const s = this.worldToScreen(ctr);
      if (isTree) {
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.font = '11px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('♣', s.x, s.y + 0.5);
      } else if (o.kind === 'pole') {
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(s.x - 4, s.y); ctx.lineTo(s.x + 4, s.y);
        ctx.moveTo(s.x, s.y - 4); ctx.lineTo(s.x, s.y + 4);
        ctx.stroke();
      }
      this.label(ctx, o.points, o.name, '#334155', 'rgba(255,255,255,0.85)', 10.5, -14);
    }
  }

  private drawRoute(ctx: CanvasRenderingContext2D, route: Route) {
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    // 先画非喷段（底）
    for (const s of route.segments) {
      const a = this.worldToScreen({ x: s.ax, z: s.az });
      const b = this.worldToScreen({ x: s.bx, z: s.bz });
      if (!s.spray) {
        ctx.strokeStyle = s.kind === 'detour' ? 'rgba(245,158,11,0.95)' : 'rgba(100,116,139,0.85)';
        ctx.lineWidth = s.kind === 'detour' ? 2.4 : 1.8;
        ctx.setLineDash([6, 5]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    // 喷段
    let arrowAcc = 0;
    for (const s of route.segments) {
      if (!s.spray) continue;
      const a = this.worldToScreen({ x: s.ax, z: s.az });
      const b = this.worldToScreen({ x: s.bx, z: s.bz });
      ctx.strokeStyle = '#15935a';
      ctx.lineWidth = 2.6;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      arrowAcc += len;
      if (arrowAcc > 90) {
        arrowAcc = 0;
        this.arrowHead(ctx, a, b);
      }
    }
    // 起点/终点
    const first = route.segments[0];
    const last = route.segments[route.segments.length - 1];
    if (first) {
      const p = this.worldToScreen({ x: first.ax, z: first.az });
      ctx.beginPath(); ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#16a34a'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 9px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('起', p.x, p.y + 0.5);
    }
    if (last) {
      const p = this.worldToScreen({ x: last.bx, z: last.bz });
      ctx.beginPath(); ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
      ctx.fillStyle = '#dc2626'; ctx.fill(); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 9px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText('终', p.x, p.y + 0.5);
    }
  }

  private arrowHead(ctx: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number }) {
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    const sz = 6;
    ctx.beginPath();
    ctx.moveTo(mx + Math.cos(ang) * sz, my + Math.sin(ang) * sz);
    ctx.lineTo(mx + Math.cos(ang + 2.5) * sz, my + Math.sin(ang + 2.5) * sz);
    ctx.lineTo(mx + Math.cos(ang - 2.5) * sz, my + Math.sin(ang - 2.5) * sz);
    ctx.closePath();
    ctx.fillStyle = '#0f7a49';
    ctx.fill();
  }

  private drawHeat(ctx: CanvasRenderingContext2D, g: GridSnapshot) {
    // 归一化上限：98 分位密度
    const sorted = g.density.filter((d) => d > 0).slice().sort((a, b) => a - b);
    const maxV = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.98))] : 1;
    const cw = g.cell * this.scale;
    for (let iz = 0; iz < g.nz; iz++) {
      for (let ix = 0; ix < g.nx; ix++) {
        const idx = iz * g.nx + ix;
        const d = g.density[idx];
        if (d <= 0 || g.count[idx] === 0) continue;
        const t = Math.min(1, d / (maxV || 1));
        const p = this.worldToScreen({ x: g.minX + ix * g.cell, z: g.minZ + iz * g.cell });
        ctx.fillStyle = heatColor(t);
        ctx.fillRect(p.x, p.y, cw + 0.5, cw + 0.5);
      }
    }
  }

  private drawWindArrow(ctx: CanvasRenderingContext2D) {
    if (this.opts.windDirDeg == null) return;
    const cx = this.w - 58;
    const cy = 56;
    const r = 30;
    ctx.save();
    ctx.fillStyle = 'rgba(255,255,255,0.92)';
    ctx.strokeStyle = 'var(--border)';
    ctx.beginPath(); ctx.arc(cx, cy, r + 8, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#c6d2cb'; ctx.lineWidth = 1; ctx.stroke();
    // 方位：0°=北(上)，顺时针
    const rad = (this.opts.windDirDeg * Math.PI) / 180;
    const dx = Math.sin(rad);
    const dy = -Math.cos(rad);
    ctx.strokeStyle = '#2563eb';
    ctx.lineWidth = 2.6;
    ctx.beginPath();
    ctx.moveTo(cx - dx * 14, cy - dy * 14);
    ctx.lineTo(cx + dx * 16, cy + dy * 16);
    ctx.stroke();
    const tipX = cx + dx * 16;
    const tipY = cy + dy * 16;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(tipX - dx * 8 - dy * 4.5, tipY - dy * 8 + dx * 4.5);
    ctx.lineTo(tipX - dx * 8 + dy * 4.5, tipY - dy * 8 - dx * 4.5);
    ctx.closePath();
    ctx.fillStyle = '#2563eb';
    ctx.fill();
    ctx.fillStyle = '#42544b';
    ctx.font = 'bold 10px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('N', cx, cy - r - 1);
    ctx.font = 'bold 11px monospace';
    ctx.fillStyle = '#1d4ed8';
    ctx.fillText(`${this.opts.windSpeed ?? 0} m/s`, cx, cy + r + 12);
    ctx.restore();
  }

  private drawDraft(ctx: CanvasRenderingContext2D) {
    const pts = this.drawPoints;
    if (pts.length === 0) return;
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    pts.forEach((p, i) => {
      const s = this.worldToScreen(p);
      if (i === 0) ctx.moveTo(s.x, s.y);
      else ctx.lineTo(s.x, s.y);
    });
    if (this.mouse) {
      const s = this.worldToScreen(this.mouse);
      const last = this.worldToScreen(pts[pts.length - 1]);
      ctx.moveTo(last.x, last.y);
      ctx.lineTo(s.x, s.y);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    for (const p of pts) {
      const s = this.worldToScreen(p);
      ctx.beginPath(); ctx.arc(s.x, s.y, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = '#dc2626'; ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.stroke();
    }
    // 闭合预览
    if (pts.length >= 3) {
      const a = this.worldToScreen(pts[pts.length - 1]);
      const b = this.worldToScreen(pts[0]);
      ctx.strokeStyle = 'rgba(220,38,38,0.5)';
      ctx.setLineDash([3, 4]);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  private drawCrosshair(ctx: CanvasRenderingContext2D) {
    if (!this.mouse) return;
    const s = this.worldToScreen(this.mouse);
    ctx.strokeStyle = 'rgba(22,36,29,0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(s.x - 6, s.y); ctx.lineTo(s.x + 6, s.y);
    ctx.moveTo(s.x, s.y - 6); ctx.lineTo(s.x, s.y + 6);
    ctx.stroke();
  }

  private label(ctx: CanvasRenderingContext2D, pts: Vec2[], text: string, color: string, bg: string, size: number, dy = 0) {
    const c = centroid(pts);
    const s = this.worldToScreen(c);
    ctx.font = `600 ${size}px var(--font, 'Microsoft YaHei', sans-serif)`;
    const w = ctx.measureText(text).width;
    const padX = 7;
    const bh = size + 8;
    const boxW = w + padX * 2;
    let bx = s.x - boxW / 2;
    bx = Math.max(4, Math.min(this.w - boxW - 4, bx)); // 防止标签超出画布
    const by = s.y - bh / 2 + dy;
    const r = 6;
    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(bx, by, boxW, bh, r);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + boxW / 2, by + bh / 2 + 0.5);
  }
}

function centroid(pts: Vec2[]): Vec2 {
  let x = 0, z = 0;
  for (const p of pts) { x += p.x; z += p.z; }
  return { x: x / pts.length, z: z / pts.length };
}

/** 离屏渲染热图缩略图（记录卡片/对比用） */
export function renderHeatThumb(canvas: HTMLCanvasElement, grid: GridSnapshot, plot: Plot, w = 168, h = 120): void {
  const dpr = 1;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d')!;
  const mv = new MapViewStub(ctx, w, h, grid, plot);
  mv.render();
}

// 轻量缩略渲染器：复用色带与多边形绘制的最小实现
class MapViewStub {
  private ctx: CanvasRenderingContext2D;
  constructor(private ctx0: CanvasRenderingContext2D, private w: number, private h: number, private g: GridSnapshot, private plot: Plot) {
    this.ctx = ctx0;
  }
  render() {
    const ctx = this.ctx;
    ctx.fillStyle = '#e7efe8';
    ctx.fillRect(0, 0, this.w, this.h);
    const all: Vec2[] = [...this.plot.boundary, ...this.plot.sensitive.flatMap((s: SensitiveZone) => s.points), ...this.g ? [] : []];
    const gg = this.g;
    all.push({ x: gg.minX, z: gg.minZ }, { x: gg.minX + gg.nx * gg.cell, z: gg.minZ + gg.nz * gg.cell });
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const p of all) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const scale = Math.min((this.w - 12) / (maxX - minX), (this.h - 12) / (maxZ - minZ));
    const ox = this.w / 2 - ((minX + maxX) / 2) * scale;
    const oz = this.h / 2 - ((minZ + maxZ) / 2) * scale;
    const W = (p: Vec2) => ({ x: ox + p.x * scale, y: oz + p.z * scale });
    const sorted = gg.density.filter((d) => d > 0).slice().sort((a, b) => a - b);
    const maxV = sorted.length ? sorted[Math.floor(sorted.length * 0.98)] : 1;
    const cw = gg.cell * scale;
    for (let iz = 0; iz < gg.nz; iz++) for (let ix = 0; ix < gg.nx; ix++) {
      const idx = iz * gg.nx + ix;
      if (gg.density[idx] <= 0 || gg.count[idx] === 0) continue;
      const p = W({ x: gg.minX + ix * gg.cell, z: gg.minZ + iz * gg.cell });
      ctx.fillStyle = heatColor(Math.min(1, gg.density[idx] / (maxV || 1)));
      ctx.fillRect(p.x, p.y, cw + .5, cw + .5);
    }
    // 边界与敏感区描边
    const trace = (pts: Vec2[], color: string, lw: number, dash?: number[]) => {
      ctx.beginPath();
      pts.forEach((p, i) => { const s = W(p); i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y); });
      ctx.closePath(); ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.setLineDash(dash ?? []); ctx.stroke(); ctx.setLineDash([]);
    };
    trace(this.plot.boundary, '#15935a', 1.6);
    for (const z of this.plot.sensitive) trace(z.points, SENS_COLORS[z.kind]?.stroke ?? '#7c3aed', 1.2, [3, 2]);
  }
}

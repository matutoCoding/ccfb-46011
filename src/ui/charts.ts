// 轻量 Canvas 图表：漂移衰减曲线（含阈值/安全距标记）、粒径分布直方图。
import type { DriftBin, DropletDistribution } from '../core/types';

function setupCanvas(canvas: HTMLCanvasElement, h = 220): { ctx: CanvasRenderingContext2D; w: number; h: number } {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth || canvas.parentElement?.clientWidth || 600;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.height = `${h}px`;
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/** 漂移衰减曲线：密度 vs 距地块边缘距离，画阈值线与反推安全距 */
export function drawDriftChart(canvas: HTMLCanvasElement, bins: DriftBin[], thresholdMgM2?: number, safeDm?: number): void {
  const { ctx, w, h } = setupCanvas(canvas, 240);
  ctx.clearRect(0, 0, w, h);
  const padL = 52, padR = 16, padT = 18, padB = 34;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  if (bins.length === 0) {
    ctx.fillStyle = '#6b7d73';
    ctx.font = '13px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('暂无漂移曲线数据', w / 2, h / 2);
    return;
  }
  const xMax = Math.max(...bins.map((b) => b.dM), 20);
  let yMax = Math.max(...bins.map((b) => b.densityMgM2), thresholdMgM2 ?? 0, 1);
  yMax *= 1.12;
  const X = (d: number) => padL + (d / xMax) * pw;
  const Y = (v: number) => padT + ph - (v / yMax) * ph;

  // 网格 + Y 轴刻度
  ctx.strokeStyle = '#e3eae6';
  ctx.fillStyle = '#6b7d73';
  ctx.font = '11px monospace';
  ctx.lineWidth = 1;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i++) {
    const v = (yMax / 4) * i;
    const y = Y(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke();
    ctx.fillText(v >= 10 ? v.toFixed(0) : v.toFixed(1), padL - 8, y);
  }
  // X 轴刻度
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let d = 0; d <= xMax; d += Math.ceil(xMax / 8 / 10) * 10) {
    const x = X(d);
    ctx.strokeStyle = '#eef2f0';
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.fillStyle = '#6b7d73';
    ctx.fillText(`${d}`, x, padT + ph + 8);
  }
  // 轴标题
  ctx.fillStyle = '#42544b';
  ctx.font = '600 12px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('距地块下风向边缘距离 (m)', padL + pw / 2, h - 8);
  ctx.save();
  ctx.translate(14, padT + ph / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.fillText('沉积密度 (mg/m²)', 0, 0);
  ctx.restore();

  // 阈值线
  if (thresholdMgM2 != null) {
    const y = Y(thresholdMgM2);
    ctx.strokeStyle = '#dc2626';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([7, 5]);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + pw, y); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#dc2626';
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`敏感阈值 ${thresholdMgM2} mg/m²`, padL + 8, y - 3);
  }
  // 安全距标记
  if (safeDm != null && safeDm > 0 && safeDm < xMax) {
    const x = X(safeDm);
    ctx.strokeStyle = '#15935a';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#0f7a49';
    ctx.font = 'bold 11px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText(`安全距 ${safeDm.toFixed(1)}m`, x, padT + 2);
  }

  // 面积填充 + 曲线
  const grad = ctx.createLinearGradient(0, padT, 0, padT + ph);
  grad.addColorStop(0, 'rgba(37,99,235,0.28)');
  grad.addColorStop(1, 'rgba(37,99,235,0.02)');
  ctx.beginPath();
  bins.forEach((b, i) => {
    const x = X(b.dM), y = Y(b.densityMgM2);
    if (i === 0) ctx.moveTo(x, padT + ph);
    ctx.lineTo(x, y);
  });
  ctx.lineTo(X(bins[bins.length - 1].dM), padT + ph);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  bins.forEach((b, i) => {
    const x = X(b.dM), y = Y(b.densityMgM2);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#2563eb';
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';
  ctx.stroke();
  // 点
  ctx.fillStyle = '#2563eb';
  for (const b of bins) {
    ctx.beginPath();
    ctx.arc(X(b.dM), Y(b.densityMgM2), 2.6, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 粒径分布直方图 */
export function drawHistogram(canvas: HTMLCanvasElement, dist: DropletDistribution): void {
  const { ctx, w, h } = setupCanvas(canvas, 150);
  ctx.clearRect(0, 0, w, h);
  const padL = 34, padR = 10, padT = 12, padB = 26;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const bins = dist.bins;
  const xMin = bins[0].loUm;
  const xMax = bins[bins.length - 1].hiUm;
  const wMax = Math.max(...bins.map((b) => b.weight));
  const X = (v: number) => padL + ((v - xMin) / (xMax - xMin)) * pw;
  const Y = (v: number) => padT + ph - (v / wMax) * ph;
  // 轴
  ctx.strokeStyle = '#c6d2cb';
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(padL, padT); ctx.lineTo(padL, padT + ph); ctx.lineTo(padL + pw, padT + ph); ctx.stroke();
  // 柱
  for (const b of bins) {
    const x0 = X(b.loUm);
    const x1 = X(b.hiUm);
    const y = Y(b.weight);
    const g = ctx.createLinearGradient(0, y, 0, padT + ph);
    g.addColorStop(0, '#22c55e');
    g.addColorStop(1, '#15935a');
    ctx.fillStyle = g;
    ctx.fillRect(x0 + 1, y, Math.max(2, x1 - x0 - 2), padT + ph - y);
  }
  // D10/D50/D90 标记
  const marks: [number, string, string][] = [
    [dist.d10Um, '#f59e0b', 'D10'],
    [dist.d50Um, '#dc2626', 'D50'],
    [dist.d90Um, '#7c3aed', 'D90'],
  ];
  ctx.font = 'bold 10px monospace';
  ctx.textAlign = 'center';
  for (const [v, color, label] of marks) {
    if (v < xMin || v > xMax) continue;
    const x = X(v);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + ph); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.fillText(`${label} ${v}`, x, padT + 2);
  }
  ctx.fillStyle = '#6b7d73';
  ctx.font = '11px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('粒径 (µm)', padL + pw / 2, h - 6);
}

/** 小型水平对比条（指标对比） */
export function drawCompareBars(container: HTMLElement, rows: { label: string; a: number; b: number; format?: (v: number) => string; higherWorse?: boolean }[]): void {
  container.innerHTML = '';
  for (const r of rows) {
    const max = Math.max(r.a, r.b, 1e-9);
    const fmt = r.format ?? ((v: number) => v.toFixed(1));
    const row = document.createElement('div');
    row.className = 'compare-bar-row';
    row.innerHTML = `
      <div class="cb-label">${r.label}</div>
      <div class="cb-bars">
        <div class="cb-line"><span class="cb-val cb-a">${fmt(r.a)}</span><div class="cb-track"><div class="cb-fill cb-fill-a" style="width:${(r.a / max) * 100}%"></div></div></div>
        <div class="cb-line"><span class="cb-val cb-b">${fmt(r.b)}</span><div class="cb-track"><div class="cb-fill cb-fill-b" style="width:${(r.b / max) * 100}%"></div></div></div>
      </div>`;
    container.appendChild(row);
  }
}

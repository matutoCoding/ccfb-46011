// 页面 05：沉积分析 —— 地面沉积热图、覆盖率/均匀度 CV、敏感区超标报警、
// 分区风廊漂移曲线与安全缓冲距离反推；可查看最新推演包或任意作业记录。
import { store } from '../../state/store';
import { session } from '../../state/session';
import { el, btn, badge, toast, select, statCard, emptyState, downloadJson, fmtTime } from '../dom';
import { icon } from '../icons';
import { MapView, HEAT_RAMP } from '../map2d';
import { drawDriftChart } from '../charts';
import { zoneDriftProfile, invertSafeDistance } from '../../core/analysis';
import { bundleToJobRecord } from '../../core/record';
import { windDirText } from '../../core/labels';
import type { JobRecord, RunBundle, GridSnapshot, Plot, RunSummary, Weather } from '../../core/types';
import type { PageCtx, PageCleanup } from '../app';

interface AnalysisTarget {
  key: string;
  title: string;
  subtitle: string;
  createdAt: number;
  grid: GridSnapshot;
  summary: RunSummary;
  plot: Plot | undefined;
  weather: Weather | undefined;
  record?: JobRecord;
  bundle?: RunBundle;
}

export function mountAnalysisPage(root: HTMLElement, ctx: PageCtx): PageCleanup {
  let map: MapView | null = null;
  let destroyed = false;
  let selectedZoneId: string | null = null;
  let chartCanvas: HTMLCanvasElement | null = null;

  function resolveTarget(): AnalysisTarget | null {
    if (session.analysisRecordId) {
      const rec = store.records.find((r) => r.id === session.analysisRecordId);
      if (rec) {
        return {
          key: rec.id, title: rec.name, subtitle: `${rec.plotName} · ${rec.aircraftName} · ${rec.nozzleName}`,
          createdAt: rec.createdAt, grid: rec.grid, summary: rec.summary,
          plot: store.getPlot(rec.plotId), weather: rec.weather, record: rec,
        };
      }
    }
    const b = session.pendingBundle ?? store.lastBundle ?? session.lastBundle;
    if (b) {
      return {
        key: b.id, title: '最新推演结果', subtitle: `${b.config.plot.name} · ${b.config.aircraft.name} · ${b.config.nozzle.name}`,
        createdAt: b.createdAt, grid: b.grid, summary: b.summary,
        plot: b.config.plot, weather: b.config.weather, bundle: b,
      };
    }
    return null;
  }

  function build(): void {
    if (destroyed) return;
    root.innerHTML = '';
    map = null;
    const target = resolveTarget();

    const recOptions = store.records.map((r) => ({ value: r.id, label: `${fmtTime(r.createdAt)} ${r.plotName}${r.summary.alarm ? ' ⚠' : ''}` }));
    const recordSel = select<string>({
      value: session.analysisRecordId ?? '',
      options: [{ value: '', label: '— 最新推演（未保存）—' }, ...recOptions],
      onChange: (v) => { session.analysisRecordId = v || null; build(); },
    });

    const head = el('div', { class: 'page-head' },
      el('div', {},
        el('h1', {}, '沉积分析'),
        el('div', { class: 'desc' }, target
          ? `${target.title}；${target.subtitle}`
          : '完成一次喷洒推演后，这里展示地面沉积热图、覆盖率、均匀度变异系数、敏感区漂移报警与安全缓冲距离反推。'),
      ),
      el('div', { class: 'actions' },
        el('span', { style: 'display:inline-flex;align-items:center;gap:8px' }, el('span', { class: 'muted small' }, '数据源'), recordSel),
        target?.bundle ? btn('存为作业记录', () => {
          const rec = bundleToJobRecord(target.bundle!);
          store.saveRecord(rec).then(() => {
            toast('已保存到 IndexedDB，可在作业记录页对比', 'ok', 4200);
            session.analysisRecordId = rec.id;
            build();
          });
        }, 'success', icon('db')) : null,
        btn('作业记录对比', () => ctx.navigate('records'), 'ghost', icon('compare')),
        target?.record ? btn('导出 JSON', () => {
          downloadJson(`${target.record!.id}.json`, target.record!);
        }, 'ghost', icon('download')) : null,
      ),
    );
    root.appendChild(head);

    if (!target) {
      root.appendChild(emptyState(icon('analysis', 34), '暂无分析结果', '请先在“喷洒推演”页运行完整推演，或在“作业记录”页打开一条历史记录。',
        btn('前往喷洒推演', () => ctx.navigate('sim'), 'primary', icon('play'))));
      return;
    }

    const s = target.summary;
    const w = target.weather;
    // 报警横幅
    const exceeded = s.sensitive.filter((z) => z.exceeded);
    const banner = s.alarm
      ? el('div', { class: 'alarm-banner danger' },
        el('div', { class: 'alarm-ico', html: icon('warn', 22) }),
        el('div', { style: 'flex:1' },
          el('h3', {}, `漂移报警：${exceeded.map((z) => z.name).join('、')} 沉积超阈值`),
          el('p', {}, `最大超标 ${Math.max(...exceeded.map((z) => z.ratio)).toFixed(2)} 倍；按风廊衰减反推，建议在敏感区一侧设置 ≥ ${s.recommendedBufferM} m 安全缓冲带（当前最小间距见下表）。`)),
        badge(`建议缓冲 ${s.recommendedBufferM} m`, 'red'))
      : el('div', { class: 'alarm-banner safe' },
        el('div', { class: 'alarm-ico', html: icon('check', 22) }),
        el('div', { style: 'flex:1' },
          el('h3', {}, '全部敏感区沉积低于阈值'),
          el('p', {}, `当前气象${w ? `（${w.windSpeed} m/s · 吹向${windDirText(w.windDirDeg)} ${w.windDirDeg}°）` : ''}下漂移风险可控；可提高风速或换细雾喷头做压力测试。`)),
        badge('安全', 'green'));
    root.appendChild(banner);

    // 指标卡
    const stats = el('div', { class: 'grid grid-4 mb-16' },
      statCard('覆盖率', `${s.coveragePct}%`, `格内 ≥ ${s.countThreshold} 滴（地块内格网）`, s.coveragePct >= 90 ? 'good' : 'warn', icon('target')),
      statCard('均匀度 CV', `${s.cvPct}%`, s.cvPct < 35 ? '均匀性良好' : s.cvPct < 60 ? '中等（含航带条纹）' : '偏差较大', s.cvPct < 45 ? 'good' : 'warn', icon('gauge')),
      statCard('地块平均沉积', `${s.meanDensityGM2}`, 'g/m²（标定后）', 'default', icon('droplet')),
      statCard('施药 / 总沉积', `${s.appliedG.toFixed(0)} / ${s.totalDepositedG.toFixed(0)}`, 'g（质量守恒标定）', 'default', icon('db')),
    );
    root.appendChild(stats);

    const mainGrid = el('div', { class: 'grid', style: 'grid-template-columns:minmax(0,1.5fr) minmax(320px,1fr);align-items:start' });

    // 左：热图
    const hoverLabel = el('span', { class: 'mono' }, '悬停查看格网沉积');
    const heatFrame = el('div', { class: 'heatmap-frame', style: 'height:560px' });
    const heatCoord = el('div', { class: 'map-coord' }, hoverLabel);
    heatFrame.appendChild(heatCoord);
    const heatLegend = el('div', { class: 'heatmap-legend-bar' },
      el('span', {}, '低'),
      el('div', { class: 'heatmap-ramp', style: `background:linear-gradient(90deg,${HEAT_RAMP.slice(1).map(([, c]) => `rgba(${c[0]},${c[1]},${c[2]},${c[3] / 255})`).join(',')})` }),
      el('span', {}, '高'),
      el('span', { class: 'muted', style: 'margin-left:8px' }, '沉积密度 g/m²'),
    );
    const heatCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '地面沉积量热图'), el('div', { class: 'spacer' }),
        badge(`${target.grid.nx}×${target.grid.nz} 格 · ${target.grid.cell}m`, 'gray')),
      el('div', { class: 'card-body', style: 'padding:12px' }, heatFrame, heatLegend),
    );
    mainGrid.appendChild(heatCard);

    // 右：敏感区 + 曲线
    const right = el('div', { style: 'display:flex;flex-direction:column;gap:14px;min-width:0' });

    // 敏感区表
    const zoneCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '敏感区漂移评估'), el('div', { class: 'spacer' }), badge(`${s.sensitive.length} 个区域`, 'blue')),
      el('div', { class: 'card-body', style: 'display:flex;flex-direction:column;gap:12px' }),
    );
    const zbody = zoneCard.querySelector('.card-body') as HTMLElement;
    if (s.sensitive.length === 0) zbody.appendChild(el('p', { class: 'muted' }, '该地块未标注敏感区。'));
    for (const z of s.sensitive) {
      const pct = Math.min(100, z.ratio * 100);
      const row = el('div', { style: `border:1px solid ${z.exceeded ? '#f3b4b4' : 'var(--border)'};border-radius:10px;padding:11px 12px;background:${z.exceeded ? 'var(--red-soft)' : 'var(--surface-2)'}`, cursor: 'pointer', onClick: () => { selectedZoneId = z.zoneId; drawZoneChart(); } },
        el('div', { class: 'flex items-center gap-8', style: 'margin-bottom:7px' },
          el('strong', { style: 'font-size:13.5px;flex:1' }, z.name),
          z.exceeded ? badge(`超限 ×${z.ratio.toFixed(2)}`, 'red') : badge('达标', 'green'),
        ),
        el('div', { class: 'flex items-center gap-8 small', style: 'margin-bottom:5px' },
          el('span', { class: 'mono', style: 'font-weight:700' }, `${z.densityMgM2.toFixed(2)} mg/m²`),
          el('span', { class: 'muted' }, `/ 阈值 ${z.thresholdMgM2}`),
          el('span', { class: 'grow' }),
          el('span', { class: 'muted' }, `沉积 ${z.loadG.toFixed(2)} g`),
        ),
        el('div', { style: 'height:8px;border-radius:6px;background:var(--surface-3);overflow:hidden' },
          el('div', { style: `height:100%;width:${pct}%;border-radius:6px;background:${z.exceeded ? 'var(--red)' : 'var(--accent)'}` }),
        ),
        el('div', { class: 'small muted mt-8' },
          `当前间距 ${z.currentGapM}m · 反推所需安全距 ${z.requiredGapM}m · `,
          el('b', { style: z.bufferM > 0 ? 'color:var(--red)' : 'color:var(--accent-strong)' }, `建议额外缓冲 ${z.bufferM}m`),
        ),
      );
      zbody.appendChild(row);
    }
    right.appendChild(zoneCard);

    // 风廊曲线
    const chartCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '漂移衰减与缓冲反推'), el('div', { class: 'spacer' }),
        (() => {
          const zs = s.sensitive;
          return select<string>({
            value: selectedZoneId ?? zs[0]?.zoneId ?? '',
            options: zs.map((z) => ({ value: z.zoneId, label: z.name })),
            onChange: (v) => { selectedZoneId = v; drawZoneChart(); },
          });
        })()),
      el('div', { class: 'card-body' }, el('canvas', { class: 'chart-canvas', id: 'drift-chart' })),
    );
    chartCanvas = chartCard.querySelector('#drift-chart') as HTMLCanvasElement;
    right.appendChild(chartCard);

    // 方法说明
    right.appendChild(el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '指标口径')),
      el('div', { class: 'card-body small muted', style: 'line-height:1.9' },
        '· 覆盖率：地块内沉积格网中落地雾滴数 ≥ 阈值（默认 6 滴/格）的面积占比。\n',
        '· 均匀度 CV：地块内有效沉积格网密度（3×3 平滑）的标准差/均值，越小越均匀。\n',
        '· 热图密度按整机流量与喷段作业时间做质量守恒标定（g/m²）。\n',
        '· 缓冲反推：沿风吹向在该敏感区横向风廊内统计衰减曲线，线性插值求密度降至阈值的距离，乘 1.25 安全系数后减去当前间距。\n',
        target.summary.engineKind ? `· 计算引擎：${target.summary.engineKind === 'webgpu' ? 'WebGPU Compute Shader' : 'CPU 参考内核'}。` : null,
        target.summary.determinism ? `· 一致性：${target.summary.determinism.consistent ? '两次校验和一致' : '不一致'}（${target.summary.determinism.engineKind}）。` : null,
      ),
    ));

    mainGrid.appendChild(right);
    root.appendChild(mainGrid);

    // 挂载地图
    if (target.plot) {
      map = new MapView(heatFrame);
      map.setPlot(target.plot);
      map.setOptions({
        heatmap: target.grid,
        showRoute: false,
        showDem: false,
        windDirDeg: w?.windDirDeg, windSpeed: w?.windSpeed,
        onHover: (p, dens) => {
          hoverLabel.textContent = p
            ? `x ${p.x.toFixed(1)} · z ${p.z.toFixed(1)} m${dens != null ? ` · ${dens.toFixed(3)} g/m²` : ''}`
            : '悬停查看格网沉积';
        },
      });
    } else {
      heatFrame.appendChild(el('div', { class: 'empty-state' }, el('p', {}, '找不到对应地块几何（可能已被删除），仅显示数据。')));
    }

    selectedZoneId = s.sensitive.find((z) => z.exceeded)?.zoneId ?? s.sensitive[0]?.zoneId ?? null;
    // 同步曲线区下拉值
    const zoneSelect = chartCard.querySelector('select') as HTMLSelectElement | null;
    if (zoneSelect && selectedZoneId) zoneSelect.value = selectedZoneId;
    requestAnimationFrame(() => drawZoneChart());
  }

  function drawZoneChart(): void {
    if (!chartCanvas) return;
    const target = resolveTarget();
    if (!target || !target.plot) {
      drawDriftChart(chartCanvas, target?.summary.driftProfile ?? []);
      return;
    }
    const z = target.summary.sensitive.find((x) => x.zoneId === selectedZoneId) ?? target.summary.sensitive[0];
    if (!z) { drawDriftChart(chartCanvas, target.summary.driftProfile); return; }
    const curve = zoneDriftProfile(target.grid, target.plot, target.plot.sensitive.find((sz) => sz.id === z.zoneId) ?? { points: [] }, target.weather?.windDirDeg ?? 0);
    const useCurve = curve.length >= 4 ? curve : target.summary.driftProfile;
    const safe = invertSafeDistance(useCurve, z.thresholdMgM2);
    const safeMark = safe == null ? undefined : Math.ceil(safe * 1.25 * 2) / 2;
    drawDriftChart(chartCanvas, useCurve, z.thresholdMgM2, safeMark);
  }

  build();

  return () => {
    destroyed = true;
    map?.destroy();
    map = null;
  };
}

// 页面 06：作业记录 —— IndexedDB 持久化的作业记录卡片（天气/参数/结果/热图），
// 支持查看分析、删除、导出 JSON，以及任意两条记录的前后对比（参数差、指标差、热图并排）。
import { store } from '../../state/store';
import { session } from '../../state/session';
import { el, btn, badge, toast, select, modal, emptyState, downloadJson, fmtTime } from '../dom';
import { icon } from '../icons';
import { renderHeatThumb } from '../map2d';
import { drawCompareBars } from '../charts';
import { windDirText } from '../../core/labels';
import type { JobRecord } from '../../core/types';
import type { PageCtx, PageCleanup } from '../app';

export function mountRecordsPage(root: HTMLElement, ctx: PageCtx): PageCleanup {
  let destroyed = false;
  let compareA = session.compareA ?? '';
  let compareB = session.compareB ?? '';
  if (!compareA || !compareB) {
    // 默认选同一地块的两条记录（优先平地：微风 vs 大风预警），否则取前两条
    const byPlot = new Map<string, JobRecord[]>();
    for (const r of store.records) {
      const arr = byPlot.get(r.plotId) ?? [];
      arr.push(r);
      byPlot.set(r.plotId, arr);
    }
    let pair: JobRecord[] | null = null;
    for (const arr of byPlot.values()) {
      if (arr.length >= 2 && (!pair || arr.length > pair.length)) pair = arr;
    }
    if (pair) {
      const sorted = pair.slice().sort((a, b) => a.createdAt - b.createdAt);
      compareA = compareA || sorted[0].id;
      compareB = compareB || sorted[sorted.length - 1].id;
    } else {
      compareA = compareA || (store.records[0]?.id ?? '');
      compareB = compareB || (store.records[1]?.id ?? store.records[0]?.id ?? '');
    }
    session.compareA = compareA;
    session.compareB = compareB;
  }

  root.innerHTML = '';
  root.appendChild(el('div', { class: 'page-head' },
    el('div', {},
      el('h1', {}, '作业记录'),
      el('div', { class: 'desc' }, '每次完整推演可保存为作业记录，包含天气、飞行与喷洒参数、粒径种子、沉积指标、敏感区评估与热图；数据持久化在浏览器 IndexedDB，可离线对比前后两次作业。'),
    ),
    el('div', { class: 'actions' },
      btn('刷新', () => refresh(), 'ghost', icon('reset')),
    ),
  ));

  // ---------- 对比区 ----------
  const compareSlot = el('div', {});
  root.appendChild(compareSlot);

  // ---------- 记录列表 ----------
  const listTitle = el('div', { class: 'section-title' }, el('div', { class: 'section-title-main' }, el('h2', {}, `全部记录（${store.records.length}）`), el('span', { class: 'section-hint' }, '点击卡片查看完整分析')));
  root.appendChild(listTitle);
  const grid = el('div', { class: 'grid grid-3', id: 'record-grid' });
  root.appendChild(grid);

  function refresh(): void {
    renderCompare();
    renderGrid();
  }

  function renderCompare(): void {
    compareSlot.innerHTML = '';
    const recA = store.records.find((r) => r.id === compareA);
    const recB = store.records.find((r) => r.id === compareB);
    const selA = select<string>({ value: compareA, options: store.records.map((r) => ({ value: r.id, label: `${fmtTime(r.createdAt)} ${r.plotName}` })), onChange: (v) => { compareA = v; session.compareA = v; renderCompare(); } });
    const selB = select<string>({ value: compareB, options: store.records.map((r) => ({ value: r.id, label: `${fmtTime(r.createdAt)} ${r.plotName}` })), onChange: (v) => { compareB = v; session.compareB = v; renderCompare(); } });
    const bar = el('div', { class: 'card card-pad mb-16' },
      el('div', { class: 'flex items-center gap-12 flex-wrap' },
        el('strong', {}, '前后两次对比'),
        el('span', { style: 'min-width:220px;flex:1' }, selA),
        el('span', { class: 'muted' }, 'VS'),
        el('span', { style: 'min-width:220px;flex:1' }, selB),
        btn('应用为对比', () => toast('对比已更新', 'ok'), 'primary', icon('compare')),
      ),
    );
    compareSlot.appendChild(bar);
    if (!recA || !recB) {
      compareSlot.appendChild(el('div', { class: 'card card-pad' }, el('p', { class: 'muted' }, '至少需要两条记录才能对比。运行一次推演并“存为作业记录”后即可对比。')));
      return;
    }
    compareSlot.appendChild(renderCompareBody(recA, recB));
  }

  function renderCompareBody(a: JobRecord, b: JobRecord): HTMLElement {
    const wrap = el('div', {});
    // 热图并排
    const thumbA = el('canvas', { class: 'rc-thumb', style: 'width:100%;height:260px;border-radius:10px' }) as HTMLCanvasElement;
    const thumbB = el('canvas', { class: 'rc-thumb', style: 'width:100%;height:260px;border-radius:10px' }) as HTMLCanvasElement;
    requestAnimationFrame(() => {
      const pa = store.getPlot(a.plotId);
      const pb = store.getPlot(b.plotId);
      if (pa) renderHeatThumb(thumbA, a.grid, pa, 460, 260);
      if (pb) renderHeatThumb(thumbB, b.grid, pb, 460, 260);
    });
    const heatCol = (rec: JobRecord, cv: HTMLCanvasElement, tone: string) => el('div', { class: 'card' },
      el('div', { class: 'card-head' }, badge(tone === 'a' ? '记录 A' : '记录 B', tone === 'a' ? 'blue' : 'green'), el('h3', { style: 'font-size:13.5px' }, rec.name)),
      el('div', { class: 'card-body' }, cv),
    );
    wrap.appendChild(el('div', { class: 'compare-col mb-16' }, heatCol(a, thumbA, 'a'), heatCol(b, thumbB, 'b')));

    // 结论
    const windDelta = b.weather.windSpeed - a.weather.windSpeed;
    const alarmChanged = a.summary.alarm !== b.summary.alarm;
    const conclusion = el('div', { class: `alarm-banner ${b.summary.alarm || a.summary.alarm ? 'danger' : 'safe'}` },
      el('div', { class: 'alarm-ico', html: icon('compare', 22) }),
      el('div', { style: 'flex:1' },
        el('h3', {}, '对比结论'),
        el('p', {},
          `风速 ${a.weather.windSpeed.toFixed(1)} → ${b.weather.windSpeed.toFixed(1)} m/s（${windDelta >= 0 ? '+' : ''}${windDelta.toFixed(1)}），风向 ${a.weather.windDirDeg}°→${b.weather.windDirDeg}°；` +
          `覆盖率 ${a.summary.coveragePct}% → ${b.summary.coveragePct}%，CV ${a.summary.cvPct}% → ${b.summary.cvPct}%；` +
          (alarmChanged ? `报警状态 ${a.summary.alarm ? '超限' : '安全'} → ${b.summary.alarm ? '超限' : '安全'}。` : `两次均${a.summary.alarm ? '超限' : '安全'}。`) +
          `建议缓冲 ${a.summary.recommendedBufferM}m → ${b.summary.recommendedBufferM}m。`),
      ),
    );
    wrap.appendChild(conclusion);

    // 参数 diff
    const paramRows: [string, string, string][] = [
      ['风速', `${a.weather.windSpeed} m/s`, `${b.weather.windSpeed} m/s`],
      ['风向（吹向）', `${a.weather.windDirDeg}° ${windDirText(a.weather.windDirDeg)}`, `${b.weather.windDirDeg}° ${windDirText(b.weather.windDirDeg)}`],
      ['气温 / 湿度', `${a.weather.tempC}°C / ${a.weather.humidityPct}%`, `${b.weather.tempC}°C / ${b.weather.humidityPct}%`],
      ['机型', a.aircraftName, b.aircraftName],
      ['喷头', a.nozzleName, b.nozzleName],
      ['整机流量', `${a.spray.flowLMin} L/min`, `${b.spray.flowLMin} L/min`],
      ['速度 / 高度', `${a.spray.speedMs} m/s / ${a.spray.heightM} m`, `${b.spray.speedMs} m/s / ${b.spray.heightM} m`],
      ['喷幅 / 粒子数', `${a.spray.swathM} m / ${a.spray.particleCount.toLocaleString()}`, `${b.spray.swathM} m / ${b.spray.particleCount.toLocaleString()}`],
      ['随机种子', String(a.spray.seed), String(b.spray.seed)],
      ['航线总长 / 覆盖率', `${a.routeStats.totalLengthM} m / ${a.routeStats.coveragePct}%`, `${b.routeStats.totalLengthM} m / ${b.routeStats.coveragePct}%`],
    ];
    const diffCard = el('div', { class: 'card mb-16' },
      el('div', { class: 'card-head' }, el('h3', {}, '天气与参数差异')),
      el('div', { class: 'card-body', style: 'padding-top:6px' },
        el('div', {}, ...paramRows.flatMap(([label, va, vb]) => [
          el('div', { class: 'diff-row' },
            el('span', { class: 'd-label' }, label),
            el('span', { class: 'diff-val' }, va),
            el('span', { class: 'diff-arrow' }, '→'),
            el('span', { class: 'diff-val' }, vb),
          ),
        ])),
      ),
    );
    wrap.appendChild(diffCard);

    // 指标对比条
    const barsHost = el('div', {});
    drawCompareBars(barsHost, [
      { label: '覆盖率 %（越高越好）', a: a.summary.coveragePct, b: b.summary.coveragePct, format: (v) => v.toFixed(1) + '%' },
      { label: '均匀度 CV %（越低越好）', a: a.summary.cvPct, b: b.summary.cvPct, format: (v) => v.toFixed(1) + '%' },
      { label: '建议缓冲距离 m（越小越安全）', a: a.summary.recommendedBufferM, b: b.summary.recommendedBufferM, format: (v) => v.toFixed(1) + 'm' },
      { label: '最大敏感区沉积 mg/m²', a: Math.max(0, ...a.summary.sensitive.map((z) => z.densityMgM2)), b: Math.max(0, ...b.summary.sensitive.map((z) => z.densityMgM2)), format: (v) => v.toFixed(2) },
    ]);
    wrap.appendChild(el('div', { class: 'card mb-16' },
      el('div', { class: 'card-head' }, el('h3', {}, '关键指标对比（蓝=A，绿=B）')),
      el('div', { class: 'card-body' }, barsHost),
    ));

    // 敏感区对照
    const zoneRows: HTMLElement[] = [];
    const ids = new Set([...a.summary.sensitive.map((z) => z.zoneId), ...b.summary.sensitive.map((z) => z.zoneId)]);
    for (const id of ids) {
      const za = a.summary.sensitive.find((z) => z.zoneId === id);
      const zb = b.summary.sensitive.find((z) => z.zoneId === id);
      zoneRows.push(el('div', { class: 'diff-row' },
        el('span', { class: 'd-label' }, za?.name ?? zb?.name ?? id),
        el('span', { class: `diff-val ${za?.exceeded ? 'worse' : 'better'}` }, za ? `${za.densityMgM2.toFixed(2)} mg/m² ${za.exceeded ? '⚠' : '✓'}` : '—'),
        el('span', { class: 'diff-arrow' }, '→'),
        el('span', { class: `diff-val ${zb?.exceeded ? 'worse' : 'better'}` }, zb ? `${zb.densityMgM2.toFixed(2)} mg/m² ${zb.exceeded ? '⚠' : '✓'}` : '—'),
      ));
    }
    wrap.appendChild(el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '敏感区沉积对照')),
      el('div', { class: 'card-body', style: 'padding-top:6px' }, el('div', {}, ...zoneRows)),
    ));
    return wrap;
  }

  function renderGrid(): void {
    grid.innerHTML = '';
    if (store.records.length === 0) {
      grid.appendChild(emptyState(icon('db', 34), '还没有作业记录', '在“喷洒推演”页完成一次完整推演后，点击“存为作业记录”。',
        btn('去推演', () => ctx.navigate('sim'), 'primary', icon('play'))));
      return;
    }
    for (const rec of store.records) {
      const plot = store.getPlot(rec.plotId);
      const thumb = el('canvas', { class: 'rc-thumb' }) as HTMLCanvasElement;
      requestAnimationFrame(() => { if (plot) renderHeatThumb(thumb, rec.grid, plot, 168, 120); });
      const isA = compareA === rec.id;
      const isB = compareB === rec.id;
      const card = el('div', { class: 'record-card', onClick: () => { session.analysisRecordId = rec.id; ctx.navigate('analysis'); } },
        el('div', { class: 'rc-head' },
          el('div', { style: 'flex:1;min-width:0' },
            el('div', { class: 'rc-title' }, rec.name),
            el('div', { class: 'rc-date' }, fmtTime(rec.createdAt)),
          ),
          rec.summary.alarm ? badge('漂移报警', 'red') : badge('安全', 'green'),
        ),
        el('div', { class: 'rc-thumbs' }, thumb),
        el('div', { class: 'rc-meta' },
          badge(rec.plotName, 'gray'),
          badge(`${rec.weather.windSpeed}m/s ${windDirText(rec.weather.windDirDeg)}`, 'blue'),
          badge(`CV ${rec.summary.cvPct}%`, 'gray'),
        ),
        el('div', { class: 'rc-metrics' },
          metric('覆盖率', `${rec.summary.coveragePct}%`, 'good'),
          metric('CV', `${rec.summary.cvPct}%`, rec.summary.cvPct < 45 ? 'good' : 'warn'),
          metric('缓冲', `${rec.summary.recommendedBufferM}m`, rec.summary.alarm ? 'bad' : 'good'),
        ),
        el('div', { class: 'btn-row', onClick: (e: Event) => e.stopPropagation() },
          btn(isA ? '✓ 对比 A' : '设为 A', () => { compareA = rec.id; session.compareA = rec.id; renderCompare(); renderGrid(); toast(`对比 A：${rec.name}`, 'info'); }, isA ? 'primary' : 'ghost', icon('compare', 14)),
          btn(isB ? '✓ 对比 B' : '设为 B', () => { compareB = rec.id; session.compareB = rec.id; renderCompare(); renderGrid(); toast(`对比 B：${rec.name}`, 'info'); }, isB ? 'primary' : 'ghost', icon('compare', 14)),
          btn('导出', () => downloadJson(`${rec.id}.json`, rec), 'ghost', icon('download', 14)),
          btn('删除', () => confirmDelete(rec), 'danger', icon('trash', 14)),
        ),
      );
      grid.appendChild(card);
    }
  }
  function metric(k: string, v: string, tone: 'good' | 'warn' | 'bad'): HTMLElement {
    const color = tone === 'good' ? 'var(--accent-strong)' : tone === 'bad' ? 'var(--red)' : 'var(--amber)';
    return el('div', { class: 'rc-metric' }, el('div', { class: 'k' }, k), el('div', { class: 'v', style: `color:${color}` }, v));
  }

  function confirmDelete(rec: JobRecord): void {
    modal('删除作业记录', `确定删除“${rec.name}”吗？IndexedDB 中的该记录将被永久删除。`, [
      { label: '取消' },
      { label: '删除', kind: 'danger', onClick: (h) => {
        h.close();
        store.deleteRecord(rec.id).then(() => {
          toast('记录已删除', 'ok');
          if (compareA === rec.id) compareA = store.records[0]?.id ?? '';
          if (compareB === rec.id) compareB = store.records[0]?.id ?? '';
          session.compareA = compareA; session.compareB = compareB;
          refresh();
        });
      } },
    ]);
  }

  renderCompare();
  renderGrid();

  return () => { destroyed = true; };
}

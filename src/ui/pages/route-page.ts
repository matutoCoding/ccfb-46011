// 页面 03：航线规划 —— 选地块/机型/喷头，按喷幅生成弓字形航线，避障绕飞、转弯关喷，保存并进入推演。
import { store } from '../../state/store';
import { el, btn, badge, toast, select, slider, numberInput, statCard } from '../dom';
import { icon } from '../icons';
import { MapView } from '../map2d';
import { generateRoute, autoAngleForPlot } from '../../core/route';
import type { Route } from '../../core/types';
import type { PageCtx, PageCleanup } from '../app';

export function mountRoutePage(root: HTMLElement, ctx: PageCtx): PageCleanup {
  let map: MapView | null = null;
  let destroyed = false;
  let plotId = store.settings.currentPlotId;
  let aircraftId = store.settings.currentAircraftId;
  let nozzleId = store.settings.currentNozzleId;
  let angleDeg = 0;
  let overlap = 10;
  let clearance = 3;
  let speed = 4.5;
  let height = 2.6;
  let route: Route | null = null;

  root.innerHTML = '';
  root.appendChild(el('div', { class: 'page-head' },
    el('div', {},
      el('h1', {}, '航线规划'),
      el('div', { class: 'desc' }, '按喷幅与重叠率自动生成弓字形作业航线；扫描线裁剪地块边界，障碍物与水塘按安全间距膨胀后自动绕行，行间转弯与绕障段关闭喷洒。'),
    ),
  ));

  const layout = el('div', { class: 'grid grid--sidebar' });
  const ctrlCol = el('div', { style: 'display:flex;flex-direction:column;gap:14px;min-width:0' });
  const rightCol = el('div', { style: 'min-width:0;display:flex;flex-direction:column;gap:14px' });
  layout.appendChild(ctrlCol);
  layout.appendChild(rightCol);
  root.appendChild(layout);

  // 控制卡
  const plotSel = select<string>({
    value: plotId, options: store.plots.map((p) => ({ value: p.id, label: p.name })),
    onChange: (v) => { plotId = v; onSelectionChanged(); },
  });
  const acSel = select<string>({
    value: aircraftId, options: store.aircraft.map((a) => ({ value: a.id, label: a.name })),
    onChange: (v) => { aircraftId = v; const ac = store.getAircraft(v)!; nozzleId = ac.nozzles[0]?.id ?? ''; speed = ac.speedMs; height = ac.heightM; onSelectionChanged(); },
  });
  const nozzleSelWrap = el('div', {});
  const angleSlider = slider({ label: '航线方向角（0°=沿东-西长边）', min: 0, max: 180, step: 1, value: angleDeg, unit: '°', onChange: (v) => { angleDeg = v; } });
  const overlapSlider = slider({ label: '喷幅重叠率', min: 0, max: 30, step: 1, value: overlap, unit: '%', onChange: (v) => { overlap = v; } });
  const clearSlider = slider({ label: '障碍物安全间距', min: 1, max: 8, step: 0.5, value: clearance, unit: 'm', onChange: (v) => { clearance = v; } });
  const speedField = numberInput({ label: '作业速度', value: speed, min: 0.5, max: 15, step: 0.1, unit: 'm/s', onChange: (v) => { speed = v; } });
  const heightField = numberInput({ label: '飞行高度', value: height, min: 1, max: 12, step: 0.1, unit: 'm', onChange: (v) => { height = v; } });

  const ctrlCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '规划参数')),
    el('div', { class: 'card-body' },
      el('div', { class: 'field' }, el('label', {}, '地块'), plotSel),
      el('div', { class: 'field' }, el('label', {}, '机型'), acSel),
      el('div', { class: 'field' }, el('label', {}, '喷头 / 粒径分布'), nozzleSelWrap),
      angleSlider.root,
      el('div', { class: 'btn-row mb-12' }, btn('沿地块最长边自动定向', () => {
        const p = store.getPlot(plotId);
        if (p) { angleDeg = Math.round(((autoAngleForPlot(p) * 180) / Math.PI + 360) % 180); angleSlider.set(angleDeg); }
      }, 'ghost', icon('route', 15))),
      overlapSlider.root,
      clearSlider.root,
      el('div', { class: 'form-grid-2' }, speedField, heightField),
      el('div', { class: 'btn-row mt-16' },
        btn('生成航线', () => generate(), 'primary', icon('route')),
        btn('保存航线', () => save(false), 'success', icon('check')),
        btn('保存并去推演', () => { save(true); ctx.navigate('sim'); }, 'primary', icon('play')),
      ),
    ),
  );
  ctrlCol.appendChild(ctrlCard);

  // 说明卡
  ctrlCol.appendChild(el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '图例与规则')),
    el('div', { class: 'card-body' },
      legendRow('#15935a', '绿色实线', '作业喷段（开喷）'),
      legendRow('#94a3b8', '灰色虚线', '行间转弯 / 连接段（关喷）'),
      legendRow('#f59e0b', '橙色虚线', '绕障 detour（关喷）'),
      el('div', { class: 'small muted mt-12', style: 'line-height:1.8' },
        '· 行距 = 喷幅 ×(1 − 重叠率)\n· 扫描线与边界求交，凹多边形支持多区间\n· 障碍/水塘按安全间距膨胀后求阻挡区间\n· 转弯与绕障段在推演中自动关闭喷洒'),
    ),
  ));

  // 统计区
  const statsRow = el('div', { class: 'grid grid-3', id: 'route-stats' });
  rightCol.appendChild(statsRow);

  // 地图
  const mapWrap = el('div', { class: 'map-frame', style: 'height:calc(100vh - 250px);min-height:520px' });
  const mapLegend = el('div', { class: 'map-legend' },
    el('div', { class: 'lg-row' }, el('span', { class: 'lg-swatch', style: 'background:#15935a' }), '喷段'),
    el('div', { class: 'lg-row' }, el('span', { class: 'lg-swatch', style: 'background:repeating-linear-gradient(90deg,#94a3b8 0 4px,transparent 4px 8px)' }), '转弯关喷'),
    el('div', { class: 'lg-row' }, el('span', { class: 'lg-swatch', style: 'background:repeating-linear-gradient(90deg,#f59e0b 0 4px,transparent 4px 8px)' }), '绕障'),
  );
  mapWrap.appendChild(mapLegend);
  rightCol.appendChild(mapWrap);

  // 航段构成表
  const segCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '航段构成')),
    el('div', { class: 'card-body table-wrap', id: 'seg-table' }),
  );
  rightCol.appendChild(segCard);

  function legendRow(color: string, swatch: string, text: string): HTMLElement {
    return el('div', { class: 'lg-row', style: 'margin:6px 0;font-size:12.5px;color:var(--fg-2)' },
      el('span', { class: 'lg-swatch', style: `background:${color}` }),
      el('span', { style: 'font-weight:600;min-width:96px' }, swatch),
      el('span', { class: 'muted' }, text),
    );
  }

  function renderNozzleSelect(): void {
    nozzleSelWrap.innerHTML = '';
    const ac = store.getAircraft(aircraftId);
    if (!ac) return;
    nozzleSelWrap.appendChild(select<string>({
      value: nozzleId,
      options: ac.nozzles.map((n) => ({ value: n.id, label: n.name, sub: `D50 ${n.d50Um}µm` })),
      onChange: (v) => { nozzleId = v; generate(); },
    }));
  }

  function onSelectionChanged(): void {
    renderNozzleSelect();
    const p = store.getPlot(plotId);
    if (p) angleDeg = Math.round(((autoAngleForPlot(p) * 180) / Math.PI + 360) % 180);
    angleSlider.set(angleDeg);
    const si = speedField.querySelector('input') as HTMLInputElement | null;
    const hi = heightField.querySelector('input') as HTMLInputElement | null;
    if (si) si.value = String(speed);
    if (hi) hi.value = String(height);
    generate();
  }

  function generate(): void {
    const plot = store.getPlot(plotId);
    const ac = store.getAircraft(aircraftId);
    const nozzle = ac?.nozzles.find((n) => n.id === nozzleId) ?? ac?.nozzles[0];
    if (!plot || !ac || !nozzle) { toast('请先选择地块与机型喷头', 'err'); return; }
    if (plot.boundary.length < 3) { toast('该地块尚未绘制边界', 'err'); return; }
    route = generateRoute(plot, {
      angleRad: (angleDeg * Math.PI) / 180,
      swathM: ac.swathM,
      overlapPct: overlap,
      clearanceM: clearance,
      speedMs: speed,
      heightM: height,
      nozzleId: nozzle.id,
      aircraftId: ac.id,
    });
    if (!map) {
      map = new MapView(mapWrap);
    }
    map.setPlot(plot);
    map.setOptions({
      showDem: true, showSensitive: true, showPonds: true, showObstacles: true,
      showRoute: true, route,
      windDirDeg: store.settings.weather.windDirDeg, windSpeed: store.settings.weather.windSpeed,
    });
    renderStats(route);
    renderSegTable(route);
  }

  function renderStats(r: Route): void {
    statsRow.innerHTML = '';
    const s = r.stats;
    statsRow.appendChild(statCard('航线总长', `${s.totalLengthM}`, 'm（含转弯/绕障）', 'default', icon('route')));
    statsRow.appendChild(statCard('作业喷段长', `${s.sprayLengthM}`, `行距 ${r.spacingM} m`, 'good', icon('droplet')));
    statsRow.appendChild(statCard('转弯次数', `${s.turnCount}`, `绕障 ${s.detourCount} 处`, 'warn', icon('reset')));
    statsRow.appendChild(statCard('预计作业时间', `${s.estimatedMin}`, `分钟 @ ${speed} m/s`, 'default', icon('gauge')));
    statsRow.appendChild(statCard('规划覆盖面积', `${s.coveredAreaM2.toLocaleString()}`, `m² ≈ ${(s.coveredAreaM2 / 666.667).toFixed(1)} 亩`, 'good', icon('plots')));
    statsRow.appendChild(statCard('地块覆盖率', `${s.coveragePct}%`, '按喷幅×喷段长度估算', s.coveragePct >= 95 ? 'good' : 'warn', icon('target')));
  }

  function renderSegTable(r: Route): void {
    const tbl = document.getElementById('seg-table')!;
    const counts = { pass: 0, turn: 0, detour: 0, link: 0 };
    const len = { pass: 0, turn: 0, detour: 0, link: 0 };
    for (const s of r.segments) {
      counts[s.kind]++;
      len[s.kind] += Math.hypot(s.bx - s.ax, s.bz - s.az);
    }
    tbl.innerHTML = `
      <table class="data-table">
        <thead><tr><th>航段类型</th><th class="num">段数</th><th class="num">长度合计</th><th>喷洒</th><th>说明</th></tr></thead>
        <tbody>
          <tr><td><span class="dot" style="background:#15935a"></span> 作业喷段</td><td class="num">${counts.pass}</td><td class="num">${len.pass.toFixed(0)} m</td><td>${badge('开喷', 'green')}</td><td class="muted">沿弓字作业行</td></tr>
          <tr><td><span class="dot" style="background:#94a3b8"></span> 行间转弯</td><td class="num">${counts.turn}</td><td class="num">${len.turn.toFixed(0)} m</td><td>${badge('关喷', 'gray')}</td><td class="muted">弓字掉头连接</td></tr>
          <tr><td><span class="dot" style="background:#f59e0b"></span> 绕障绕行</td><td class="num">${counts.detour}</td><td class="num">${len.detour.toFixed(0)} m</td><td>${badge('关喷', 'amber')}</td><td class="muted">绕开障碍/水塘</td></tr>
          <tr><td><span class="dot" style="background:#cbd5e1"></span> 绕障连接</td><td class="num">${counts.link}</td><td class="num">${len.link.toFixed(0)} m</td><td>${badge('关喷', 'gray')}</td><td class="muted">进出绕行偏移</td></tr>
        </tbody>
      </table>`;
  }

  function save(navigateAfter: boolean): void {
    if (!route) return;
    route.speedMs = speed;
    route.heightM = height;
    store.saveRoute(route).then(() => {
      store.updateSettings({ currentPlotId: plotId, currentAircraftId: aircraftId, currentNozzleId: nozzleId });
      toast('航线已保存，推演页将使用该航线', 'ok');
      if (navigateAfter) ctx.navigate('sim');
    });
  }

  // 初始化：若已有匹配当前选择的保存航线则载入其参数，否则直接生成
  renderNozzleSelect();
  const saved = store.currentRoute();
  if (saved && saved.plotId === plotId && saved.aircraftId === aircraftId && saved.nozzleId === nozzleId) {
    route = saved;
    angleDeg = Math.round((saved.angleRad * 180) / Math.PI);
    overlap = saved.overlapPct;
    clearance = saved.clearanceM;
    speed = saved.speedMs;
    height = saved.heightM;
    angleSlider.set(angleDeg);
    overlapSlider.set(overlap);
    clearSlider.set(clearance);
  } else {
    const p = store.getPlot(plotId);
    if (p) angleDeg = Math.round(((autoAngleForPlot(p) * 180) / Math.PI + 360) % 180);
    angleSlider.set(angleDeg);
  }
  generate();

  return () => {
    destroyed = true;
    map?.destroy();
    map = null;
  };
}

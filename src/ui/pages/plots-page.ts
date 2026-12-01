// 页面 01：地块管理 —— 地块边界绘制、高程导入/梯田生成、敏感作物与水塘/障碍标注。
import { store } from '../../state/store';
import { el, btn, badge, toast, modal, sectionTitle, select, numberInput } from '../dom';
import { icon } from '../icons';
import { MapView, type DrawMode } from '../map2d';
import { uid, areaMu, polygonAreaM2, boundsOf } from '../../core/geo';
import { parseDemFile, makeTerraceDemForBounds, makeFlatDemForBounds } from '../../core/dem';
import { CROP_LABELS, OBSTACLE_LABELS } from '../../core/labels';
import type { Plot, SensitiveCropKind, ObstacleKind, Vec2 } from '../../core/types';
import type { PageCtx, PageCleanup } from '../app';

export function mountPlotsPage(root: HTMLElement, _ctx: PageCtx): PageCleanup {
  let map: MapView | null = null;
  let destroyed = false;
  let selectedId = store.settings.currentPlotId && store.getPlot(store.settings.currentPlotId)
    ? store.settings.currentPlotId
    : store.plots[0]?.id ?? '';
  let drawMode: DrawMode = 'none';
  let sensKind: SensitiveCropKind = 'mulberry';
  let sensThreshold = 4;
  let obsKind: ObstacleKind = 'tree';
  let obsHeight = 8;
  const layers = { dem: true, sensitive: true, ponds: true, obstacles: true };

  root.classList.add('plots-page');

  function currentPlot(): Plot | undefined {
    return store.getPlot(selectedId);
  }

  function build(): void {
    if (destroyed) return;
    root.innerHTML = '';
    const plot = currentPlot();

    // 隐藏高程文件输入（提前声明，供信息卡按钮引用）
    const demFileInput = el('input', { type: 'file', accept: '.json,.csv,.txt', style: 'display:none', on: { change: (e: Event) => {
      const f = (e.target as HTMLInputElement).files?.[0];
      if (!f) return;
      parseDemFile(f).then((d) => {
        plot!.dem = d;
        toast(`高程已导入：${d.nx}×${d.nz} 网格`, 'ok');
        refreshMap();
      }).catch((err) => toast((err as Error).message, 'err'));
      (e.target as HTMLInputElement).value = '';
    } } }) as HTMLInputElement;

    // 页头
    const plotSelect = select<string>({
      value: selectedId,
      options: store.plots.map((p) => ({ value: p.id, label: p.name })),
      onChange: (v) => {
        selectedId = v;
        store.updateSettings({ currentPlotId: v });
        rebuild();
      },
    });
    const head = el('div', { class: 'page-head' },
      el('div', {},
        el('h1', {}, '地块与要素'),
        el('div', { class: 'desc' }, '在地图上绘制地块边界，导入高程 DEM 或一键生成梯田；标注敏感作物区、水塘与障碍物，供航线避障与飘移报警使用。'),
      ),
      el('div', { class: 'actions' },
        el('span', { style: 'display:inline-flex;align-items:center;gap:8px' }, el('span', { class: 'muted small' }, '当前地块'), plotSelect),
        btn('新建地块', () => createNewPlot(), 'primary', icon('plus')),
      ),
    );
    root.appendChild(head);

    if (!plot) {
      root.appendChild(el('div', { class: 'card card-pad' }, '暂无地块，请点击“新建地块”。'));
      return;
    }

    const layout = el('div', { class: 'grid grid--sidebar' });

    // ---------- 左：控制面板 ----------
    const side = el('div', { style: 'display:flex;flex-direction:column;gap:14px;min-width:0' });

    // 绘制工具卡
    const coordLabel = el('span', { class: 'mono' }, 'x —, z —');
    const drawHint = el('div', { class: 'map-hint', style: 'position:static;display:none;margin-bottom:8px' }, '');
    const toolCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '绘制与标注'), el('div', { class: 'spacer' }), badge('点击加点 · 双击/回车闭合', 'blue')),
      el('div', { class: 'card-body' },
        drawHint,
        el('div', { class: 'btn-row', style: 'margin-bottom:10px' },
          toolButton('boundary', '绘制边界', 'plots'),
          toolButton('sensitive', '敏感作物', 'shield'),
          toolButton('pond', '水塘', 'droplet'),
          toolButton('obstacle', '障碍物', 'cube'),
        ),
        el('div', { id: 'draw-cfg', style: 'display:none' }),
        el('div', { class: 'btn-row', style: 'margin-top:4px' },
          btn('撤销顶点', () => map?.undoDraw(), 'ghost', icon('reset')),
          btn('取消绘制', () => { drawMode = 'none'; map?.cancelDraw(); syncToolButtons(); updateDrawCfg(); }),
          btn('完成闭合', () => map?.finishDraw(), 'success', icon('check')),
        ),
        el('div', { class: 'mt-12' },
          el('div', { class: 'small muted mb-8' }, '图层'),
          layerCheck('dem', '高程渲染 / 等高线'),
          layerCheck('sensitive', '敏感作物区'),
          layerCheck('ponds', '水塘'),
          layerCheck('obstacles', '障碍物'),
        ),
      ),
    );
    side.appendChild(toolCard);

    // 地块信息卡
    const areaMuVal = areaMu(plot.boundary);
    const areaM2 = polygonAreaM2(plot.boundary);
    const b = plot.boundary.length ? boundsOf(plot.boundary) : null;
    const dem = plot.dem;
    const infoCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, '地块信息')),
      el('div', { class: 'card-body' },
        el('div', { class: 'field' }, el('label', {}, '地块名称'), nameInput(plot)),
        el('div', { class: 'field' }, el('label', {}, '位置/备注'), locInput(plot)),
        el('div', { class: 'grid grid-2', style: 'gap:10px' },
          statMini('面积', `${areaMuVal.toFixed(1)} 亩`),
          statMini('面积', `${Math.round(areaM2).toLocaleString()} m²`),
          statMini('边界顶点', `${plot.boundary.length}`),
          statMini('高程来源', demSourceLabel(dem.source)),
        ),
        el('div', { class: 'kv-list mt-12' },
          el('span', { class: 'k' }, 'DEM 网格'), el('span', { class: 'v' }, `${dem.nx}×${dem.nz} / ${dem.cell}m`),
          el('span', { class: 'k' }, '高程范围'), el('span', { class: 'v' }, `${minH(dem).toFixed(1)} ~ ${maxH(dem).toFixed(1)} m`),
          b ? el('span', { class: 'k' }, '坐标范围 x') : null, b ? el('span', { class: 'v' }, `${b.minX.toFixed(0)} ~ ${b.maxX.toFixed(0)}`) : null,
          b ? el('span', { class: 'k' }, '坐标范围 z') : null, b ? el('span', { class: 'v' }, `${b.minZ.toFixed(0)} ~ ${b.maxZ.toFixed(0)}`) : null,
        ),
        el('div', { class: 'btn-row mt-16' },
          btn('导入高程文件', () => demFileInput.click(), 'ghost', icon('upload')),
          btn('生成梯田高程', () => generateTerrace(plot), 'ghost', icon('layers')),
          btn('保存地块', () => savePlot(plot), 'primary', icon('check')),
          btn('删除地块', () => deletePlot(plot), 'danger', icon('trash')),
        ),
        demFileInput,
      ),
    );
    side.appendChild(infoCard);

    // 要素清单卡
    const featCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' }, el('h3', {}, `要素清单（${plot.sensitive.length + plot.ponds.length + plot.obstacles.length}）`)),
      el('div', { class: 'card-body', style: 'padding-top:8px' },
        featureList(plot),
      ),
    );
    side.appendChild(featCard);
    layout.appendChild(side);

    // ---------- 右：地图 ----------
    const mapWrap = el('div', { class: 'map-frame', style: 'height:calc(100vh - 150px);min-height:560px' });
    const coordBox = el('div', { class: 'map-coord' }, coordLabel);
    mapWrap.appendChild(coordBox);
    layout.appendChild(mapWrap);
    root.appendChild(layout);

    map = new MapView(mapWrap);
    map.setPlot(plot);
    map.setOptions({
      showDem: layers.dem, showSensitive: layers.sensitive, showPonds: layers.ponds, showObstacles: layers.obstacles,
      drawMode,
      onHover: (p) => {
        coordLabel.textContent = p ? `x ${p.x.toFixed(1)} · z ${p.z.toFixed(1)} m` : 'x —, z —';
      },
      onDrawComplete: (pts, mode) => handleDrawComplete(plot, pts, mode),
    });
    syncToolButtons();
    updateDrawCfg();
  }

  const toolButtons: Record<string, HTMLButtonElement> = {};
  function toolButton(mode: DrawMode, label: string, ico: string): HTMLButtonElement {
    const b = el('button', { class: 'map-tool-btn', onClick: () => selectDrawMode(mode) }, el('span', { html: icon(ico, 15) }), label) as HTMLButtonElement;
    toolButtons[mode] = b;
    return b;
  }

  function layerCheck(key: keyof typeof layers, label: string): HTMLElement {
    const cb = el('input', { type: 'checkbox', checked: layers[key], on: { change: () => {
      layers[key] = (cb as HTMLInputElement).checked;
      refreshMap();
    } } }) as HTMLInputElement;
    return el('label', { class: 'check-row' }, cb, label);
  }

  function nameInput(plot: Plot): HTMLInputElement {
    return el('input', { class: 'input', value: plot.name, on: { input: (e) => { plot.name = (e.target as HTMLInputElement).value; } } }) as HTMLInputElement;
  }
  function locInput(plot: Plot): HTMLInputElement {
    return el('input', { class: 'input', value: plot.location ?? '', placeholder: '如：河东灌区 A 片', on: { input: (e) => { plot.location = (e.target as HTMLInputElement).value; } } }) as HTMLInputElement;
  }

  function statMini(label: string, value: string): HTMLElement {
    return el('div', { class: 'stat-card', style: 'padding:10px 12px' },
      el('div', { class: 'stat-top', style: 'font-size:11px' }, label),
      el('div', { class: 'stat-value', style: 'font-size:18px;margin-top:2px' }, value),
    );
  }

  function featureList(plot: Plot): HTMLElement {
    const wrap = el('div', {});
    const row = (color: string, title: string, sub: string, onDel: () => void, onFocus: () => void) => {
      const r = el('div', { class: 'data-table', style: 'display:flex;align-items:center;gap:10px;padding:8px 6px;border-bottom:1px solid var(--border);cursor:pointer', onClick: onFocus },
        el('span', { style: `width:10px;height:10px;border-radius:3px;background:${color};flex:0 0 10px` }),
        el('div', { style: 'flex:1;min-width:0' },
          el('div', { style: 'font-weight:650;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis' }, title),
          el('div', { class: 'small muted' }, sub),
        ),
        el('button', { class: 'btn btn-sm btn-danger', onClick: (e: Event) => { e.stopPropagation(); onDel(); } }, icon('trash', 14)),
      );
      wrap.appendChild(r);
    };
    for (const z of plot.sensitive) {
      row('#7c3aed', z.name, `${CROP_LABELS[z.kind]} · 阈值 ${z.thresholdMgM2} mg/m² · ${areaMu(z.points).toFixed(2)}亩`,
        () => { plot.sensitive = plot.sensitive.filter((x) => x.id !== z.id); refreshAfterMutation(); toast('已删除敏感区'); },
        () => map?.setOptions({ selectedId: z.id }));
    }
    for (const p of plot.ponds) {
      row('#0284c7', p.name, `水塘 · ${areaMu(p.points).toFixed(2)}亩`,
        () => { plot.ponds = plot.ponds.filter((x) => x.id !== p.id); refreshAfterMutation(); toast('已删除水塘'); },
        () => map?.setOptions({ selectedId: p.id }));
    }
    for (const o of plot.obstacles) {
      row('#475569', o.name, `${OBSTACLE_LABELS[o.kind]} · 高 ${o.heightM}m`,
        () => { plot.obstacles = plot.obstacles.filter((x) => x.id !== o.id); refreshAfterMutation(); toast('已删除障碍'); },
        () => map?.setOptions({ selectedId: o.id }));
    }
    if (!wrap.children.length) wrap.appendChild(el('div', { class: 'empty-state', style: 'padding:28px 12px' }, el('p', {}, '尚未标注任何要素，使用上方工具在地图上绘制。')));
    return wrap;
  }

  function selectDrawMode(mode: DrawMode): void {
    drawMode = drawMode === mode ? 'none' : mode;
    map?.startDraw(drawMode === 'none' ? 'none' : mode);
    if (drawMode === 'none') map?.cancelDraw();
    syncToolButtons();
    updateDrawCfg();
  }

  function syncToolButtons(): void {
    for (const [mode, b] of Object.entries(toolButtons)) {
      b.classList.toggle('active', mode === drawMode);
    }
  }

  function updateDrawCfg(): void {
    const cfg = root.querySelector('#draw-cfg') as HTMLElement | null;
    const hint = root.querySelector('.map-hint') as HTMLElement | null;
    if (!cfg) return;
    cfg.innerHTML = '';
    if (drawMode === 'sensitive') {
      cfg.style.display = 'block';
      const kindSel = select<SensitiveCropKind>({
        value: sensKind,
        options: (Object.keys(CROP_LABELS) as SensitiveCropKind[]).map((k) => ({ value: k, label: CROP_LABELS[k] })),
        onChange: (v) => { sensKind = v; },
      });
      const th = numberInput({ value: sensThreshold, min: 0.5, max: 100, step: 0.5, unit: 'mg/m²', onChange: (v) => { sensThreshold = v; } });
      cfg.appendChild(el('div', { class: 'form-grid-2' },
        el('div', { class: 'field' }, el('label', {}, '敏感作物'), kindSel),
        el('div', { class: 'field' }, el('label', {}, '报警阈值'), th),
      ));
      if (hint) { hint.style.display = 'block'; hint.textContent = '在地图上依次点击顶点绘制敏感区，双击或回车闭合；右键撤销上一点。'; }
    } else if (drawMode === 'obstacle') {
      cfg.style.display = 'block';
      const kindSel = select<ObstacleKind>({
        value: obsKind,
        options: (Object.keys(OBSTACLE_LABELS) as ObstacleKind[]).map((k) => ({ value: k, label: OBSTACLE_LABELS[k] })),
        onChange: (v) => { obsKind = v; },
      });
      const h = numberInput({ value: obsHeight, min: 1, max: 30, step: 0.5, unit: 'm', onChange: (v) => { obsHeight = v; } });
      cfg.appendChild(el('div', { class: 'form-grid-2' },
        el('div', { class: 'field' }, el('label', {}, '障碍类型'), kindSel),
        el('div', { class: 'field' }, el('label', {}, '高度'), h),
      ));
      if (hint) { hint.style.display = 'block'; hint.textContent = '绘制障碍物轮廓（树木/建筑/电线杆），航线将按安全间距自动绕避。'; }
    } else if (drawMode === 'pond') {
      cfg.style.display = 'none';
      if (hint) { hint.style.display = 'block'; hint.textContent = '绘制水塘边界，航线将绕开水面。'; }
    } else if (drawMode === 'boundary') {
      cfg.style.display = 'none';
      if (hint) { hint.style.display = 'block'; hint.textContent = '绘制地块边界：至少 3 个顶点，双击/回车闭合。面积将自动计算（1 亩 = 666.67 m²）。'; }
    } else {
      cfg.style.display = 'none';
      if (hint) hint.style.display = 'none';
    }
  }

  function handleDrawComplete(plot: Plot, pts: Vec2[], mode: DrawMode): void {
    drawMode = 'none';
    if (mode === 'boundary') {
      plot.boundary = pts;
      plot.dem = makeFlatDemForBounds(boundsOf(pts));
      toast(`边界已闭合，面积 ${areaMu(pts).toFixed(1)} 亩；已重建平地高程，可导入/生成梯田`, 'ok', 4200);
    } else if (mode === 'sensitive') {
      plot.sensitive.push({
        id: uid('sen'), name: `${CROP_LABELS[sensKind]}区 ${plot.sensitive.length + 1}`,
        kind: sensKind, crop: CROP_LABELS[sensKind], thresholdMgM2: sensThreshold, points: pts,
      });
      toast('敏感作物区已标注', 'ok');
    } else if (mode === 'pond') {
      plot.ponds.push({ id: uid('pond'), name: `水塘 ${plot.ponds.length + 1}`, points: pts });
      toast('水塘已标注', 'ok');
    } else if (mode === 'obstacle') {
      plot.obstacles.push({ id: uid('obs'), name: `${OBSTACLE_LABELS[obsKind]} ${plot.obstacles.length + 1}`, kind: obsKind, heightM: obsHeight, points: pts });
      toast('障碍物已标注', 'ok');
    }
    syncToolButtons();
    updateDrawCfg();
    rebuild();
  }

  function refreshMap(): void {
    if (!map) return;
    const plot = currentPlot();
    if (plot) map.setPlot(plot);
    map.setOptions({
      showDem: layers.dem, showSensitive: layers.sensitive, showPonds: layers.ponds, showObstacles: layers.obstacles,
      drawMode, onHover: (p) => {
        const cl = root.querySelector('.map-coord .mono, .map-coord');
        if (cl) cl.textContent = p ? `x ${p.x.toFixed(1)} · z ${p.z.toFixed(1)} m` : 'x —, z —';
      },
      onDrawComplete: (pts, mode) => handleDrawComplete(plot!, pts, mode),
    });
  }

  function refreshAfterMutation(): void {
    refreshMap();
    // 重建清单（轻量：整页 rebuild 会重建 MapView，可接受但会丢失视图；改为只重建清单卡）
    const cards = root.querySelectorAll('.card');
    // 简单稳妥：整页重建（地图视图复位到全要素，可接受）
    rebuild();
  }

  function generateTerrace(plot: Plot): void {
    if (plot.boundary.length < 3) { toast('请先绘制地块边界', 'warn'); return; }
    plot.dem = makeTerraceDemForBounds(boundsOf(plot.boundary));
    toast('已生成 6 级梯田高程（台宽约 20m、坎高约 1.1m）', 'ok');
    rebuild();
  }

  function savePlot(plot: Plot): void {
    if (plot.boundary.length < 3) { toast('地块边界至少需要 3 个顶点', 'err'); return; }
    store.savePlot(plot).then(() => {
      store.updateSettings({ currentPlotId: plot.id });
      toast(`地块“${plot.name}”已保存到 IndexedDB`, 'ok');
    });
  }

  function deletePlot(plot: Plot): void {
    modal('删除地块', `确定删除“${plot.name}”及其全部标注吗？此操作不可撤销（已保存的作业记录不受影响）。`, [
      { label: '取消' },
      { label: '删除', kind: 'danger', onClick: (h) => {
        h.close();
        store.deletePlot(plot.id).then(() => {
          toast('地块已删除', 'ok');
          selectedId = store.plots[0]?.id ?? '';
          store.updateSettings({ currentPlotId: selectedId });
          rebuild();
        });
      } },
    ]);
  }

  function createNewPlot(): void {
    const p: Plot = {
      id: uid('plot'), name: `新地块 ${store.plots.length + 1}`, location: '',
      boundary: [], dem: makeFlatDemForBounds({ minX: -50, minZ: -50, maxX: 50, maxZ: 50 }),
      sensitive: [], ponds: [], obstacles: [], note: '', createdAt: Date.now(),
    };
    store.plots.push(p);
    void store.savePlot(p);
    selectedId = p.id;
    store.updateSettings({ currentPlotId: p.id });
    rebuild();
    // 进入边界绘制
    setTimeout(() => selectDrawMode('boundary'), 60);
  }

  function rebuild(): void {
    if (map) { map.destroy(); map = null; }
    build();
  }

  function minH(d: Plot['dem']): number {
    const h = d.heights instanceof Float32Array ? d.heights : Float32Array.from(d.heights);
    return h.reduce((m, v) => Math.min(m, v), Infinity);
  }
  function maxH(d: Plot['dem']): number {
    const h = d.heights instanceof Float32Array ? d.heights : Float32Array.from(d.heights);
    return h.reduce((m, v) => Math.max(m, v), -Infinity);
  }
  function demSourceLabel(s: string): string {
    return s === 'terrace' ? '梯田生成' : s === 'imported' ? '文件导入' : s === 'flat' ? '平地' : '生成';
  }

  build();

  return () => {
    destroyed = true;
    map?.destroy();
    map = null;
  };
}

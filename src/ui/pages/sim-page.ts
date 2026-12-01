// 页面 04：喷洒推演 —— WebGPU/CPU 引擎驱动 20 万雾滴 compute 仿真，
// Three.js 三维云团/地形/无人机，风场实时调节，完整批量推演生成分析包并可存为作业记录，
// 内置“同参数两次一致性自检”与“20 万雾滴 16ms 性能基准”。
import { store } from '../../state/store';
import { session } from '../../state/session';
import { el, btn, badge, toast, modal, select, slider, fmtTime } from '../dom';
import { icon } from '../icons';
import { Scene3D } from '../scene3d';
import { createEngine, runBatch, webgpuSupported, type SimEngine } from '../../sim/factory';
import { resolveSelection } from '../../state/config';
import { buildTrack, sampleDrone } from '../../sim/common';
import type { RouteTrack } from '../../core/physics';
import { buildGridSnapshot, summarizeRun, appliedMassG } from '../../core/analysis';
import { generateRoute, autoAngleForPlot } from '../../core/route';
import { bundleToJobRecord } from '../../core/record';
import { uid } from '../../core/geo';
import { windDirText } from '../../core/labels';
import type { SimConfig, RunBundle, JobRecord, Weather, SprayParams } from '../../core/types';
import type { PageCtx, PageCleanup } from '../app';

const PARTICLE_OPTIONS = [20000, 50000, 100000, 200000];

export function mountSimPage(root: HTMLElement, ctx: PageCtx): PageCleanup {
  let cleanupDone = false;
  let scene: Scene3D | null = null;
  let engine: SimEngine | null = null;
  let cfg: SimConfig | null = null;
  let track: RouteTrack | null = null;
  let rafId = 0;
  let playing = true;
  let stepsPerFrame = 1;
  let heatOn = store.settings.heatmapVisible;
  let busy = false;
  let heatReading = false;
  let fpsEma = 60;
  let msEma = 0;
  let fpsFrames = 0;
  let fpsLastT = performance.now();
  let hudLastUpdate = 0;

  // 选择状态
  const sel = {
    plotId: store.settings.currentPlotId,
    aircraftId: store.settings.currentAircraftId,
    nozzleId: store.settings.currentNozzleId,
    routeId: store.settings.currentRouteId ?? undefined,
  };
  // 实时可调参数对象（被引擎每 tick 读取，滑块直接变异）
  const liveWeather: Weather = { ...store.settings.weather };
  const liveSpray: SprayParams = { ...store.settings.spray };

  root.innerHTML = '';
  const layout = el('div', { class: 'sim-layout', style: 'height:100%;grid-template-rows:minmax(0,1fr)' });

  // ---------------- 左侧控制面板 ----------------
  const panel = el('div', { class: 'sim-panel', style: 'min-height:0' });

  // 任务选择卡
  const plotSel = select<string>({ value: sel.plotId, options: store.plots.map((p) => ({ value: p.id, label: p.name })) });
  const acSel = select<string>({ value: sel.aircraftId, options: store.aircraft.map((a) => ({ value: a.id, label: a.name })) });
  const nzWrap = el('div', {});
  const routeWrap = el('div', {});
  const taskCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '任务配置')),
    el('div', { class: 'card-body' },
      field('地块', plotSel),
      field('机型', acSel),
      field('喷头', nzWrap),
      field('航线', routeWrap),
    ),
  );
  panel.appendChild(taskCard);

  // 气象卡（实时）
  const windSpeedSlider = slider({ label: '风速', min: 0, max: 12, step: 0.1, value: liveWeather.windSpeed, unit: 'm/s', onChange: (v) => { liveWeather.windSpeed = v; windArrow(); updateHud(true); } });
  const windDirSlider = slider({ label: '风吹向方位角', min: 0, max: 360, step: 1, value: liveWeather.windDirDeg, unit: '°', format: (v) => `${v.toFixed(0)}° ${windDirText(v)}`, onChange: (v) => { liveWeather.windDirDeg = v; windArrow(); updateHud(true); } });
  const tempSlider = slider({ label: '气温', min: 8, max: 40, step: 1, value: liveWeather.tempC, unit: '°C', onChange: (v) => { liveWeather.tempC = v; } });
  const humSlider = slider({ label: '相对湿度', min: 20, max: 95, step: 1, value: liveWeather.humidityPct, unit: '%', onChange: (v) => { liveWeather.humidityPct = v; } });
  const weatherCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '气象环境（实时生效）'), el('div', { class: 'spacer' }), badge('滑块拖动即时改变风场', 'blue')),
    el('div', { class: 'card-body' }, windSpeedSlider.root, windDirSlider.root, tempSlider.root, humSlider.root),
  );
  panel.appendChild(weatherCard);

  // 喷洒参数卡
  const flowSlider = slider({ label: '整机流量', min: 0.5, max: 6, step: 0.1, value: liveSpray.flowLMin, unit: 'L/min', onChange: (v) => { liveSpray.flowLMin = v; } });
  const speedSlider = slider({ label: '飞行速度', min: 0.5, max: 10, step: 0.1, value: liveSpray.speedMs, unit: 'm/s', onChange: (v) => { liveSpray.speedMs = v; } });
  const countSel = select<string>({
    value: String(liveSpray.particleCount),
    options: PARTICLE_OPTIONS.map((n) => ({ value: String(n), label: n === 200000 ? '200,000（目标性能）' : n.toLocaleString() })),
    onChange: (v) => { liveSpray.particleCount = Number(v); void rebuildEngine(); },
  });
  const seedInput = el('input', { type: 'number', class: 'input', value: liveSpray.seed, style: 'font-family:var(--mono)' }) as HTMLInputElement;
  seedInput.addEventListener('change', () => { liveSpray.seed = Number(seedInput.value) >>> 0; void rebuildEngine(); });
  const seedDice = btn('换种子', () => {
    liveSpray.seed = (Math.floor(Math.random() * 1e9) >>> 0);
    seedInput.value = String(liveSpray.seed);
    void rebuildEngine();
    toast('已更换随机种子（同种子两次推演结果一致）', 'info');
  }, 'ghost', icon('reset', 14));
  const sprayCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '喷洒与粒子')),
    el('div', { class: 'card-body' },
      flowSlider.root, speedSlider.root,
      field('雾滴粒子数（compute 池）', countSel),
      el('div', { class: 'field' }, el('label', {}, '随机种子'), el('div', { class: 'flex gap-8' }, seedInput, seedDice)),
      el('label', { class: 'check-row' },
        (() => { const cb = el('input', { type: 'checkbox', checked: heatOn, on: { change: () => { heatOn = (cb as HTMLInputElement).checked; if (!heatOn) scene?.setHeatmapRaw(null); } } }) as HTMLInputElement; return cb; })(),
        '三维地面沉积热图叠加（约每 2.5s 刷新）',
      ),
    ),
  );
  panel.appendChild(sprayCard);

  // 推演操作卡
  const resultBox = el('div', { id: 'sim-result-box' });
  const logPanel = el('div', { class: 'log-panel', id: 'sim-log' }, '就绪。点击播放开始实时推演；或运行“完整推演”生成沉积分析与作业记录。\n');
  const actionCard = el('div', { class: 'card' },
    el('div', { class: 'card-head' }, el('h3', {}, '推演与验证')),
    el('div', { class: 'card-body' },
      el('div', { class: 'btn-row' },
        btn('完整推演并分析', () => void runFullBatch(), 'primary', icon('analysis')),
        btn('一致性自检', () => void runSelfTest(), 'success', icon('check')),
        btn('16ms 性能基准', () => void runBench(), 'warn', icon('gauge')),
      ),
      resultBox,
      el('div', { class: 'mt-12' }, logPanel),
    ),
  );
  panel.appendChild(actionCard);

  // ---------------- 右侧三维视口 ----------------
  const viewport = el('div', { class: 'sim-viewport', style: 'flex:1 1 auto;min-height:0' });
  const mountDiv = el('div', { id: 'three-mount' });
  viewport.appendChild(mountDiv);

  const hudKind = hudChip('引擎', '—', 'hud-kind');
  const hudN = hudChip('雾滴', '200,000');
  const hudFps = hudChip('FPS', '60');
  const hudMs = hudChip('步耗时', '—', 'hud-ms');
  const hudTicks = hudChip('tick', '0');
  const hudTime = hudChip('推演时间', '0.0s');
  const hudWind = hudChip('风场', `${liveWeather.windSpeed}m/s ${windDirText(liveWeather.windDirDeg)}`);
  const hud = el('div', { class: 'sim-hud' }, hudKind, hudN, hudFps, hudMs, hudTicks, hudTime, hudWind);
  viewport.appendChild(hud);
  const legend = el('div', { class: 'viewport-legend' },
    el('div', { class: 'lg-row' }, el('span', { class: 'lg-swatch', style: 'background:#bfe6ff;box-shadow:0 0 6px #7dd3fc' }), '雾滴云团'),
    el('div', { class: 'lg-row' }, el('span', { class: 'lg-swatch', style: 'background:#34d399' }), '作业航线'),
    el('div', { class: 'lg-row' }, el('span', { class: 'lg-swatch', style: 'background:#8b5cf6' }), '敏感作物区'),
  );
  viewport.appendChild(legend);

  // 底部控制条
  const playBtn = el('button', { class: 'sim-ctrl-btn play', title: '播放/暂停', html: icon('pause', 20), onClick: () => { playing = !playing; playBtn.innerHTML = playing ? icon('pause', 20) : icon('play', 20); log(playing ? '▶ 继续推演' : '⏸ 已暂停'); } }) as HTMLButtonElement;
  const stepBtn = el('button', { class: 'sim-ctrl-btn', title: '单步', html: icon('step', 18), onClick: () => { if (engine && !busy) { playing = false; playBtn.innerHTML = icon('play', 20); stepOnce(); } } }) as HTMLButtonElement;
  const resetBtn = el('button', { class: 'sim-ctrl-btn', title: '重置', html: icon('reset', 18), onClick: () => { resetSim(); } }) as HTMLButtonElement;
  const speedSelect = el('select', { class: 'sim-speed-select', title: '每帧推进 tick 数', on: { change: (e) => { stepsPerFrame = Number((e.target as HTMLSelectElement).value); } } }) as HTMLSelectElement;
  for (const k of [1, 2, 4, 8]) {
    speedSelect.appendChild(el('option', { value: String(k), selected: k === 1 }, `${k}× 步/帧`) as HTMLOptionElement);
  }
  const timeLabel = el('span', { class: 'sim-time', id: 'sim-time-label' }, '0.0s');
  const bar = el('div', { class: 'sim-controls-bar' }, playBtn, stepBtn, resetBtn, timeLabel, speedSelect);
  viewport.appendChild(bar);

  // 进度遮罩
  const progressFill = el('div', { class: 'progress-fill' });
  const progressPct = el('div', { class: 'progress-pct' }, '0%');
  const progressSub = el('div', { class: 'p-sub' }, '正在运行完整任务…');
  const progressCard = el('div', { class: 'progress-card' },
    el('h3', {}, '完整推演进行中'), progressSub,
    el('div', { class: 'progress-track' }, progressFill), progressPct,
  );
  const progressOverlay = el('div', { class: 'progress-overlay' }, progressCard);
  viewport.appendChild(progressOverlay);

  const rightCol = el('div', { style: 'min-width:0;min-height:0;display:flex;flex-direction:column;gap:0' }, viewport);
  layout.appendChild(panel);
  layout.appendChild(rightCol);
  root.appendChild(layout);

  // ---------------- 初始化 3D 与引擎 ----------------
  scene = new Scene3D(mountDiv);

  function field(label: string, control: HTMLElement): HTMLElement {
    return el('div', { class: 'field' }, el('label', {}, label), control);
  }
  function hudChip(k: string, v: string, cls = ''): HTMLElement {
    return el('div', { class: `hud-chip ${cls}` }, el('span', { class: 'k' }, k), el('span', { class: 'v' }, v));
  }
  function log(msg: string, cls = ''): void {
    const line = el('div', { class: cls }, `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`);
    logPanel.appendChild(line);
    logPanel.scrollTop = logPanel.scrollHeight;
  }

  function renderSelectors(): void {
    nzWrap.innerHTML = '';
    const ac = store.getAircraft(sel.aircraftId);
    if (ac) nzWrap.appendChild(select<string>({
      value: sel.nozzleId || ac.nozzles[0]?.id || '',
      options: ac.nozzles.map((n) => ({ value: n.id, label: n.name, sub: `D50 ${n.d50Um}µm` })),
      onChange: (v) => { sel.nozzleId = v; void rebuildEngine(); },
    }));
    routeWrap.innerHTML = '';
    const routes = store.routes.filter((r) => r.plotId === sel.plotId && r.aircraftId === sel.aircraftId && r.nozzleId === sel.nozzleId);
    const opts = routes.map((r) => ({ value: r.id, label: `航线 ${r.segments.length} 段 · ${r.stats.totalLengthM}m` }));
    opts.unshift({ value: '__auto__', label: '自动生成临时航线（不保存）' });
    const current = routes.some((r) => r.id === sel.routeId) ? sel.routeId! : '__auto__';
    routeWrap.appendChild(select<string>({
      value: current, options: opts,
      onChange: (v) => { sel.routeId = v === '__auto__' ? undefined : v; void rebuildEngine(); },
    }));
  }

  plotSel.addEventListener('change', () => { sel.plotId = plotSel.value; sel.routeId = undefined; renderSelectors(); void rebuildEngine(); });
  acSel.addEventListener('change', () => {
    sel.aircraftId = acSel.value;
    const ac = store.getAircraft(sel.aircraftId)!;
    sel.nozzleId = ac.nozzles[0]?.id ?? '';
    liveSpray.swathM = ac.swathM; liveSpray.heightM = ac.heightM; liveSpray.speedMs = ac.speedMs;
    speedSlider.set(ac.speedMs);
    renderSelectors();
    void rebuildEngine();
  });

  function windArrow(): void {
    scene?.setWindArrow(liveWeather.windDirDeg, liveWeather.windSpeed);
    const chip = hudWind.querySelector('.v') as HTMLElement | null;
    if (chip) chip.textContent = `${liveWeather.windSpeed.toFixed(1)}m/s ${windDirText(liveWeather.windDirDeg)}`;
  }

  function buildConfig(): SimConfig {
    const r = resolveSelection(store, {
      plotId: sel.plotId, aircraftId: sel.aircraftId, nozzleId: sel.nozzleId,
      routeId: sel.routeId ?? null,
    });
    let route = r.route;
    if (!route) {
      // 临时自动航线
      route = generateRoute(r.plot, {
        angleRad: autoAngleForPlot(r.plot), swathM: r.aircraft.swathM, overlapPct: 10,
        clearanceM: 3, speedMs: liveSpray.speedMs, heightM: liveSpray.heightM,
        nozzleId: r.nozzle.id, aircraftId: r.aircraft.id,
      });
    }
    // 用页面内实时参数对象，保证滑块即时生效
    r.weather.windSpeed = liveWeather.windSpeed;
    r.weather.windDirDeg = liveWeather.windDirDeg;
    r.weather.tempC = liveWeather.tempC;
    r.weather.humidityPct = liveWeather.humidityPct;
    Object.assign(r.spray, liveSpray);
    return { plot: r.plot, route, aircraft: r.aircraft, nozzle: r.nozzle, weather: r.weather, spray: r.spray, gridMaxCells: 200 };
  }

  async function rebuildEngine(): Promise<void> {
    if (cleanupDone) return;
    busy = true;
    try {
      engine?.dispose();
      engine = null;
      cfg = buildConfig();
      // 无 WebGPU 时 CPU 回退：把粒子池降到可交互规模（20 万目标仅在 WebGPU 路径保证）
      if (!webgpuSupported() && cfg.spray.particleCount > 20000) {
        cfg.spray.particleCount = 20000;
        countSel.value = '20000';
        liveSpray.particleCount = 20000;
      }
      track = buildTrack(cfg);
      scene?.setPlot(cfg.plot);
      scene?.setRoute(cfg.route);
      scene?.buildDrone(cfg.aircraft);
      windArrow();
      log(`初始化引擎：粒子 ${cfg.spray.particleCount.toLocaleString()}，种子 ${cfg.spray.seed}，航线 ${cfg.route.segments.length} 段`);
      engine = await createEngine(cfg);
      if (cleanupDone) { engine.dispose(); return; }
      store.setEngineKind(engine.kind);
      scene?.bindParticles(engine.renderPositions, engine.N);
      const kindChip = hudKind.querySelector('.v') as HTMLElement;
      kindChip.textContent = engine.kind === 'webgpu' ? 'WebGPU Compute' : 'CPU 兼容';
      hudKind.classList.toggle('bad', engine.kind === 'cpu' && engine.N > 50000);
      (hudN.querySelector('.v') as HTMLElement).textContent = engine.N.toLocaleString();
      if (engine.kind === 'cpu' && engine.N > 50000) {
        log('⚠ 当前为 CPU 兼容引擎，20 万雾滴难以达到 16ms/帧；目标性能请在支持 WebGPU 的 Chrome/Edge 中运行。', 'log-err');
        toast('未检测到 WebGPU，已使用 CPU 兼容引擎（建议 Chrome/Edge 开启硬件加速）', 'warn', 5000);
      } else {
        log(`引擎就绪：${engine.kind === 'webgpu' ? 'WebGPU compute shader' : 'CPU 参考内核'}，目标预算 ≤16ms/帧`);
      }
      resetSim();
      playing = true;
      playBtn.innerHTML = icon('pause', 20);
    } catch (e) {
      console.error(e);
      log(`引擎初始化失败：${(e as Error).message}`, 'log-err');
      toast(`引擎初始化失败：${(e as Error).message}`, 'err', 6000);
    } finally {
      busy = false;
    }
  }

  function stepOnce(): void {
    if (!engine || !cfg || !track) return;
    engine.step();
    engine.pollReadback();
    scene?.updateParticles();
    const d = sampleDrone(cfg, track, engine.time - cfg.spray.dt);
    scene?.updateDrone(d.x, d.y, d.z, d.vx, d.vz, cfg.spray.dt, true);
    updateHud();
  }

  function resetSim(): void {
    engine?.reset();
    if (engine) {
      for (let i = 0; i < engine.N; i++) engine.renderPositions[i * 3 + 1] = -1000;
      scene?.updateParticles();
    }
    msEma = 0;
    updateHud(true);
  }

  function updateHud(force = false): void {
    const now = performance.now();
    if (!force && now - hudLastUpdate < 120) return;
    hudLastUpdate = now;
    if (engine) {
      (hudTicks.querySelector('.v') as HTMLElement).textContent = String(engine.ticks);
      (hudTime.querySelector('.v') as HTMLElement).textContent = `${engine.time.toFixed(1)}s`;
      timeLabel.textContent = `${engine.time.toFixed(1)}s`;
      const msChip = hudMs.querySelector('.v') as HTMLElement;
      msChip.textContent = msEma > 0 ? `${msEma.toFixed(2)}ms` : '—';
      hudMs.classList.toggle('bad', msEma > 16);
      (hudFps.querySelector('.v') as HTMLElement).textContent = String(Math.round(fpsEma));
    }
  }

  // ---------------- 主循环 ----------------
  function frame(now: number): void {
    if (cleanupDone) return;
    rafId = requestAnimationFrame(frame);
    const dtFrame = Math.min(100, now - fpsLastT);
    fpsLastT = now;
    fpsFrames++;
    if (dtFrame > 0) fpsEma = fpsEma * 0.95 + (1000 / dtFrame) * 0.05;
    if (fpsFrames % 30 === 0) updateHud();

    if (playing && engine && !busy && cfg && track) {
      const t0 = performance.now();
      for (let k = 0; k < stepsPerFrame; k++) engine.step();
      const stepMs = (performance.now() - t0) / stepsPerFrame;
      msEma = msEma > 0 ? msEma * 0.85 + stepMs * 0.15 : stepMs;
      engine.pollReadback();
      scene?.updateParticles();
      const d = sampleDrone(cfg, track, engine.time - cfg.spray.dt);
      scene?.updateDrone(d.x, d.y, d.z, d.vx, d.vz, cfg.spray.dt * stepsPerFrame, true);
      // 周期热图读回
      if (heatOn && !heatReading && engine.ticks - (frame as any)._lastHeatTick > 50) {
        (frame as any)._lastHeatTick = engine.ticks;
        heatReading = true;
        Promise.resolve(engine.readGrid()).then((raw) => {
          heatReading = false;
          if (!cleanupDone && heatOn) scene?.setHeatmapRaw(raw);
        }).catch(() => { heatReading = false; });
      }
      updateHud();
    }
  }
  rafId = requestAnimationFrame(frame);

  // ---------------- 完整批量推演 ----------------
  async function runFullBatch(): Promise<void> {
    if (!engine || !cfg) { toast('引擎尚未就绪', 'warn'); return; }
    if (busy) return;
    busy = true;
    playing = false;
    playBtn.innerHTML = icon('play', 20);
    progressOverlay.classList.add('show');
    progressFill.style.width = '0%';
    progressPct.textContent = '0%';
    progressSub.textContent = `完整任务推演中（${cfg.spray.particleCount.toLocaleString()} 雾滴，固定步长 ${cfg.spray.dt}s，种子 ${cfg.spray.seed}）…`;
    resultBox.innerHTML = '';
    try {
      engine.reset();
      const { raw, ticks } = await runBatch(engine, cfg, (p) => {
        const pct = Math.min(99, Math.round((p.done / p.total) * 100));
        progressFill.style.width = `${pct}%`;
        progressPct.textContent = `${pct}% (${p.done}/${p.total} ticks)`;
      }, 48);
      progressFill.style.width = '100%';
      progressPct.textContent = '100%';
      const appliedG = appliedMassG(cfg, cfg.route);
      const grid = buildGridSnapshot(raw, appliedG);
      const summary = summarizeRun({
        raw, grid, cfg, route: cfg.route, engineKind: engine.kind,
        ticks, simTimeS: engine.time, landed: engine.landed, evaporated: engine.evaporated,
        outOfDomain: engine.outOfDomain, finished: true,
      });
      const bundle: RunBundle = { id: uid('run'), createdAt: Date.now(), config: cfg, summary, grid };
      session.lastBundle = bundle;
      session.pendingBundle = bundle;
      store.setLastBundle(bundle);
      log(`完整推演完成：${ticks} ticks，覆盖 ${summary.coveragePct}%，CV ${summary.cvPct}%，报警=${summary.alarm}，建议缓冲 ${summary.recommendedBufferM}m`, summary.alarm ? 'log-err' : 'log-ok');
      renderResultActions(bundle);
      toast(summary.alarm ? `推演完成：${summary.sensitive.filter((z) => z.exceeded).length} 个敏感区超限，建议缓冲 ${summary.recommendedBufferM}m` : '推演完成：敏感区均未超限', summary.alarm ? 'warn' : 'ok', 5200);
    } catch (e) {
      console.error(e);
      log(`批量推演失败：${(e as Error).message}`, 'log-err');
      toast('完整推演失败：' + (e as Error).message, 'err');
    } finally {
      busy = false;
      setTimeout(() => progressOverlay.classList.remove('show'), 350);
    }
  }

  function renderResultActions(bundle: RunBundle): void {
    resultBox.innerHTML = '';
    const s = bundle.summary;
    const alarm = s.alarm;
    const head = el('div', { class: `alarm-banner ${alarm ? 'danger' : 'safe'}`, style: 'margin:12px 0' },
      el('div', { class: 'alarm-ico', html: icon(alarm ? 'warn' : 'check', 22) }),
      el('div', { style: 'flex:1;min-width:0' },
        el('h3', {}, alarm ? `⚠ 敏感区飘移超限 · 建议安全缓冲 ${s.recommendedBufferM} m` : '✓ 敏感区沉积均低于阈值'),
        el('p', {}, `覆盖率 ${s.coveragePct}% · 均匀度 CV ${s.cvPct}% · 落地 ${s.landed.toLocaleString()} 滴 · ${s.engineKind === 'webgpu' ? 'WebGPU' : 'CPU'} 引擎`),
      ),
    );
    const actions = el('div', { class: 'btn-row' },
      btn('查看沉积分析', () => { ctx.navigate('analysis'); }, 'primary', icon('analysis')),
      btn('存为作业记录', () => saveRecord(bundle), 'success', icon('db')),
    );
    resultBox.appendChild(head);
    resultBox.appendChild(actions);
  }

  function saveRecord(bundle: RunBundle): void {
    const rec: JobRecord = bundleToJobRecord(bundle);
    store.saveRecord(rec).then(() => {
      toast('作业记录已存入 IndexedDB，可在“作业记录”页对比', 'ok', 4200);
      log(`作业记录已保存：${rec.name}`, 'log-ok');
    });
  }

  // ---------------- 一致性自检（使用当前引擎两遍重置） ----------------
  async function runSelfTest(): Promise<void> {
    if (!engine || !cfg) { toast('引擎尚未就绪', 'warn'); return; }
    if (busy) return;
    busy = true;
    const ticks = 120;
    const m = modal('一致性自检 · 同参数两次推演', el('div', { class: 'determinism-box' },
      el('div', { id: 'det-status' }, '正在运行第 1 遍…'),
      el('div', { class: 'hash mt-8', id: 'det-a' }, 'A: —'),
      el('div', { class: 'hash mt-8', id: 'det-b' }, 'B: —'),
      el('div', { class: 'small muted mt-12' }, `引擎 ${engine.kind} · ${cfg.spray.particleCount.toLocaleString()} 雾滴 · ${ticks} ticks · 固定种子 ${cfg.spray.seed}。格网计数/质量为整数原子累加，粒子随机数由 (种子, 槽位, 代数) 确定性哈希派生。`),
    ), [
      { label: '关闭', kind: 'primary' },
    ]);
    const status = m.body.querySelector('#det-status') as HTMLElement;
    const aEl = m.body.querySelector('#det-a') as HTMLElement;
    const bEl = m.body.querySelector('#det-b') as HTMLElement;
    try {
      engine.reset();
      for (let i = 0; i < ticks; i++) engine.step();
      await engine.flush();
      const a = await engine.checksum();
      aEl.textContent = `A: ${a}`;
      status.textContent = '正在运行第 2 遍…';
      engine.reset();
      for (let i = 0; i < ticks; i++) engine.step();
      await engine.flush();
      const b = await engine.checksum();
      bEl.textContent = `B: ${b}`;
      const ok = a === b;
      status.innerHTML = ok
        ? '<span style="color:#15935a;font-weight:700">✅ 两次结果逐格一致（校验和相同）</span>'
        : '<span style="color:#dc2626;font-weight:700">❌ 两次结果不一致</span>';
      log(`一致性自检：${ok ? '通过' : '失败'}（${engine.kind}, ${ticks} ticks）`, ok ? 'log-ok' : 'log-err');
      toast(ok ? '一致性自检通过：同参数两次结果完全一致' : '一致性自检失败', ok ? 'ok' : 'err', 5000);
      engine.reset();
    } catch (e) {
      status.textContent = '自检出错：' + (e as Error).message;
      log(`自检失败：${(e as Error).message}`, 'log-err');
    } finally {
      busy = false;
    }
  }

  // ---------------- 性能基准 ----------------
  async function runBench(): Promise<void> {
    if (!engine) { toast('引擎尚未就绪', 'warn'); return; }
    if (busy) return;
    busy = true;
    const m = modal('性能基准 · 20 万雾滴单帧预算', el('div', { class: 'determinism-box' },
      el('div', { id: 'bench-status' }, '预热 + 60 个计时 tick…'),
      el('div', { id: 'bench-result', class: 'mt-12' }),
      el('div', { class: 'small muted mt-12' }, engine.kind === 'webgpu'
        ? 'WebGPU 路径每 tick 后等待 GPU 完成（含真实 compute 执行时间）；目标平均 ≤ 16ms。'
        : 'CPU 参考内核单 tick 耗时（无 GPU）；目标场景请使用 WebGPU 引擎。'),
    ), [{ label: '关闭', kind: 'primary' }]);
    const status = m.body.querySelector('#bench-status') as HTMLElement;
    const res = m.body.querySelector('#bench-result') as HTMLElement;
    try {
      const t = await engine.benchmark(60);
      const pass = t.avgMs <= 16;
      res.innerHTML = `
        <div class="grid grid-3" style="gap:10px">
          ${benchStat('平均', t.avgMs, 'ms', pass)}
          ${benchStat('P95', t.p95Ms, 'ms', t.p95Ms <= 16)}
          ${benchStat('最大', t.maxMs, 'ms', t.maxMs <= 16)}
        </div>
        <div class="mt-12">${pass ? badge('✅ 达到 ≤16ms/帧 目标', 'green') : badge('⚠ 超过 16ms 预算', 'red')}
        <span class="small muted" style="margin-left:8px">引擎 ${engine.kind} · ${engine.N.toLocaleString()} 雾滴</span></div>`;
      status.textContent = '基准完成';
      log(`性能基准 ${engine.kind} N=${engine.N}: avg ${t.avgMs.toFixed(2)}ms p95 ${t.p95Ms.toFixed(2)}ms max ${t.maxMs.toFixed(2)}ms ${pass ? '≤16ms ✓' : '>16ms'}`, pass ? 'log-ok' : 'log-err');
      toast(pass ? `性能达标：平均 ${t.avgMs.toFixed(2)}ms/帧` : `平均 ${t.avgMs.toFixed(1)}ms/帧，超过 16ms`, pass ? 'ok' : 'warn', 5000);
      engine.reset();
    } catch (e) {
      status.textContent = '基准出错：' + (e as Error).message;
    } finally {
      busy = false;
    }
  }
  function benchStat(label: string, v: number, unit: string, ok: boolean): HTMLElement {
    return el('div', { class: 'stat-card stat-' + (ok ? 'good' : 'bad'), style: 'padding:10px 12px' },
      el('div', { class: 'stat-top', style: 'font-size:11px' }, label),
      el('div', { class: 'stat-value', style: 'font-size:20px' }, `${v.toFixed(2)}`),
      el('div', { class: 'stat-sub' }, unit),
    );
  }

  renderSelectors();
  void rebuildEngine();

  return () => {
    cleanupDone = true;
    cancelAnimationFrame(rafId);
    try { engine?.dispose(); } catch { /* ignore */ }
    engine = null;
    scene?.dispose();
    scene = null;
  };
}

// 核心自检：
//  1) 同一参数两次推演格网校验和必须完全一致（确定性）
//  2) 20 万雾滴单步耗时基线（CPU 参考；WebGPU 在浏览器内另测）
//  3) 物理方向 sanity：顺风（向东）时桑园方向沉积应高于逆风
// 运行：npm run selftest
import { buildSeedPlots, buildSeedAircraft } from '../src/data/seed';
import { generateRoute, autoAngleForPlot } from '../src/core/route';
import { CpuSimEngine } from '../src/sim/cpu-engine';
import { createEngine, determinismCheck } from '../src/sim/factory';
import { buildGridSnapshot, summarizeRun, appliedMassG, driftProfile, evaluateSensitive } from '../src/core/analysis';
import type { SimConfig } from '../src/core/types';

function makeCfg(overrides: Partial<SimConfig['spray']> = {}, weatherOverride?: SimConfig['weather'], plotIdx = 0, acIdx = 0): SimConfig {
  const plots = buildSeedPlots();
  const acs = buildSeedAircraft();
  const plot = plots[plotIdx];
  const ac = acs[acIdx];
  const nozzle = ac.nozzles[0];
  const spray = {
    flowLMin: 2.6, speedMs: ac.speedMs, heightM: ac.heightM, swathM: ac.swathM,
    particleCount: 200000, dt: 0.05, seed: 20261202, ejectDownMs: 3.2, ...overrides,
  };
  const route = generateRoute(plot, {
    angleRad: autoAngleForPlot(plot), swathM: spray.swathM, overlapPct: 10,
    clearanceM: 3, speedMs: spray.speedMs, heightM: spray.heightM,
    nozzleId: nozzle.id, aircraftId: ac.id,
  });
  return {
    plot, route, aircraft: ac, nozzle,
    weather: weatherOverride ?? { windSpeed: 3.2, windDirDeg: 100, tempC: 26, humidityPct: 55 },
    spray, gridMaxCells: 200,
  };
}

function assert(cond: boolean, msg: string) {
  if (!cond) {
    console.error('❌ ASSERT FAIL:', msg);
    process.exitCode = 1;
  } else {
    console.log('✅', msg);
  }
}

async function main() {
  console.log('=== DriftLab 核心自检 ===\n');

  // 1) 确定性：CPU 引擎两遍
  const cfgSmall = makeCfg({ particleCount: 20000, dt: 0.05 });
  const detCpu = await determinismCheck(cfgSmall, 240, true);
  console.log(`确定性(CPU ${cfgSmall.spray.particleCount}×240 ticks): A=${detCpu.checksumA.slice(0, 12)} B=${detCpu.checksumB.slice(0, 12)}`);
  assert(detCpu.consistent, '同一参数 CPU 两次推演格网校验和完全一致');

  // 2) 20 万雾滴性能基线（CPU）
  const cfg200k = makeCfg({ particleCount: 200000, dt: 0.05 });
  const eng = new CpuSimEngine(cfg200k);
  const tim = eng.benchmark(60);
  console.log(`\n200k 雾滴 CPU 单步: avg=${tim.avgMs.toFixed(2)}ms p95=${tim.p95Ms.toFixed(2)}ms max=${tim.maxMs.toFixed(2)}ms`);
  console.log('   （目标 WebGPU 单帧 ≤16ms；CPU 基线仅供参考，浏览器内 WebGPU 基准见页面性能面板）');
  eng.dispose();

  // 3) 物理方向 sanity：同参数仅风向相反，比较东向桑园沉积
  async function runShort(weather: SimConfig['weather'], seed = 777) {
    const cfg = makeCfg({ particleCount: 40000, dt: 0.1, seed }, weather);
    const e = new CpuSimEngine(cfg);
    // 跑足够长时间让首批雾滴沉降并形成漂移（600 ticks × 0.1s = 60s 模拟）
    for (let i = 0; i < 900; i++) e.step();
    const raw = e.readGrid();
    const applied = appliedMassG(cfg, cfg.route);
    const grid = buildGridSnapshot(raw, applied);
    const profile = driftProfile(grid, cfg.plot, weather.windDirDeg);
    const ev = evaluateSensitive(grid, cfg.plot, profile, weather.windDirDeg);
    e.dispose();
    return { grid, ev, profile };
  }
  const eastWind = await runShort({ windSpeed: 6, windDirDeg: 90, tempC: 26, humidityPct: 50 }); // 吹向东 → 桑园
  const westWind = await runShort({ windSpeed: 6, windDirDeg: 270, tempC: 26, humidityPct: 50 }); // 吹向西
  const mulEast = eastWind.ev.zones.find((z) => z.zoneId === 'sen_mulberry_east')!;
  const mulWest = westWind.ev.zones.find((z) => z.zoneId === 'sen_mulberry_east')!;
  console.log(`\n方向 sanity：东风(吹向桑园) 桑园沉积 ${mulEast.densityMgM2.toFixed(2)} mg/m²；西风 ${mulWest.densityMgM2.toFixed(2)} mg/m²`);
  assert(mulEast.densityMgM2 > mulWest.densityMgM2 * 1.5, '顺风方向敏感区沉积显著高于逆风（风场方向正确）');

  // 4) 粒径影响：细雾比粗雾飘得更远（漂移曲线远端质量）
  const cfgFine = makeCfg({ particleCount: 40000, dt: 0.1, seed: 888 }, { windSpeed: 5, windDirDeg: 100, tempC: 28, humidityPct: 45 });
  cfgFine.nozzle = cfgFine.aircraft.nozzles.find((n) => n.id === 'nz_t40_c95')!;
  const cfgCoarse = makeCfg({ particleCount: 40000, dt: 0.1, seed: 888 }, { windSpeed: 5, windDirDeg: 100, tempC: 28, humidityPct: 45 });
  // 同样 seed 但粒径分布不同 → 分别跑
  const eFine = new CpuSimEngine(cfgFine);
  for (let i = 0; i < 900; i++) eFine.step();
  const gFine = buildGridSnapshot(eFine.readGrid(), appliedMassG(cfgFine, cfgFine.route));
  const pFine = driftProfile(gFine, cfgFine.plot, 100);
  eFine.dispose();
  const eCoarse = new CpuSimEngine(cfgCoarse);
  for (let i = 0; i < 900; i++) eCoarse.step();
  const gCoarse = buildGridSnapshot(eCoarse.readGrid(), appliedMassG(cfgCoarse, cfgCoarse.route));
  const pCoarse = driftProfile(gCoarse, cfgCoarse.plot, 100);
  eCoarse.dispose();
  const farFine = pFine.reduce((m, b) => b.dM > 40 ? m + b.densityMgM2 : m, 0);
  const farCoarse = pCoarse.reduce((m, b) => b.dM > 40 ? m + b.densityMgM2 : m, 0);
  console.log(`粒径 sanity：>40m 远端漂移密度和 细雾 ${farFine.toFixed(2)} vs 粗雾 ${farCoarse.toFixed(2)} mg/m²`);
  assert(farFine > farCoarse, '细雾喷头远端漂移多于粗雾（粒径力学正确）');

  // 5) 汇总一次完整短任务的分析结构
  const cfgFull = makeCfg({ particleCount: 30000, dt: 0.1 });
  const e = new CpuSimEngine(cfgFull);
  const t0 = Date.now();
  for (let i = 0; i < 400; i++) e.step();
  const raw = e.readGrid();
  const grid = buildGridSnapshot(raw, appliedMassG(cfgFull, cfgFull.route));
  const summary = summarizeRun({ raw, grid, cfg: cfgFull, route: cfgFull.route, engineKind: 'cpu', ticks: e.ticks, simTimeS: e.time, landed: e.landed, finished: false });
  console.log(`\n短任务分析样例（400 ticks, ${Date.now() - t0}ms）: 覆盖 ${summary.coveragePct}% CV ${summary.cvPct}% 报警=${summary.alarm} 建议缓冲=${summary.recommendedBufferM}m`);
  assert(summary.coveragePct > 0 || summary.landed > 0, '推演产生落地沉积与覆盖率指标');

  console.log('\n=== 自检完成 ===');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

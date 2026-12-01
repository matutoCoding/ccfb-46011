// 生成内置示例作业记录（用 CPU 确定性引擎跑完整任务），输出 src/data/seed-records.json。
// 运行：npm run gen-seed
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeedPlots, buildSeedAircraft } from '../src/data/seed';
import { generateRoute, autoAngleForPlot } from '../src/core/route';
import { CpuSimEngine } from '../src/sim/cpu-engine';
import { runBatch } from '../src/sim/factory';
import { buildGridSnapshot, summarizeRun, appliedMassG } from '../src/core/analysis';
import type { JobRecord, SimConfig, Weather, SprayParams } from '../src/core/types';

const __dir = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(__dir, '../src/data/seed-records.json');

const plots = buildSeedPlots();
const aircraft = buildSeedAircraft();
const byId = (id: string) => aircraft.find((a) => a.id === id)!;
const plotFlat = plots[0];
const plotTerrace = plots[1];

interface Scenario {
  key: string;
  name: string;
  createdAt: number;
  plotId: string;
  aircraftId: string;
  nozzleId: string;
  weather: Weather;
  spray: Omit<SprayParams, 'particleCount' | 'dt' | 'seed'> & { particleCount: number; dt: number; seed: number };
  overlap: number;
  clearance: number;
  note: string;
}

const scenarios: Scenario[] = [
  {
    key: 'seed_flat_calm',
    name: '11-18 早班 · 微风向东（常规）',
    createdAt: new Date('2026-11-18T08:20:00+08:00').getTime(),
    plotId: plotFlat.id,
    aircraftId: 'ac_t40',
    nozzleId: 'nz_t40_p180',
    weather: { windSpeed: 2.4, windDirDeg: 95, tempC: 22, humidityPct: 68 },
    spray: { flowLMin: 2.4, speedMs: 4.5, heightM: 2.6, swathM: 7.0, particleCount: 10000, dt: 0.25, seed: 110118, ejectDownMs: 3.2 },
    overlap: 10,
    clearance: 3,
    note: '早班微风、湿度高，常规压力喷头；桑园边缘有少量飘移。',
  },
  {
    key: 'seed_flat_windy',
    name: '11-25 午后 · 大风偏东南（漂移预警）',
    createdAt: new Date('2026-11-25T15:10:00+08:00').getTime(),
    plotId: plotFlat.id,
    aircraftId: 'ac_t40',
    nozzleId: 'nz_t40_c95',
    weather: { windSpeed: 6.2, windDirDeg: 104, tempC: 31, humidityPct: 40 },
    spray: { flowLMin: 2.6, speedMs: 4.5, heightM: 2.6, swathM: 7.0, particleCount: 10000, dt: 0.25, seed: 112515, ejectDownMs: 2.6 },
    overlap: 10,
    clearance: 3,
    note: '午后高温低湿、风速大，换用离心细雾喷头，细雾滴长距离飘移，东邻桑园超阈值报警并要求加宽缓冲带。',
  },
  {
    key: 'seed_terrace_downslope',
    name: '11-21 上午 · 西坡梯田顺坡作业',
    createdAt: new Date('2026-11-21T09:05:00+08:00').getTime(),
    plotId: plotTerrace.id,
    aircraftId: 'ac_p60',
    nozzleId: 'nz_p60_p210',
    weather: { windSpeed: 4.6, windDirDeg: 175, tempC: 24, humidityPct: 60 },
    spray: { flowLMin: 3.2, speedMs: 5.0, heightM: 3.0, swathM: 9.0, particleCount: 10000, dt: 0.25, seed: 211121, ejectDownMs: 3.6 },
    overlap: 12,
    clearance: 4,
    note: '六旋翼沿梯田等高线作业，风向偏南顺坡，关注坡脚桑林沉积与缓冲距离。',
  },
];

async function runScenario(sc: Scenario): Promise<JobRecord> {
  const plot = plots.find((p) => p.id === sc.plotId)!;
  const ac = byId(sc.aircraftId);
  const nozzle = ac.nozzles.find((n) => n.id === sc.nozzleId)!;
  const angle = autoAngleForPlot(plot);
  const route = generateRoute(plot, {
    angleRad: angle,
    swathM: sc.spray.swathM,
    overlapPct: sc.overlap,
    clearanceM: sc.clearance,
    speedMs: sc.spray.speedMs,
    heightM: sc.spray.heightM,
    nozzleId: nozzle.id,
    aircraftId: ac.id,
  });
  const cfg: SimConfig = {
    plot, route, aircraft: ac, nozzle,
    weather: sc.weather,
    spray: { ...sc.spray },
    gridMaxCells: 200,
  };
  const engine = new CpuSimEngine(cfg);
  const t0 = Date.now();
  const { raw, ticks } = await runBatch(engine, cfg, (p) => {
    if (p.done % 2000 < 64) process.stdout.write(`\r  ${sc.key} ticks ${p.done}/${p.total}`);
  }, 128);
  const ms = Date.now() - t0;
  const appliedG = appliedMassG(cfg, route);
  const grid = buildGridSnapshot(raw, appliedG);
  // 压缩小数
  grid.density = grid.density.map((d) => Math.round(d * 1e5) / 1e5);
  const summary = summarizeRun({
    raw, grid, cfg, route, engineKind: 'cpu',
    ticks, simTimeS: engine.time, landed: engine.landed,
    evaporated: engine.evaporated, outOfDomain: engine.outOfDomain, finished: true,
  });
  console.log(`\n[${sc.key}] 完成 ${ticks} ticks / ${ms}ms | 覆盖 ${summary.coveragePct}% CV ${summary.cvPct}% | 报警 ${summary.alarm} | 建议缓冲 ${summary.recommendedBufferM}m`);
  for (const z of summary.sensitive) {
    console.log(`   - ${z.name}: ${z.densityMgM2.toFixed(2)} mg/m² (阈值 ${z.thresholdMgM2}) ratio ${z.ratio.toFixed(2)} | 间距 ${z.currentGapM}m 需安全距 ${z.requiredGapM}m 缓冲 ${z.bufferM}m ${z.exceeded ? '⚠超限' : 'OK'}`);
  }
  engine.dispose();
  return {
    id: `seed_record_${sc.key}`,
    name: sc.name,
    createdAt: sc.createdAt,
    plotId: plot.id,
    plotName: plot.name,
    aircraftId: ac.id,
    aircraftName: ac.name,
    nozzleName: nozzle.name,
    routeStats: route.stats,
    weather: sc.weather,
    spray: { ...sc.spray },
    summary,
    grid,
    note: sc.note,
    seeded: true,
  };
}

async function main() {
  mkdirSync(dirname(outPath), { recursive: true });
  const records: JobRecord[] = [];
  for (const sc of scenarios) records.push(await runScenario(sc));
  writeFileSync(outPath, JSON.stringify(records), 'utf-8');
  const sizeKB = Math.round((await import('node:fs')).statSync(outPath).size / 1024);
  console.log(`\n已写入 ${outPath} (${sizeKB} KB, ${records.length} 条种子记录)`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

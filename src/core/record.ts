// RunBundle → JobRecord 转换（推演页与分析页共用）。
import type { RunBundle, JobRecord } from './types';
import { uid } from './geo';

function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function bundleToJobRecord(bundle: RunBundle): JobRecord {
  const cfg = bundle.config;
  return {
    id: uid('rec'),
    name: `${cfg.plot.name} · ${formatDateTime(bundle.createdAt)}${bundle.summary.alarm ? '（漂移预警）' : ''}`,
    createdAt: bundle.createdAt,
    plotId: cfg.plot.id,
    plotName: cfg.plot.name,
    aircraftId: cfg.aircraft.id,
    aircraftName: cfg.aircraft.name,
    nozzleName: cfg.nozzle.name,
    routeStats: cfg.route.stats,
    weather: { ...cfg.weather },
    spray: { ...cfg.spray },
    summary: bundle.summary,
    grid: bundle.grid,
    note: `由推演页生成；随机种子 ${cfg.spray.seed}；${cfg.aircraft.name} / ${cfg.nozzle.name}`,
  };
}

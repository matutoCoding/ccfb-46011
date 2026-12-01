// 全局应用状态 + IndexedDB 持久化 + 首次启动种子数据。
import type { Plot, Aircraft, Route, JobRecord, AppSettings, RunBundle } from '../core/types';
import {
  idbGetAll, idbPut, idbPutMany, idbDelete, kvGet, kvSet, DEFAULT_SETTINGS,
} from '../core/db';
import { buildSeedPlots, buildSeedAircraft } from '../data/seed';
import { generateRoute, autoAngleForPlot } from '../core/route';
// 种子作业记录由 scripts/gen-seed-records.ts 用同一 CPU 内核离线生成
import seedRecordsJson from '../data/seed-records.json';

type Listener = () => void;

export class AppStore {
  plots: Plot[] = [];
  aircraft: Aircraft[] = [];
  routes: Route[] = [];
  records: JobRecord[] = [];
  settings: AppSettings = { ...DEFAULT_SETTINGS };
  lastBundle: RunBundle | null = null;
  ready = false;
  engineKind: 'webgpu' | 'cpu' | null = null;
  private listeners = new Set<Listener>();

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(): void {
    for (const fn of this.listeners) fn();
  }

  async init(): Promise<void> {
    let plots = await idbGetAll<Plot>('plots');
    if (plots.length === 0) {
      plots = buildSeedPlots();
      await idbPutMany('plots', plots);
    }
    let aircraft = await idbGetAll<Aircraft>('aircraft');
    if (aircraft.length === 0) {
      aircraft = buildSeedAircraft();
      await idbPutMany('aircraft', aircraft);
    }
    let records = await idbGetAll<JobRecord>('records');
    if (records.length === 0) {
      records = seedRecordsJson as unknown as JobRecord[];
      if (records.length > 0) await idbPutMany('records', records);
    }
    let routes = await idbGetAll<Route>('routes');
    const settings = await kvGet<AppSettings>('settings', DEFAULT_SETTINGS);
    // 校正可能缺失的引用
    if (!plots.some((p) => p.id === settings.currentPlotId)) settings.currentPlotId = plots[0]?.id ?? '';
    if (!aircraft.some((a) => a.id === settings.currentAircraftId)) settings.currentAircraftId = aircraft[0]?.id ?? '';
    const ac = aircraft.find((a) => a.id === settings.currentAircraftId);
    if (ac && !ac.nozzles.some((n) => n.id === settings.currentNozzleId)) {
      settings.currentNozzleId = ac.nozzles[0]?.id ?? '';
    }
    // 确保当前地块+机型有一条航线
    let route = routes.find((r) => r.id === settings.currentRouteId);
    const plot = plots.find((p) => p.id === settings.currentPlotId);
    const nozzle = ac?.nozzles.find((n) => n.id === settings.currentNozzleId);
    if ((!route || route.plotId !== plot?.id || route.aircraftId !== ac?.id || route.nozzleId !== nozzle?.id) && plot && ac && nozzle) {
      route = generateRoute(plot, {
        angleRad: autoAngleForPlot(plot),
        swathM: settings.spray.swathM || ac.swathM,
        overlapPct: 10,
        clearanceM: 3,
        speedMs: settings.spray.speedMs || ac.speedMs,
        heightM: settings.spray.heightM || ac.heightM,
        nozzleId: nozzle.id,
        aircraftId: ac.id,
      });
      routes.push(route);
      await idbPut('routes', route);
      settings.currentRouteId = route.id;
    } else if (route) {
      settings.currentRouteId = route.id;
    }
    this.plots = plots;
    this.aircraft = aircraft;
    this.routes = routes;
    this.records = records.sort((a, b) => b.createdAt - a.createdAt);
    this.settings = settings;
    this.ready = true;
    this.emit();
  }

  getPlot(id: string): Plot | undefined {
    return this.plots.find((p) => p.id === id);
  }
  getAircraft(id: string): Aircraft | undefined {
    return this.aircraft.find((a) => a.id === id);
  }
  getNozzle(aircraftId: string, nozzleId: string) {
    return this.getAircraft(aircraftId)?.nozzles.find((n) => n.id === nozzleId);
  }
  getRoute(id: string | null): Route | undefined {
    return this.routes.find((r) => r.id === (id ?? ''));
  }
  currentRoute(): Route | undefined {
    return this.getRoute(this.settings.currentRouteId);
  }

  async savePlot(plot: Plot): Promise<void> {
    const i = this.plots.findIndex((p) => p.id === plot.id);
    if (i >= 0) this.plots[i] = plot;
    else this.plots.push(plot);
    await idbPut('plots', plot);
    this.emit();
  }
  async deletePlot(id: string): Promise<void> {
    this.plots = this.plots.filter((p) => p.id !== id);
    await idbDelete('plots', id);
    this.emit();
  }
  async saveAircraft(ac: Aircraft): Promise<void> {
    const i = this.aircraft.findIndex((a) => a.id === ac.id);
    if (i >= 0) this.aircraft[i] = ac;
    else this.aircraft.push(ac);
    await idbPut('aircraft', ac);
    this.emit();
  }
  async deleteAircraft(id: string): Promise<void> {
    this.aircraft = this.aircraft.filter((a) => a.id !== id);
    await idbDelete('aircraft', id);
    this.emit();
  }
  async saveRoute(route: Route): Promise<void> {
    const i = this.routes.findIndex((r) => r.id === route.id);
    if (i >= 0) this.routes[i] = route;
    else this.routes.push(route);
    this.settings.currentRouteId = route.id;
    await idbPut('routes', route);
    await kvSet('settings', this.settings);
    this.emit();
  }
  async saveRecord(rec: JobRecord): Promise<void> {
    const i = this.records.findIndex((r) => r.id === rec.id);
    if (i >= 0) this.records[i] = rec;
    else this.records.unshift(rec);
    this.records.sort((a, b) => b.createdAt - a.createdAt);
    await idbPut('records', rec);
    this.emit();
  }
  async deleteRecord(id: string): Promise<void> {
    this.records = this.records.filter((r) => r.id !== id);
    await idbDelete('records', id);
    this.emit();
  }
  async updateSettings(patch: Partial<AppSettings>): Promise<void> {
    this.settings = { ...this.settings, ...patch };
    await kvSet('settings', this.settings);
    this.emit();
  }
  setLastBundle(b: RunBundle | null): void {
    this.lastBundle = b;
    this.emit();
  }
  setEngineKind(k: 'webgpu' | 'cpu' | null): void {
    this.engineKind = k;
    this.emit();
  }
}

export const store = new AppStore();

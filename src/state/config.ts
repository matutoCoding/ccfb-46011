// 由全局 store + 页面选择装配一次推演所需的 SimConfig。
import type { SimConfig, Plot, Aircraft, Route, DropletDistribution, Weather, SprayParams } from '../core/types';
import type { AppStore } from './store';

export interface ConfigSelection {
  plotId?: string;
  aircraftId?: string;
  nozzleId?: string;
  routeId?: string | null;
  weather?: Weather;
  spray?: Partial<SprayParams>;
  gridMaxCells?: number;
}

export function resolveSelection(store: AppStore, sel: ConfigSelection = {}): {
  plot: Plot; aircraft: Aircraft; nozzle: DropletDistribution; route: Route | undefined;
  weather: Weather; spray: SprayParams;
} {
  const plot = store.getPlot(sel.plotId ?? store.settings.currentPlotId) ?? store.plots[0];
  const aircraft = store.getAircraft(sel.aircraftId ?? store.settings.currentAircraftId) ?? store.aircraft[0];
  const nozzle =
    aircraft.nozzles.find((n) => n.id === (sel.nozzleId ?? store.settings.currentNozzleId)) ??
    aircraft.nozzles[0];
  let route: Route | undefined;
  if (sel.routeId !== undefined) route = store.getRoute(sel.routeId);
  else route = store.currentRoute();
  if (!route || route.plotId !== plot.id || route.aircraftId !== aircraft.id || route.nozzleId !== nozzle.id) {
    route = store.routes.find((r) => r.plotId === plot.id && r.aircraftId === aircraft.id && r.nozzleId === nozzle.id);
  }
  const weather: Weather = { ...store.settings.weather, ...(sel.weather ?? {}) };
  const spray: SprayParams = {
    ...store.settings.spray,
    speedMs: aircraft.speedMs,
    heightM: aircraft.heightM,
    swathM: aircraft.swathM,
    ...(sel.spray ?? {}),
  };
  return { plot, aircraft, nozzle, route, weather, spray };
}

export function buildSimConfig(store: AppStore, sel: ConfigSelection = {}): SimConfig {
  const r = resolveSelection(store, sel);
  if (!r.route) throw new Error('当前选择没有可用航线，请先在航线规划页生成');
  return {
    plot: r.plot,
    route: r.route,
    aircraft: r.aircraft,
    nozzle: r.nozzle,
    weather: r.weather,
    spray: r.spray,
    gridMaxCells: sel.gridMaxCells ?? 200,
  };
}

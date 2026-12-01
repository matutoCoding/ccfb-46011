// 喷头粒径分布工具
import type { DropletDistribution } from './types';

/** 由直方图分箱中点加权估算 D10/D50/D90（µm） */
export function charDiameters(bins: DropletDistribution['bins']): { d10: number; d50: number; d90: number } {
  const items = bins
    .filter((b) => b.weight > 0 && b.hiUm > b.loUm)
    .map((b) => ({ mid: (b.loUm + b.hiUm) / 2, w: b.weight }))
    .sort((a, b) => a.mid - b.mid);
  const total = items.reduce((s, i) => s + i.w, 0);
  if (total <= 0 || items.length === 0) return { d10: 150, d50: 180, d90: 260 };
  const quantile = (q: number) => {
    const target = q * total;
    let acc = 0;
    for (const it of items) {
      acc += it.w;
      if (acc >= target) return it.mid;
    }
    return items[items.length - 1].mid;
  };
  return {
    d10: Math.round(quantile(0.1)),
    d50: Math.round(quantile(0.5)),
    d90: Math.round(quantile(0.9)),
  };
}

export function makeDistribution(
  id: string,
  name: string,
  nozzleType: DropletDistribution['nozzleType'],
  flowLMin: number,
  bins: DropletDistribution['bins'],
): DropletDistribution {
  const c = charDiameters(bins);
  return { id, name, nozzleType, flowLMin, bins, d10Um: c.d10, d50Um: c.d50, d90Um: c.d90 };
}

/** 常用喷头预设 */
export const NOZZLE_PRESETS: { label: string; make: () => DropletDistribution }[] = [
  {
    label: '压力扇形 · D50≈180µm',
    make: () =>
      makeDistribution('nz_preset_p180', '压力喷头 110° · D50 180µm', 'pressure', 1.6, [
        { loUm: 60, hiUm: 100, weight: 0.08 },
        { loUm: 100, hiUm: 140, weight: 0.22 },
        { loUm: 140, hiUm: 180, weight: 0.34 },
        { loUm: 180, hiUm: 230, weight: 0.24 },
        { loUm: 230, hiUm: 300, weight: 0.1 },
        { loUm: 300, hiUm: 380, weight: 0.02 },
      ]),
  },
  {
    label: '离心细雾 · D50≈95µm',
    make: () =>
      makeDistribution('nz_preset_c95', '离心喷头 · 细雾 D50 95µm', 'centrifugal', 1.1, [
        { loUm: 30, hiUm: 60, weight: 0.12 },
        { loUm: 60, hiUm: 90, weight: 0.3 },
        { loUm: 90, hiUm: 120, weight: 0.3 },
        { loUm: 120, hiUm: 160, weight: 0.2 },
        { loUm: 160, hiUm: 220, weight: 0.08 },
      ]),
  },
  {
    label: '大风量风送 · D50≈220µm',
    make: () =>
      makeDistribution('nz_preset_a220', '风送喷头 · D50 220µm', 'air-assisted', 2.2, [
        { loUm: 80, hiUm: 130, weight: 0.1 },
        { loUm: 130, hiUm: 180, weight: 0.26 },
        { loUm: 180, hiUm: 230, weight: 0.32 },
        { loUm: 230, hiUm: 290, weight: 0.22 },
        { loUm: 290, hiUm: 380, weight: 0.1 },
      ]),
  },
];

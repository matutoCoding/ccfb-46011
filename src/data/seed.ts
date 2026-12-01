// 内置测试数据：一块 30 亩平地（东邻桑园、南邻水稻田、内含水塘与障碍），
// 一块西坡梯田（6 级台地、坡脚桑林、山顶蓄水池），以及 3 个机型 / 喷头。
import type { Plot, Aircraft, Heightfield, Vec2 } from '../core/types';
import { makeDistribution } from '../core/nozzle';

const DAY = 86400000;
const T0 = new Date('2026-11-18T08:00:00+08:00').getTime();

/** 确定性近似圆多边形 */
export function circlePoly(cx: number, cz: number, r: number, n = 10, rot = 0): Vec2[] {
  const pts: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const a = rot + (i / n) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r });
  }
  return pts;
}

function rectPoly(x0: number, z0: number, x1: number, z1: number): Vec2[] {
  return [
    { x: x0, z: z0 },
    { x: x1, z: z0 },
    { x: x1, z: z1 },
    { x: x0, z: z1 },
  ];
}

/** 平地 DEM：200m × 100m，格距 2m，全平 */
function flatDem(): Heightfield {
  const nx = 101;
  const nz = 51;
  return {
    nx, nz, minX: -100, minZ: -50, cell: 2,
    heights: new Float32Array(nx * nz),
    source: 'flat',
  };
}

/** 梯田 DEM：160m × 120m，沿 z 方向 6 级台地，台宽 20m、坎高 1.1m */
export function terraceDem(): Heightfield {
  const nx = 81;
  const nz = 61;
  const minX = -80;
  const minZ = -60;
  const cell = 2;
  const TW = 20;
  const RISER = 1.1;
  const heights = new Float32Array(nx * nz);
  for (let iz = 0; iz < nz; iz++) {
    const z = minZ + iz * cell;
    const k = Math.min(5, Math.floor((z - minZ) / TW));
    const frac = ((z - minZ) % TW) / TW;
    const h = (5 - k) * RISER + 0.05 * frac; // 台面略带 0.05m 顺坡
    for (let ix = 0; ix < nx; ix++) {
      heights[iz * nx + ix] = h;
    }
  }
  return { nx, nz, minX, minZ, cell, heights, source: 'terrace' };
}

export function buildSeedPlots(): Plot[] {
  const flat: Plot = {
    id: 'plot_flat_30mu',
    name: '河东平原 · 30亩',
    location: '河东灌区 A 片（平地）',
    boundary: rectPoly(-100, -50, 100, 50), // 200×100 = 20000 m² = 30 亩
    dem: flatDem(),
    sensitive: [
      {
        id: 'sen_mulberry_east',
        name: '东邻桑园（桑叶）',
        kind: 'mulberry',
        crop: '桑树 · 叶片对除草剂高度敏感',
        thresholdMgM2: 4,
        points: rectPoly(114, -40, 152, 40),
      },
      {
        id: 'sen_rice_south',
        name: '南侧水稻田',
        kind: 'rice',
        crop: '水稻 · 分蘖期',
        thresholdMgM2: 10,
        points: rectPoly(-60, 62, 20, 92),
      },
    ],
    ponds: [
      {
        id: 'pond_nw',
        name: '西北水塘',
        points: [
          { x: -81, z: -30 }, { x: -78, z: -38 }, { x: -68, z: -40 },
          { x: -62, z: -34 }, { x: -63, z: -24 }, { x: -70, z: -20 }, { x: -79, z: -22 },
        ],
      },
    ],
    obstacles: [
      { id: 'obs_tree_east', name: '东侧杨树林', kind: 'tree', heightM: 9, points: circlePoly(46, 14, 4.6, 9, 0.2) },
      { id: 'obs_tree_sw', name: '西南孤树', kind: 'tree', heightM: 7, points: circlePoly(-30, 30, 3.4, 8) },
      { id: 'obs_shed', name: '工具棚', kind: 'building', heightM: 3.4, points: rectPoly(-18, 18, -8, 26) },
      { id: 'obs_pole', name: '电线杆', kind: 'pole', heightM: 8.5, points: circlePoly(62, -18, 1.7, 8) },
    ],
    note: '30 亩规整平地，东接桑园（本次投诉来源地块相邻），南邻水稻田。',
    createdAt: T0,
  };

  const terrace: Plot = {
    id: 'plot_terrace_west',
    name: '西坡梯田 · 29亩',
    location: '西山丘陵 · 梯田示范区',
    boundary: rectPoly(-80, -60, 80, 60), // 160×120 = 19200 m² ≈ 28.8 亩
    dem: terraceDem(),
    sensitive: [
      {
        id: 'sen_mulberry_foot',
        name: '坡脚桑林',
        kind: 'mulberry',
        crop: '桑树 · 坡脚连片桑林',
        thresholdMgM2: 4,
        points: rectPoly(-60, 72, 40, 104),
      },
      {
        id: 'sen_tea_east',
        name: '东坡茶园',
        kind: 'tea',
        crop: '茶树 · 采摘期',
        thresholdMgM2: 12,
        points: rectPoly(92, -30, 124, 30),
      },
    ],
    ponds: [
      {
        id: 'pond_top',
        name: '山顶蓄水池',
        points: circlePoly(-55, -47, 8.5, 12, 0.4),
      },
    ],
    obstacles: [
      { id: 'obs_tree_mid1', name: '台地柏树', kind: 'tree', heightM: 8, points: circlePoly(20, -10, 4.0, 9) },
      { id: 'obs_tree_mid2', name: '坎边树丛', kind: 'tree', heightM: 7, points: circlePoly(-12, 34, 3.6, 8) },
      { id: 'obs_shelter_t', name: '梯田管护房', kind: 'shelter', heightM: 3, points: rectPoly(46, 42, 56, 48) },
    ],
    note: '6 级梯田，台宽 20m、坎高约 1.1m；下坡风时雾滴沿坡沉降，需关注坡脚桑林。',
    createdAt: T0 + DAY,
  };

  return [flat, terrace];
}

export function buildSeedAircraft(): Aircraft[] {
  return [
    {
      id: 'ac_t40',
      name: '丰翼 T40 · 四旋翼',
      manufacturer: '丰翼植保',
      rotorCount: 4,
      tankL: 40,
      swathM: 7.0,
      speedMs: 4.5,
      heightM: 2.6,
      rotorRadiusM: 1.15,
      downwashStrength: 9.5,
      downwashWidth: 1.15,
      nozzleCount: 8,
      nozzles: [
        makeDistribution('nz_t40_p180', '压力扇形 110° · D50 180µm', 'pressure', 1.6, [
          { loUm: 60, hiUm: 100, weight: 0.08 },
          { loUm: 100, hiUm: 140, weight: 0.22 },
          { loUm: 140, hiUm: 180, weight: 0.34 },
          { loUm: 180, hiUm: 230, weight: 0.24 },
          { loUm: 230, hiUm: 300, weight: 0.1 },
          { loUm: 300, hiUm: 380, weight: 0.02 },
        ]),
        makeDistribution('nz_t40_c95', '离心细雾 · D50 95µm', 'centrifugal', 1.1, [
          { loUm: 30, hiUm: 60, weight: 0.12 },
          { loUm: 60, hiUm: 90, weight: 0.3 },
          { loUm: 90, hiUm: 120, weight: 0.3 },
          { loUm: 120, hiUm: 160, weight: 0.2 },
          { loUm: 160, hiUm: 220, weight: 0.08 },
        ]),
      ],
      note: '主力机型，8 喷头，适合大田除草剂/杀虫剂作业。',
    },
    {
      id: 'ac_p60',
      name: '鹏翔 P60 · 六旋翼',
      manufacturer: '鹏翔航空',
      rotorCount: 6,
      tankL: 60,
      swathM: 9.0,
      speedMs: 5.0,
      heightM: 3.0,
      rotorRadiusM: 1.35,
      downwashStrength: 11.0,
      downwashWidth: 1.35,
      nozzleCount: 12,
      nozzles: [
        makeDistribution('nz_p60_p210', '压力扇形 110° · D50 210µm', 'pressure', 2.0, [
          { loUm: 80, hiUm: 130, weight: 0.1 },
          { loUm: 130, hiUm: 180, weight: 0.26 },
          { loUm: 180, hiUm: 230, weight: 0.32 },
          { loUm: 230, hiUm: 290, weight: 0.22 },
          { loUm: 290, hiUm: 380, weight: 0.1 },
        ]),
        makeDistribution('nz_p60_air220', '风送喷头 · D50 220µm', 'air-assisted', 2.2, [
          { loUm: 80, hiUm: 130, weight: 0.1 },
          { loUm: 130, hiUm: 180, weight: 0.26 },
          { loUm: 180, hiUm: 230, weight: 0.32 },
          { loUm: 230, hiUm: 290, weight: 0.22 },
          { loUm: 290, hiUm: 380, weight: 0.1 },
        ]),
      ],
      note: '大载量六旋翼，喷幅宽、下洗强，适合大面积梯田。',
    },
    {
      id: 'ac_l25',
      name: '轻羽 L25 · 四旋翼',
      manufacturer: '轻羽科技',
      rotorCount: 4,
      tankL: 25,
      swathM: 5.5,
      speedMs: 3.8,
      heightM: 2.4,
      rotorRadiusM: 0.95,
      downwashStrength: 8.0,
      downwashWidth: 1.0,
      nozzleCount: 6,
      nozzles: [
        makeDistribution('nz_l25_c120', '离心细雾 · D50 120µm', 'centrifugal', 1.0, [
          { loUm: 40, hiUm: 70, weight: 0.14 },
          { loUm: 70, hiUm: 110, weight: 0.34 },
          { loUm: 110, hiUm: 150, weight: 0.3 },
          { loUm: 150, hiUm: 200, weight: 0.16 },
          { loUm: 200, hiUm: 260, weight: 0.06 },
        ]),
      ],
      note: '轻型灵活，细雾喷头漂移风险更高，需严控气象窗口。',
    },
  ];
}

/** 默认推演参数（与 UI 默认值一致） */
export const DEFAULT_WEATHER = { windSpeed: 3.2, windDirDeg: 100, tempC: 26, humidityPct: 55 };
export const DEFAULT_SPRAY = {
  flowLMin: 2.6,
  speedMs: 4.5,
  heightM: 2.6,
  swathM: 7.0,
  particleCount: 200000,
  dt: 0.05,
  seed: 20261202,
  ejectDownMs: 3.2,
};

export function seedNow(): number {
  return Date.now();
}

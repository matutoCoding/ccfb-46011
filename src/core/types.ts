// 领域模型类型定义 —— 雾飘推演 DriftLab

/** 二维点 / 向量，单位：米。坐标约定：x 轴向东，z 轴向南（地图上方为北 = -z） */
export interface Vec2 {
  x: number;
  z: number;
}

/** 多边形要素（地块边界 / 敏感区 / 水塘 / 障碍物） */
export interface Polygon {
  id: string;
  name: string;
  points: Vec2[];
}

export type SensitiveCropKind = 'mulberry' | 'rice' | 'vegetable' | 'tea' | 'orchard' | 'aquaculture' | 'other';

/** 敏感作物区（可以位于地块边界之外，即邻地） */
export interface SensitiveZone extends Polygon {
  kind: SensitiveCropKind;
  /** 飘移沉积报警阈值，单位 mg/m²（药液沉积量） */
  thresholdMgM2: number;
  /** 作物/敏感物说明 */
  crop?: string;
}

export type ObstacleKind = 'tree' | 'building' | 'pole' | 'shelter' | 'other';

export interface Obstacle extends Polygon {
  kind: ObstacleKind;
  /** 障碍物高度 m（用于三维展示） */
  heightM: number;
}

export interface Pond extends Polygon {
  /** 水面海拔（相对高程基准），缺省取所在位置地形 +0.05 */
  waterLevelM?: number;
}

/** 高程格网（DEM），规则网格，行沿 z、列沿 x */
export interface Heightfield {
  nx: number;
  nz: number;
  minX: number;
  minZ: number;
  cell: number; // 格距 m
  /** 长度 nx*nz，索引 iz*nx+ix，单位 m */
  heights: Float32Array | number[];
  source: 'flat' | 'terrace' | 'imported' | 'generated';
}

export interface Plot {
  id: string;
  name: string;
  location?: string;
  /** 地块边界（作业区） */
  boundary: Vec2[];
  /** 高程 */
  dem: Heightfield;
  sensitive: SensitiveZone[];
  ponds: Pond[];
  obstacles: Obstacle[];
  note?: string;
  createdAt: number;
}

/** 喷头粒径分布：直方图（粒径 µm 区间 + 权重，权重和不必为 1） */
export interface DropletDistribution {
  id: string;
  /** 直方图分箱 */
  bins: { loUm: number; hiUm: number; weight: number }[];
  /** 特征粒径（展示用） */
  d10Um: number;
  d50Um: number;
  d90Um: number;
  /** 喷头类型 */
  nozzleType: 'pressure' | 'centrifugal' | 'air-assisted';
  /** 单个喷头流量 L/min */
  flowLMin: number;
  name: string;
}

export interface Aircraft {
  id: string;
  name: string;
  manufacturer?: string;
  /** 旋翼数 */
  rotorCount: number;
  /** 载药量 L */
  tankL: number;
  /** 额定喷幅 m */
  swathM: number;
  /** 常用作业速度 m/s */
  speedMs: number;
  /** 常用飞行高度（相对冠层/地面）m */
  heightM: number;
  /** 旋翼布局半径 m（旋翼中心到机心） */
  rotorRadiusM: number;
  /** 下洗气流峰值速度 m/s */
  downwashStrength: number;
  /** 下洗柱水平宽度参数 m */
  downwashWidth: number;
  /** 喷头数量 */
  nozzleCount: number;
  /** 可选喷头/粒径分布 */
  nozzles: DropletDistribution[];
  note?: string;
}

/** 航线中的一段（有序折线），spray=false 表示转弯/绕障/空驶关喷段 */
export interface RouteSegment {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  spray: boolean;
  kind: 'pass' | 'turn' | 'detour' | 'link';
}

export interface Route {
  id: string;
  plotId: string;
  aircraftId: string;
  nozzleId: string;
  /** 航线方向角：沿 +x(东) 顺时针转到 +z(南) 的角度，弧度；0 = 东西向作业行 */
  angleRad: number;
  /** 喷幅 m */
  swathM: number;
  /** 行距 m（喷幅 ×(1-重叠率)） */
  spacingM: number;
  overlapPct: number;
  clearanceM: number;
  speedMs: number;
  heightM: number;
  segments: RouteSegment[];
  createdAt: number;
  stats: RouteStats;
}

export interface RouteStats {
  totalLengthM: number;
  sprayLengthM: number;
  turnCount: number;
  detourCount: number;
  estimatedMin: number;
  /** 按喷幅×喷段长度估算的覆盖面积 m² */
  coveredAreaM2: number;
  /** 相对地块面积覆盖率 % */
  coveragePct: number;
}

/** 天气与环境 */
export interface Weather {
  /** 风速 m/s */
  windSpeed: number;
  /** 风吹向方位角（度，顺时针自正北：0=向北，90=向东，180=向南，270=向西） */
  windDirDeg: number;
  tempC: number;
  humidityPct: number;
}

/** 喷洒作业参数 */
export interface SprayParams {
  /** 总流量 L/min（整机） */
  flowLMin: number;
  speedMs: number;
  heightM: number;
  swathM: number;
  /** 雾滴池大小（同时在算的雾滴/ parcels） */
  particleCount: number;
  /** 固定物理步长 s */
  dt: number;
  /** 随机种子（同参数同种子 → 结果一致） */
  seed: number;
  /** 喷嘴向下初速 m/s */
  ejectDownMs: number;
}

export interface SimConfig {
  plot: Plot;
  route: Route;
  aircraft: Aircraft;
  nozzle: DropletDistribution;
  weather: Weather;
  spray: SprayParams;
  /** 沉积热图格网目标分辨率（每边格数上限） */
  gridMaxCells: number;
}

/** 热图格网原始数据（质量单位 ng 定点计数，保证 GPU 原子累加确定性） */
export interface GridRaw {
  nx: number;
  nz: number;
  minX: number;
  minZ: number;
  cell: number;
  /** 每格落地雾滴数 */
  count: Uint32Array;
  /** 每格沉积药液质量（ng，物理采样质量，未标定） */
  massNg: Uint32Array;
}

export interface EngineCounters {
  landed: number;
  evaporated: number;
  outOfDomain: number;
  totalMassNg: number;
  ticks: number;
  simTimeS: number;
}

/** 标定后的沉积格网（g/m² 密度），供热图/分析/存储 */
export interface GridSnapshot {
  nx: number;
  nz: number;
  minX: number;
  minZ: number;
  cell: number;
  /** 沉积密度 g/m²（按施药量质量守恒标定后） */
  density: number[];
  /** 落地雾滴数 */
  count: number[];
  /** 标定系数 */
  calibrationK: number;
}

export interface SensitiveResult {
  zoneId: string;
  name: string;
  crop: string;
  kind: SensitiveCropKind;
  /** 区内平均沉积密度 mg/m² */
  densityMgM2: number;
  /** 区内沉积总量 g */
  loadG: number;
  thresholdMgM2: number;
  exceeded: boolean;
  ratio: number;
  /** 该敏感区对应的 downwind 衰减曲线反推所需安全间距 m */
  requiredGapM: number;
  /** 当前与地块边界的最近间距 m */
  currentGapM: number;
  /** 反推建议额外缓冲距离 m */
  bufferM: number;
}

export interface DriftBin {
  /** 距地块下风向边缘的距离 m */
  dM: number;
  /** 该距离带平均沉积密度 mg/m² */
  densityMgM2: number;
  cells: number;
}

export interface RunSummary {
  ticks: number;
  simTimeS: number;
  missionDurationS: number;
  landed: number;
  evaporated: number;
  outOfDomain: number;
  /** 地块内覆盖率 %（达到计数阈值的格网占比） */
  coveragePct: number;
  /** 地块内沉积密度变异系数 % */
  cvPct: number;
  /** 地块内平均沉积 g/m² */
  meanDensityGM2: number;
  /** 总沉积（标定后）g */
  totalDepositedG: number;
  /** 施药量 g */
  appliedG: number;
  /** 覆盖率计数阈值（格内最少雾滴数） */
  countThreshold: number;
  sensitive: SensitiveResult[];
  alarm: boolean;
  /** 所有敏感区中最大的建议缓冲 m */
  recommendedBufferM: number;
  /** 下风向漂移衰减曲线 */
  driftProfile: DriftBin[];
  engineKind: 'webgpu' | 'cpu';
  perf?: PerfStats;
  determinism?: DeterminismReport;
  finished: boolean;
}

export interface PerfStats {
  engineKind: 'webgpu' | 'cpu';
  particleCount: number;
  avgFrameMs: number;
  p95FrameMs: number;
  maxFrameMs: number;
  passed16ms: boolean;
  /** GPU 时间戳测量（若可用） */
  gpuAvgMs?: number;
}

export interface DeterminismReport {
  ticks: number;
  checksumA: string;
  checksumB: string;
  consistent: boolean;
  engineKind: 'webgpu' | 'cpu';
}

/** 一次完整推演的结果包（分析页 / 记录共用） */
export interface RunBundle {
  id: string;
  createdAt: number;
  config: SimConfig;
  summary: RunSummary;
  grid: GridSnapshot;
}

/** 作业记录（IndexedDB 持久化） */
export interface JobRecord {
  id: string;
  name: string;
  createdAt: number;
  plotId: string;
  plotName: string;
  aircraftId: string;
  aircraftName: string;
  nozzleName: string;
  routeStats: RouteStats;
  weather: Weather;
  spray: SprayParams;
  summary: RunSummary;
  grid: GridSnapshot;
  note?: string;
  /** 种子记录标记 */
  seeded?: boolean;
}

export interface AppSettings {
  currentPlotId: string;
  currentAircraftId: string;
  currentNozzleId: string;
  currentRouteId: string | null;
  /** 推演页实时参数（未保存） */
  weather: Weather;
  spray: SprayParams;
  speedScale: number;
  heatmapVisible: boolean;
}

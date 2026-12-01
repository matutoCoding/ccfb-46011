// 引擎工厂：优先 WebGPU compute，不可用或创建失败时回退确定性 CPU 引擎。
import type { SimConfig, GridRaw } from '../core/types';
import type { SimEngine } from './cpu-engine';
import { CpuSimEngine } from './cpu-engine';
import { WebGpuSimEngine } from './gpu-engine';
import { SETTLE_TAIL_S } from '../core/physics';

export type { SimEngine, EngineTiming } from './cpu-engine';

export function webgpuSupported(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.gpu;
}

export async function createEngine(cfg: SimConfig, opts?: { forceCpu?: boolean }): Promise<SimEngine> {
  if (!opts?.forceCpu && webgpuSupported()) {
    try {
      return await WebGpuSimEngine.create(cfg);
    } catch (err) {
      console.warn('[DriftLab] WebGPU 引擎初始化失败，回退 CPU 引擎：', err);
    }
  }
  return new CpuSimEngine(cfg);
}

export interface BatchProgress {
  done: number;
  total: number;
}

/** 运行完整任务（航线全程 + 沉降尾），分块让出主线程并回报进度 */
export async function runBatch(
  engine: SimEngine,
  cfg: SimConfig,
  onProgress?: (p: BatchProgress) => void,
  chunk = 64,
): Promise<{ raw: GridRaw; ticks: number }> {
  const missionDur = cfg.route.stats.totalLengthM / Math.max(0.1, cfg.spray.speedMs);
  const targetTime = missionDur + SETTLE_TAIL_S;
  const totalTicks = Math.ceil(targetTime / cfg.spray.dt) + 2;
  let guard = 0;
  while (engine.time < targetTime - 1e-9 && engine.ticks < totalTicks + 120) {
    for (let k = 0; k < chunk; k++) {
      if (engine.time >= targetTime - 1e-9) break;
      engine.step();
    }
    onProgress?.({ done: engine.ticks, total: totalTicks });
    await new Promise((r) => setTimeout(r, 0));
    if (++guard > 100000) break;
  }
  await engine.flush?.();
  const raw = await engine.readGrid();
  return { raw, ticks: engine.ticks };
}

/** 一致性自检：同一配置重置后跑两遍固定 tick，比较格网校验和 */
export async function determinismCheck(
  cfg: SimConfig,
  ticks = 200,
  forceCpu = false,
): Promise<{ consistent: boolean; checksumA: string; checksumB: string; engineKind: 'webgpu' | 'cpu'; ticks: number }> {
  const engine = await createEngine(cfg, { forceCpu });
  try {
    engine.reset();
    for (let i = 0; i < ticks; i++) engine.step();
    await engine.flush?.();
    const a = await engine.checksum();
    engine.reset();
    for (let i = 0; i < ticks; i++) engine.step();
    await engine.flush?.();
    const b = await engine.checksum();
    return { consistent: a === b, checksumA: a, checksumB: b, engineKind: engine.kind, ticks };
  } finally {
    engine.dispose();
  }
}

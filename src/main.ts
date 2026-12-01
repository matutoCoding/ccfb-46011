import './styles.css';
import { store } from './state/store';
import { session } from './state/session';
import { startApp } from './ui/app';
import { buildSimConfig } from './state/config';
import { createEngine, determinismCheck } from './sim/factory';
import { toast } from './ui/dom';

async function bootstrap(): Promise<void> {
  try {
    await store.init();
  } catch (e) {
    console.error('数据初始化失败', e);
    toast('本地数据初始化失败，仍可使用内置数据', 'err', 5000);
  }
  startApp();

  // 自动化/控制台诊断钩子（puppeteer 验证与用户自查用）
  (window as any).__driftlab = {
    store,
    /** 一致性自检：同参数两遍固定 tick，比较格网校验和 */
    async selfTest(ticks = 160) {
      const cfg = buildSimConfig(store, { spray: { particleCount: 40000, dt: 0.05, seed: 20261202 } });
      return determinismCheck(cfg, ticks, false);
    },
    /** 20 万雾滴性能基准（真实引擎：WebGPU 优先） */
    async bench(particleCount = 200000, ticks = 60) {
      const cfg = buildSimConfig(store, { spray: { particleCount, dt: 0.05, seed: 20261202 } });
      const engine = await createEngine(cfg);
      try {
        const t = await engine.benchmark(ticks);
        return { kind: engine.kind, N: particleCount, ...t, passed16ms: t.avgMs <= 16 };
      } finally {
        engine.dispose();
      }
    },
    webgpu: () => typeof navigator !== 'undefined' && !!navigator.gpu,
    /** 打开某条作业记录的分析页（自动化验证用） */
    openRecord(id: string) {
      session.analysisRecordId = id;
      location.hash = '#/analysis';
    },
    /** 列出记录 id 与报警状态 */
    records() {
      return store.records.map((r) => ({ id: r.id, name: r.name, alarm: r.summary.alarm, buffer: r.summary.recommendedBufferM }));
    },
  };
  console.log('%c雾飘推演 DriftLab 已启动', 'color:#15935a;font-weight:bold', '| window.__driftlab.selfTest() / .bench()');
}

void bootstrap();

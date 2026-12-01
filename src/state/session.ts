// 跨页面的临时会话状态（不持久化）：分析页查看的记录、记录对比选择、最近推演结果。
import type { RunBundle } from '../core/types';

class Session {
  analysisRecordId: string | null = null;
  compareA: string | null = null;
  compareB: string | null = null;
  lastBundle: RunBundle | null = null;
  /** 推演页请求分析页打开时携带的 bundle（内存传递） */
  pendingBundle: RunBundle | null = null;
  private listeners = new Set<() => void>();
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(): void {
    this.listeners.forEach((fn) => fn());
  }
}

export const session = new Session();

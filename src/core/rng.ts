// 确定性随机数 —— 同一 seed + 同一调用序列必然得到同一序列。
// CPU 与 WGSL 中使用完全相同的整数哈希，保证 CPU 回退与 GPU 路径结果可对照。

/** splitmix64 的 32 位输出（确定性、无状态），WGSL 用同样的位运算实现 */
export function hashU32(x: number): number {
  // 强制 uint32 语义
  let h = (x >>> 0) + 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** 由 (seed, index, salt) 派生一个 [0,1) 随机数 */
export function rand01(seed: number, index: number, salt = 0): number {
  const x = Math.imul(seed >>> 0, 0x27d4eb2d) ^ Math.imul(index >>> 0, 0x165667b1) ^ Math.imul(salt >>> 0, 0x9e3779b9);
  return hashU32(x) / 4294967296;
}

/** mulberry32 流式 PRNG（CPU 端初始化测试数据 / 记录对比用） */
export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0 || 1;
  }
  nextU32(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  /** [0,1) */
  unit(): number {
    return this.nextU32() / 4294967296;
  }
  range(a: number, b: number): number {
    return a + (b - a) * this.unit();
  }
  /** 从直方图分布采样粒径 µm（确定性：按调用顺序） */
  sampleDiameterUm(bins: { loUm: number; hiUm: number; weight: number }[]): number {
    let total = 0;
    for (const b of bins) total += Math.max(0, b.weight);
    let r = this.unit() * total;
    for (const b of bins) {
      r -= Math.max(0, b.weight);
      if (r <= 0) return this.range(b.loUm, b.hiUm);
    }
    const last = bins[bins.length - 1];
    return this.range(last.loUm, last.hiUm);
  }
}

/** 简单稳定字符串哈希（记录 id / 校验和用） */
export function cyrb53(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(13, '0');
}

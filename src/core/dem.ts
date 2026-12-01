// 高程数据：梯田 DEM 生成（适配任意地块包围盒）与高程文件导入解析。
import type { Heightfield, Vec2 } from './types';

/** 为给定包围盒生成 6 级左右的梯田高程（沿 z 方向台地） */
export function makeTerraceDemForBounds(b: { minX: number; minZ: number; maxX: number; maxZ: number }, cell = 2): Heightfield {
  const sx = b.maxX - b.minX;
  const sz = b.maxZ - b.minZ;
  const nx = Math.max(8, Math.ceil(sx / cell) + 1);
  const nz = Math.max(8, Math.ceil(sz / cell) + 1);
  const realCellX = sx / (nx - 1);
  const realCellZ = sz / (nz - 1);
  const terraceW = Math.max(12, sz / 6);
  const riser = 1.0 + Math.min(0.6, sz / 200);
  const levels = Math.max(3, Math.round(sz / terraceW));
  const heights = new Float32Array(nx * nz);
  for (let iz = 0; iz < nz; iz++) {
    const z = b.minZ + iz * realCellZ;
    const k = Math.min(levels - 1, Math.floor((z - b.minZ) / (sz / levels)));
    const frac = (((z - b.minZ) % (sz / levels)) / (sz / levels));
    const h = (levels - 1 - k) * riser + 0.05 * frac;
    for (let ix = 0; ix < nx; ix++) heights[iz * nx + ix] = h;
  }
  return { nx, nz, minX: b.minX, minZ: b.minZ, cell: Math.min(realCellX, realCellZ), heights, source: 'terrace' };
}

/** 为给定包围盒生成平地 DEM（格距 ~2m，高程 0） */
export function makeFlatDemForBounds(b: { minX: number; minZ: number; maxX: number; maxZ: number }, cell = 2): Heightfield {
  const sx = b.maxX - b.minX;
  const sz = b.maxZ - b.minZ;
  const nx = Math.max(4, Math.ceil(sx / cell) + 1);
  const nz = Math.max(4, Math.ceil(sz / cell) + 1);
  return {
    nx, nz, minX: b.minX, minZ: b.minZ,
    cell: Math.min(sx / (nx - 1), sz / (nz - 1)),
    heights: new Float32Array(nx * nz),
    source: 'flat',
  };
}

/** 内置西坡梯田（与 seed 地块坐标严格匹配，保留原函数供种子使用） */
export function parseDemFile(file: File): Promise<Heightfield> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.onload = () => {
      try {
        const text = String(reader.result ?? '');
        const name = file.name.toLowerCase();
        if (name.endsWith('.json')) {
          const obj = JSON.parse(text) as Heightfield;
          if (!obj.heights || !obj.nx || !obj.nz) throw new Error('JSON 不是有效的 Heightfield');
          const heights = obj.heights instanceof Float32Array ? obj.heights : Float32Array.from(obj.heights as number[]);
          resolve({ ...obj, heights, source: 'imported' });
          return;
        }
        // CSV / TXT：每行 x,z,h（支持逗号/空白分隔，可含表头）
        interface DemPoint extends Vec2 { h: number }
        const pts: DemPoint[] = [];
        for (const line of text.split(/\r?\n/)) {
          const parts = line.trim().split(/[,\s;]+/).filter(Boolean);
          if (parts.length < 3) continue;
          const x = Number(parts[0]);
          const z = Number(parts[1]);
          const h = Number(parts[2]);
          if (Number.isFinite(x) && Number.isFinite(z) && Number.isFinite(h)) pts.push({ x, z, h });
        }
        if (pts.length < 4) throw new Error('CSV 需包含至少 4 行 x,z,h 高程点');
        let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
        for (const p of pts) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
        // 规则网格：按 2m 格距栅格化（最近邻）
        const cell = 2;
        const nx = Math.ceil((maxX - minX) / cell) + 1;
        const nz = Math.ceil((maxZ - minZ) / cell) + 1;
        const heights = new Float32Array(nx * nz);
        for (let iz = 0; iz < nz; iz++) {
          for (let ix = 0; ix < nx; ix++) {
            const x = minX + ix * cell;
            const z = minZ + iz * cell;
            let best = pts[0];
            let bd = Infinity;
            for (const p of pts) {
              const d = (p.x - x) ** 2 + (p.z - z) ** 2;
              if (d < bd) { bd = d; best = p; }
            }
            heights[iz * nx + ix] = best.h;
          }
        }
        resolve({ nx, nz, minX, minZ, cell, heights, source: 'imported' });
      } catch (e) {
        reject(e instanceof Error ? e : new Error('高程文件解析失败'));
      }
    };
    reader.readAsText(file);
  });
}

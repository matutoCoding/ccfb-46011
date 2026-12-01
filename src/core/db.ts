// IndexedDB 持久化：地块、机型、航线、作业记录、键值设置。
// 作业记录（含天气/参数/结果/热图）全部存 IndexedDB。
import type { Plot, Aircraft, Route, JobRecord, AppSettings } from './types';
import { DEFAULT_WEATHER, DEFAULT_SPRAY } from '../data/seed';

const DB_NAME = 'driftlab-db';
const DB_VERSION = 1;
const STORES = ['plots', 'aircraft', 'routes', 'records', 'kv'] as const;
export type StoreName = (typeof STORES)[number];

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) {
          if (name === 'kv') db.createObjectStore(name, { keyPath: 'key' });
          else db.createObjectStore(name, { keyPath: 'id' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const s = t.objectStore(store);
        const req = fn(s);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }),
  );
}

export async function idbGetAll<T>(store: StoreName): Promise<T[]> {
  return tx(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
}

export async function idbGet<T>(store: StoreName, id: string): Promise<T | undefined> {
  return tx(store, 'readonly', (s) => s.get(id) as IDBRequest<T | undefined>);
}

export async function idbPut<T extends { id: string } | { key: string }>(store: StoreName, value: T): Promise<void> {
  await tx(store, 'readwrite', (s) => s.put(value) as IDBRequest<IDBValidKey>);
}

export async function idbPutMany<T extends { id: string } | { key: string }>(store: StoreName, values: T[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const v of values) s.put(v);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export async function idbDelete(store: StoreName, id: string): Promise<void> {
  await tx(store, 'readwrite', (s) => s.delete(id) as IDBRequest<undefined>);
}

export async function kvGet<T>(key: string, fallback: T): Promise<T> {
  try {
    const row = await idbGet<{ key: string; value: T }>('kv', key);
    return row ? row.value : fallback;
  } catch {
    return fallback;
  }
}

export async function kvSet<T>(key: string, value: T): Promise<void> {
  await idbPut('kv', { key, value });
}

export const DEFAULT_SETTINGS: AppSettings = {
  currentPlotId: 'plot_flat_30mu',
  currentAircraftId: 'ac_t40',
  currentNozzleId: 'nz_t40_p180',
  currentRouteId: null,
  weather: { ...DEFAULT_WEATHER },
  spray: { ...DEFAULT_SPRAY },
  speedScale: 1,
  heatmapVisible: true,
};

export type { Plot, Aircraft, Route, JobRecord };

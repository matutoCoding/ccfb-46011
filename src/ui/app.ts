// 应用外壳：侧边导航 + 顶栏（引擎状态）+ 哈希路由 + 页面挂载/清理。
import { store } from '../state/store';
import { el } from './dom';
import { ICONS } from './icons';
import { mountPlotsPage } from './pages/plots-page';
import { mountAircraftPage } from './pages/aircraft-page';
import { mountRoutePage } from './pages/route-page';
import { mountSimPage } from './pages/sim-page';
import { mountAnalysisPage } from './pages/analysis-page';
import { mountRecordsPage } from './pages/records-page';

export type PageId = 'plots' | 'aircraft' | 'route' | 'sim' | 'analysis' | 'records';

export const NAV_ITEMS: { id: PageId; label: string; icon: keyof typeof ICONS; idx: string; title: string; crumb: string }[] = [
  { id: 'plots', label: '地块管理', icon: 'plots', idx: '01', title: '地块与要素', crumb: '边界 · 高程 · 敏感作物 · 水塘' },
  { id: 'aircraft', label: '机型喷头', icon: 'aircraft', idx: '02', title: '机型与喷头', crumb: '旋翼 · 载药 · 喷幅 · 粒径分布' },
  { id: 'route', label: '航线规划', icon: 'route', idx: '03', title: '航线规划', crumb: '弓字形 · 避障 · 转弯关喷' },
  { id: 'sim', label: '喷洒推演', icon: 'sim', idx: '04', title: '雾滴飘移三维推演', crumb: 'WebGPU Compute · 20 万雾滴' },
  { id: 'analysis', label: '沉积分析', icon: 'analysis', idx: '05', title: '沉积与漂移分析', crumb: '热图 · 覆盖率 · CV · 缓冲反推' },
  { id: 'records', label: '作业记录', icon: 'records', idx: '06', title: '作业记录与对比', crumb: 'IndexedDB · 天气参数 · 两次对比' },
];

export interface PageCtx {
  navigate: (p: PageId) => void;
}
export type PageCleanup = () => void;
export type PageMount = (root: HTMLElement, ctx: PageCtx) => PageCleanup | void;

const PAGE_MOUNTS: Record<PageId, PageMount> = {
  plots: mountPlotsPage,
  aircraft: mountAircraftPage,
  route: mountRoutePage,
  sim: mountSimPage,
  analysis: mountAnalysisPage,
  records: mountRecordsPage,
};

function parseHash(): PageId {
  const h = location.hash.replace(/^#\/?/, '').split('?')[0];
  return (NAV_ITEMS.some((n) => n.id === h) ? h : 'sim') as PageId;
}

export function startApp(): void {
  const app = document.getElementById('app')!;
  app.innerHTML = '';

  const nav = el('nav', { class: 'nav' });
  const navButtons = new Map<PageId, HTMLButtonElement>();
  for (const item of NAV_ITEMS) {
    const b = el('button', {
      class: 'nav-item',
      onClick: () => {
        if (parseHash() !== item.id) location.hash = `#/${item.id}`;
        else renderRoute();
      },
    },
      el('span', { class: 'nav-ico', html: ICONS[item.icon] }),
      el('span', { class: 'nav-label' }, item.label),
      el('span', { class: 'nav-idx' }, item.idx),
    ) as HTMLButtonElement;
    navButtons.set(item.id, b);
    nav.appendChild(b);
  }

  const enginePill = el('div', { class: 'engine-pill', id: 'engine-pill' },
    el('span', { class: 'engine-dot' }),
    el('span', { id: 'engine-pill-text' }, '引擎初始化…'),
  );
  store.subscribe(() => {
    const k = store.engineKind;
    enginePill.classList.toggle('webgpu', k === 'webgpu');
    enginePill.classList.toggle('cpu', k === 'cpu');
    const txt = document.getElementById('engine-pill-text');
    if (txt) txt.textContent = k === 'webgpu' ? 'WebGPU Compute' : k === 'cpu' ? 'CPU 兼容引擎' : '引擎初始化…';
  });

  const titleEl = el('div', {}, el('div', { class: 'topbar-title', id: 'topbar-title' }, ''), el('div', { class: 'topbar-crumb', id: 'topbar-crumb' }, ''));
  const topbar = el('header', { class: 'topbar' }, titleEl, el('div', { class: 'topbar-spacer' }), enginePill);

  const view = el('main', { class: 'view', id: 'view' });

  const sidebar = el('aside', { class: 'sidebar' },
    el('div', { class: 'brand' },
      el('div', { class: 'brand-logo', html: ICONS.droplet }),
      el('div', { class: 'brand-text' },
        el('div', { class: 'brand-name' }, '雾飘推演 DriftLab'),
        el('div', { class: 'brand-sub' }, '植保无人机雾滴飘移推演系统'),
      ),
    ),
    nav,
    el('div', { class: 'sidebar-foot' },
      'TypeScript + WebGPU Compute Shader\n雾滴受力 · 蒸发 · 沉降\n作业记录持久化于 IndexedDB',
    ),
  );
  // 侧栏脚注保留换行
  const foot = sidebar.querySelector('.sidebar-foot') as HTMLElement;
  foot.style.whiteSpace = 'pre-line';

  const mainCol = el('div', { class: 'main-col' }, topbar, view);
  const shell = el('div', { class: 'app-shell' }, sidebar, mainCol);
  app.appendChild(shell);

  let cleanup: PageCleanup | null = null;
  const ctx: PageCtx = {
    navigate: (p) => {
      location.hash = `#/${p}`;
    },
  };

  function renderRoute(): void {
    const page = parseHash();
    for (const [id, b] of navButtons) b.classList.toggle('active', id === page);
    const meta = NAV_ITEMS.find((n) => n.id === page)!;
    const t = document.getElementById('topbar-title');
    const c = document.getElementById('topbar-crumb');
    if (t) t.textContent = meta.title;
    if (c) c.textContent = meta.crumb;
    if (cleanup) {
      try { cleanup(); } catch (e) { console.error('页面清理失败', e); }
      cleanup = null;
    }
    view.className = page === 'sim' ? 'view flush' : 'view';
    view.innerHTML = '';
    try {
      const ret = PAGE_MOUNTS[page](view, ctx);
      cleanup = typeof ret === 'function' ? ret : null;
    } catch (e) {
      console.error('页面挂载失败', e);
      view.appendChild(el('div', { class: 'card card-pad' }, `页面加载失败：${(e as Error).message}`));
    }
    view.scrollTop = 0;
  }

  window.addEventListener('hashchange', renderRoute);
  renderRoute();
}

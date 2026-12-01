// 极简 DOM 构建工具与通用 UI 组件（无框架）。
export type Child = Node | string | number | null | undefined | false;

export interface Attrs {
  class?: string;
  className?: string;
  id?: string;
  html?: string;
  text?: string;
  title?: string;
  style?: string | Record<string, string>;
  attrs?: Record<string, string | number | boolean>;
  on?: Record<string, (e: any) => void>;
  dataset?: Record<string, string>;
  [key: string]: any;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  applyAttrs(node, attrs);
  appendChildren(node, children);
  return node;
}

export function svg(tag: string, attrs: Record<string, string | number> = {}, ...children: Child[]): SVGElement {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  appendChildren(node, children);
  return node as unknown as SVGElement;
}

function applyAttrs(node: HTMLElement, attrs: Attrs) {
  for (const [key, val] of Object.entries(attrs)) {
    if (val == null || val === false) continue;
    if (key === 'class' || key === 'className') node.className = String(val);
    else if (key === 'id') node.id = String(val);
    else if (key === 'text') node.textContent = String(val);
    else if (key === 'html') node.innerHTML = String(val);
    else if (key === 'style') {
      if (typeof val === 'string') node.setAttribute('style', val);
      else Object.assign(node.style, val);
    } else if (key === 'on' && typeof val === 'object') {
      for (const [ev, fn] of Object.entries(val)) node.addEventListener(ev, fn as EventListener);
    } else if (key === 'dataset') {
      for (const [k, v] of Object.entries(val as Record<string, string>)) node.dataset[k] = v;
    } else if (key === 'attrs' && typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (v !== false && v != null) node.setAttribute(k, String(v));
      }
    } else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val as EventListener);
    } else if (key === 'value') {
      (node as HTMLInputElement).value = String(val);
    } else if (key === 'checked') {
      (node as HTMLInputElement).checked = !!val;
    } else if (key === 'disabled') {
      (node as HTMLButtonElement).disabled = !!val;
    } else if (key === 'type' || key === 'placeholder' || key === 'min' || key === 'max' || key === 'step' || key === 'href' || key === 'download' || key === 'accept' || key === 'colspan' || key === 'rowspan') {
      node.setAttribute(key, String(val));
    } else {
      node.setAttribute(key, String(val));
    }
  }
}

function appendChildren(node: Node, children: Child[]) {
  for (const c of children) {
    if (c == null || c === false) continue;
    node.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(node: HTMLElement): void {
  node.innerHTML = '';
}

export function mount(parent: HTMLElement, ...children: Child[]): void {
  appendChildren(parent, children);
}

// ---------- Toast ----------
let toastRoot: HTMLElement | null = null;
export function toast(message: string, kind: 'info' | 'ok' | 'err' | 'warn' = 'info', timeout = 3200): void {
  if (!toastRoot) {
    toastRoot = el('div', { class: 'toast-root' });
    document.body.appendChild(toastRoot);
  }
  const t = el('div', { class: `toast toast-${kind}` }, message);
  toastRoot.appendChild(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 300);
  }, timeout);
}

// ---------- Modal ----------
export interface ModalHandle {
  close: () => void;
  body: HTMLElement;
}
export function modal(title: string, content: Child | HTMLElement, actions: { label: string; kind?: 'primary' | 'ghost' | 'danger'; onClick?: (h: ModalHandle) => void }[] = []): ModalHandle {
  const overlay = el('div', { class: 'modal-overlay' });
  const body = el('div', { class: 'modal-body' });
  const close = () => {
    overlay.classList.remove('show');
    setTimeout(() => overlay.remove(), 180);
  };
  const footer = el('div', { class: 'modal-footer' });
  for (const a of actions) {
    footer.appendChild(
      el('button', {
        class: `btn btn-${a.kind ?? 'ghost'}`,
        onClick: () => {
          if (a.onClick) a.onClick(handle);
          else close();
        },
      }, a.label),
    );
  }
  const handle: ModalHandle = { close, body };
  body.appendChild(el('div', { class: 'modal-head' }, el('h3', {}, title), el('button', { class: 'modal-x', onClick: close }, '✕')));
  if (content instanceof Node) body.appendChild(content);
  else body.appendChild(el('div', {}, content));
  body.appendChild(footer);
  overlay.appendChild(body);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('show'));
  return handle;
}

// ---------- 表单控件 ----------
export interface SliderHandle {
  root: HTMLElement;
  input: HTMLInputElement;
  valueLabel: HTMLElement;
  get: () => number;
  set: (v: number) => void;
}
export function slider(opts: {
  label: string; min: number; max: number; step?: number; value: number; unit?: string;
  onChange?: (v: number) => void; format?: (v: number) => string; accent?: string;
}): SliderHandle {
  const fmt = opts.format ?? ((v: number) => `${v}${opts.unit ? ' ' + opts.unit : ''}`);
  const valueLabel = el('span', { class: 'slider-value' }, fmt(opts.value));
  const input = el('input', {
    type: 'range', min: opts.min, max: opts.max, step: opts.step ?? 1, value: opts.value,
    class: 'slider-input',
    on: {
      input: () => {
        const v = Number(input.value);
        valueLabel.textContent = fmt(v);
        opts.onChange?.(v);
      },
    },
  }) as HTMLInputElement;
  const root = el('label', { class: 'slider-row' },
    el('div', { class: 'slider-head' }, el('span', { class: 'slider-label' }, opts.label), valueLabel),
    input,
  );
  return {
    root, input, valueLabel,
    get: () => Number(input.value),
    set: (v: number) => {
      input.value = String(v);
      valueLabel.textContent = fmt(v);
    },
  };
}

export function select<T extends string>(opts: {
  options: { value: T; label: string; sub?: string }[];
  value: T;
  onChange?: (v: T) => void;
  class?: string;
}): HTMLSelectElement {
  const s = el('select', { class: `select ${opts.class ?? ''}` }) as HTMLSelectElement;
  for (const o of opts.options) {
    const opt = el('option', { value: o.value }, o.label + (o.sub ? `（${o.sub}）` : '')) as HTMLOptionElement;
    if (o.value === opts.value) opt.selected = true;
    s.appendChild(opt);
  }
  s.addEventListener('change', () => opts.onChange?.(s.value as T));
  return s;
}

export function numberInput(opts: { label?: string; value: number; min?: number; max?: number; step?: number; unit?: string; onChange?: (v: number) => void }): HTMLElement {
  const input = el('input', {
    type: 'number', class: 'input num-input', value: opts.value,
    min: opts.min, max: opts.max, step: opts.step ?? 1,
    on: { change: () => opts.onChange?.(Number(input.value)) },
  }) as HTMLInputElement;
  const wrap = el('div', { class: 'num-field' }, input, opts.unit ? el('span', { class: 'num-unit' }, opts.unit) : null);
  return opts.label ? el('label', { class: 'num-row' }, el('span', {}, opts.label), wrap) : wrap;
}

export function btn(label: string, onClick: () => void, kind: 'primary' | 'ghost' | 'danger' | 'success' | 'warn' = 'ghost', icon?: string): HTMLButtonElement {
  return el('button', { class: `btn btn-${kind}`, onClick }, icon ? el('span', { class: 'btn-icon', html: icon }) : null, label) as HTMLButtonElement;
}

export function badge(text: string, tone: 'green' | 'red' | 'amber' | 'blue' | 'gray' | 'dark' = 'gray'): HTMLElement {
  return el('span', { class: `badge badge-${tone}` }, text);
}

export function statCard(label: string, value: string | number, sub?: string, tone: 'default' | 'good' | 'bad' | 'warn' = 'default', icon?: string): HTMLElement {
  return el('div', { class: `stat-card stat-${tone}` },
    el('div', { class: 'stat-top' }, icon ? el('span', { class: 'stat-icon', html: icon }) : null, el('span', { class: 'stat-label' }, label)),
    el('div', { class: 'stat-value' }, String(value)),
    sub ? el('div', { class: 'stat-sub' }, sub) : null,
  );
}

export function sectionTitle(title: string, right?: Child, hint?: string): HTMLElement {
  return el('div', { class: 'section-title' },
    el('div', { class: 'section-title-main' }, el('h2', {}, title), hint ? el('span', { class: 'section-hint' }, hint) : null),
    right ? el('div', { class: 'section-title-right' }, right) : null,
  );
}

export function emptyState(icon: string, title: string, desc: string, action?: Child): HTMLElement {
  return el('div', { class: 'empty-state' },
    el('div', { class: 'empty-icon', html: icon }),
    el('h3', {}, title),
    el('p', {}, desc),
    action ?? null,
  );
}

/** 下载 JSON 文件 */
export function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

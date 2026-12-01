// 页面 02：机型与喷头 —— 旋翼数/载药量/喷幅/下洗参数录入，喷头粒径直方图编辑与可视化。
import { store } from '../../state/store';
import { el, btn, badge, toast, modal, select, numberInput } from '../dom';
import { icon } from '../icons';
import { drawHistogram } from '../charts';
import { charDiameters, NOZZLE_PRESETS } from '../../core/nozzle';
import { uid } from '../../core/geo';
import { NOZZLE_TYPE_LABELS } from '../../core/labels';
import type { Aircraft, DropletDistribution } from '../../core/types';
import type { PageCtx, PageCleanup } from '../app';

export function mountAircraftPage(root: HTMLElement, _ctx: PageCtx): PageCleanup {
  let selectedId = store.getAircraft(store.settings.currentAircraftId)?.id ?? store.aircraft[0]?.id ?? '';

  root.innerHTML = '';
  root.appendChild(el('div', { class: 'page-head' },
    el('div', {},
      el('h1', {}, '机型与喷头'),
      el('div', { class: 'desc' }, '录入机型旋翼数、载药量、喷幅与下洗气流参数；每个喷头可编辑粒径分布直方图（µm），推演时按该分布确定性采样雾滴粒径。'),
    ),
    el('div', { class: 'actions' }, btn('新建机型', () => createAircraft(), 'primary', icon('plus'))),
  ));

  const layout = el('div', { class: 'grid grid--sidebar' });
  const listCol = el('div', { style: 'display:flex;flex-direction:column;gap:10px' });
  const editCol = el('div', { style: 'min-width:0' });
  layout.appendChild(listCol);
  layout.appendChild(editCol);
  root.appendChild(layout);

  function current(): Aircraft | undefined {
    return store.getAircraft(selectedId);
  }

  function renderList(): void {
    listCol.innerHTML = '';
    for (const ac of store.aircraft) {
      const active = ac.id === selectedId;
      const card = el('div', {
        class: 'record-card',
        style: active ? 'border-color:var(--accent);box-shadow:0 0 0 3px rgba(21,147,90,.16)' : '',
        onClick: () => { selectedId = ac.id; store.updateSettings({ currentAircraftId: ac.id, currentNozzleId: ac.nozzles[0]?.id ?? '' }); renderList(); renderEditor(); },
      },
        el('div', { class: 'rc-head' },
          el('div', { style: 'width:38px;height:38px;border-radius:10px;background:var(--accent-soft);color:var(--accent-strong);display:grid;place-items:center;flex:0 0 38px', html: icon('aircraft', 22) }),
          el('div', { style: 'flex:1;min-width:0' },
            el('div', { class: 'rc-title' }, ac.name),
            el('div', { class: 'rc-date' }, ac.manufacturer ?? '自定义机型'),
          ),
          active ? badge('当前', 'green') : null,
        ),
        el('div', { class: 'rc-meta' },
          badge(`${ac.rotorCount} 旋翼`, 'blue'),
          badge(`载药 ${ac.tankL}L`, 'gray'),
          badge(`喷幅 ${ac.swathM}m`, 'green'),
        ),
      );
      listCol.appendChild(card);
    }
  }

  function renderEditor(): void {
    editCol.innerHTML = '';
    const ac = current();
    if (!ac) {
      editCol.appendChild(el('div', { class: 'card card-pad' }, '请选择或新建机型。'));
      return;
    }

    const save = () => {
      if (ac.swathM <= 0 || ac.rotorCount < 1) { toast('旋翼数与喷幅必须为正数', 'err'); return; }
      store.saveAircraft(ac).then(() => toast(`机型“${ac.name}”已保存`, 'ok'));
    };

    const headCard = el('div', { class: 'card mb-16' },
      el('div', { class: 'card-head' }, el('h3', {}, '机型参数'), el('div', { class: 'spacer' }),
        btn('删除机型', () => deleteAircraft(ac), 'danger', icon('trash')),
        btn('保存机型', save, 'primary', icon('check'))),
      el('div', { class: 'card-body' },
        el('div', { class: 'form-grid-2' },
          textField('机型名称', ac.name, (v) => { ac.name = v; renderList(); }),
          textField('厂商/备注', ac.manufacturer ?? '', (v) => { ac.manufacturer = v; }),
          numField('旋翼数', ac.rotorCount, 1, 12, 1, '个', (v) => { ac.rotorCount = Math.round(v); }),
          numField('载药量', ac.tankL, 5, 200, 1, 'L', (v) => { ac.tankL = v; }),
          numField('额定喷幅', ac.swathM, 1, 30, 0.5, 'm', (v) => { ac.swathM = v; }),
          numField('常用作业速度', ac.speedMs, 0.5, 15, 0.1, 'm/s', (v) => { ac.speedMs = v; }),
          numField('飞行高度（相对冠层）', ac.heightM, 1, 12, 0.1, 'm', (v) => { ac.heightM = v; }),
          numField('旋翼布局半径', ac.rotorRadiusM, 0.4, 4, 0.05, 'm', (v) => { ac.rotorRadiusM = v; }),
          numField('下洗峰值风速', ac.downwashStrength, 2, 20, 0.5, 'm/s', (v) => { ac.downwashStrength = v; }),
          numField('下洗柱宽度', ac.downwashWidth, 0.3, 4, 0.05, 'm', (v) => { ac.downwashWidth = v; }),
          numField('喷头数量', ac.nozzleCount, 1, 40, 1, '个', (v) => { ac.nozzleCount = Math.round(v); }),
          el('div', { class: 'field' }, el('label', {}, '说明'), el('input', { class: 'input', value: ac.note ?? '', on: { input: (e) => { ac.note = (e.target as HTMLInputElement).value; } } })),
        ),
      ),
    );
    editCol.appendChild(headCard);

    // 喷头列表
    const nozzleCard = el('div', { class: 'card' },
      el('div', { class: 'card-head' },
        el('h3', {}, `喷头与粒径分布（${ac.nozzles.length}）`),
        el('div', { class: 'spacer' }),
        btn('+ 添加喷头', () => addNozzle(ac), 'primary', icon('plus')),
      ),
      el('div', { class: 'card-body', style: 'display:flex;flex-direction:column;gap:14px' }),
    );
    const body = nozzleCard.querySelector('.card-body') as HTMLElement;
    for (const nz of ac.nozzles) body.appendChild(nozzleEditor(ac, nz, () => renderEditor()));
    if (ac.nozzles.length === 0) body.appendChild(el('p', { class: 'muted' }, '该机型还没有喷头，点击“添加喷头”。'));
    editCol.appendChild(nozzleCard);
  }

  function textField(label: string, value: string, onInput: (v: string) => void): HTMLElement {
    return el('div', { class: 'field' }, el('label', {}, label),
      el('input', { class: 'input', value, on: { input: (e) => onInput((e.target as HTMLInputElement).value) } }));
  }
  function numField(label: string, value: number, min: number, max: number, step: number, unit: string, onChange: (v: number) => void): HTMLElement {
    const inp = el('input', { type: 'number', class: 'input', value, min, max, step, on: { change: (e) => onChange(Number((e.target as HTMLInputElement).value)) } }) as HTMLInputElement;
    return el('div', { class: 'field' }, el('label', {}, label), el('div', { class: 'num-field' }, inp, el('span', { class: 'num-unit' }, unit)));
  }

  function nozzleEditor(ac: Aircraft, nz: DropletDistribution, onChanged: () => void): HTMLElement {
    const canvas = el('canvas', { class: 'hist-canvas' }) as HTMLCanvasElement;
    const dBadges = el('div', { class: 'btn-row', style: 'margin:6px 0 10px' });
    const typeSel = select<string>({
      value: nz.nozzleType,
      options: Object.entries(NOZZLE_TYPE_LABELS).map(([v, l]) => ({ value: v, label: l })),
      onChange: (v) => { nz.nozzleType = v as DropletDistribution['nozzleType']; },
    });
    const flowInp = el('input', { type: 'number', class: 'input num-input', value: nz.flowLMin, step: 0.1, min: 0.1, on: { change: (e) => { nz.flowLMin = Number((e.target as HTMLInputElement).value); } } }) as HTMLInputElement;
    const nameInp = el('input', { class: 'input', value: nz.name, on: { input: (e) => { nz.name = (e.target as HTMLInputElement).value; } } }) as HTMLInputElement;

    const binWrap = el('div', {});
    const redraw = () => {
      const c = charDiameters(nz.bins);
      nz.d10Um = c.d10; nz.d50Um = c.d50; nz.d90Um = c.d90;
      dBadges.innerHTML = '';
      dBadges.appendChild(badge(`D10 ${c.d10}µm`, 'amber'));
      dBadges.appendChild(badge(`D50 ${c.d50}µm`, 'red'));
      dBadges.appendChild(badge(`D90 ${c.d90}µm`, 'purple' as any));
      requestAnimationFrame(() => drawHistogram(canvas, nz));
    };

    const renderBins = () => {
      binWrap.innerHTML = '';
      binWrap.appendChild(el('div', { class: 'bin-head' }, el('span', {}, '下限 µm'), el('span', {}, '上限 µm'), el('span', {}, '权重'), el('span', {})));
      nz.bins.forEach((b, i) => {
        const lo = el('input', { type: 'number', class: 'input', value: b.loUm, step: 5, min: 0, on: { change: (e) => { b.loUm = Number((e.target as HTMLInputElement).value); redraw(); } } }) as HTMLInputElement;
        const hi = el('input', { type: 'number', class: 'input', value: b.hiUm, step: 5, min: 0, on: { change: (e) => { b.hiUm = Number((e.target as HTMLInputElement).value); redraw(); } } }) as HTMLInputElement;
        const w = el('input', { type: 'number', class: 'input', value: b.weight, step: 0.02, min: 0, on: { change: (e) => { b.weight = Number((e.target as HTMLInputElement).value); redraw(); } } }) as HTMLInputElement;
        const del = el('button', { class: 'btn btn-sm btn-danger', title: '删除分箱', onClick: () => { nz.bins.splice(i, 1); renderBins(); redraw(); } }, icon('trash', 13));
        binWrap.appendChild(el('div', { class: 'bin-editor' }, lo, hi, w, del));
      });
      binWrap.appendChild(btn('+ 分箱', () => { nz.bins.push({ loUm: 200, hiUm: 300, weight: 0.05 }); renderBins(); redraw(); }, 'ghost', icon('plus')));
    };

    const presetBtns = el('div', { class: 'btn-row' });
    for (const p of NOZZLE_PRESETS) {
      presetBtns.appendChild(btn(p.label, () => {
        const preset = p.make();
        nz.bins = preset.bins.map((b) => ({ ...b }));
        nz.nozzleType = preset.nozzleType;
        nz.flowLMin = preset.flowLMin;
        typeSel.value = nz.nozzleType;
        flowInp.value = String(nz.flowLMin);
        renderBins(); redraw();
        toast('已应用粒径预设', 'ok');
      }, 'ghost', icon('layers', 14)));
    }

    const card = el('div', { class: 'card', style: 'box-shadow:none;background:var(--surface-2)' },
      el('div', { class: 'card-body', style: 'padding:14px' },
        el('div', { class: 'flex items-center gap-12 flex-wrap', style: 'margin-bottom:10px' },
          el('div', { style: 'flex:1;min-width:200px' }, nameInp),
          el('div', { style: 'width:150px' }, typeSel),
          el('div', { class: 'num-field' }, flowInp, el('span', { class: 'num-unit' }, 'L/min')),
          btn('删除喷头', () => {
            ac.nozzles = ac.nozzles.filter((n) => n.id !== nz.id);
            onChanged();
            toast('喷头已删除', 'warn');
          }, 'danger', icon('trash')),
        ),
        dBadges,
        canvas,
        el('div', { class: 'mt-12' }, binWrap),
        el('div', { class: 'mt-12' }, el('div', { class: 'small muted mb-8' }, '快速套用预设分布'), presetBtns),
      ),
    );
    renderBins();
    redraw();
    return card;
  }

  function addNozzle(ac: Aircraft): void {
    const preset = NOZZLE_PRESETS[0].make();
    preset.id = uid('nz');
    preset.name = `自定义喷头 ${ac.nozzles.length + 1}`;
    ac.nozzles.push(preset);
    renderEditor();
    toast('已添加喷头，可编辑粒径分箱', 'ok');
  }

  function createAircraft(): void {
    const ac: Aircraft = {
      id: uid('ac'), name: `新机型 ${store.aircraft.length + 1}`, manufacturer: '自定义',
      rotorCount: 4, tankL: 30, swathM: 6, speedMs: 4, heightM: 2.5,
      rotorRadiusM: 1.0, downwashStrength: 9, downwashWidth: 1.1, nozzleCount: 6,
      nozzles: [], note: '',
    };
    const preset = NOZZLE_PRESETS[0].make();
    preset.id = uid('nz');
    ac.nozzles.push(preset);
    store.aircraft.push(ac);
    void store.saveAircraft(ac);
    selectedId = ac.id;
    store.updateSettings({ currentAircraftId: ac.id, currentNozzleId: ac.nozzles[0].id });
    renderList();
    renderEditor();
    toast('新机型已创建', 'ok');
  }

  function deleteAircraft(ac: Aircraft): void {
    modal('删除机型', `确定删除“${ac.name}”及其 ${ac.nozzles.length} 个喷头配置吗？`, [
      { label: '取消' },
      { label: '删除', kind: 'danger', onClick: (h) => {
        h.close();
        store.deleteAircraft(ac.id).then(() => {
          toast('机型已删除', 'ok');
          selectedId = store.aircraft[0]?.id ?? '';
          store.updateSettings({ currentAircraftId: selectedId, currentNozzleId: store.aircraft[0]?.nozzles[0]?.id ?? '' });
          renderList(); renderEditor();
        });
      } },
    ]);
  }

  renderList();
  renderEditor();
  return () => { /* 无全局资源 */ };
}

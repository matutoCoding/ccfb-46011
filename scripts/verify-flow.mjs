// 端到端流程验证：sim 页点击“完整推演并分析”（真实 WebGPU 全任务）→ 存作业记录 →
// 刷新验证 IndexedDB 持久化 → 打开新记录分析页 → 实时调风无报错。
// 运行：node scripts/verify-flow.mjs
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dir, '..');
const shotDir = resolve(__dir, 'shots');
mkdirSync(shotDir, { recursive: true });
const chromePath = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
  .find((p) => existsSync(p));
const PORT = 5181;
const URL = `http://127.0.0.1:${PORT}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));

async function waitServer() {
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    try { if ((await fetch(URL)).ok) return; } catch { /* wait */ }
    await sleep(500);
  }
  throw new Error('vite 超时\n' + serverLog.slice(-1500));
}

const pageErrors = [];
let browser;
const report = { steps: [] };
function step(name, ok, extra) { report.steps.push({ name, ok, extra }); console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ' :: ' + extra : ''}`); }

try {
  await waitServer();
  browser = await puppeteer.launch({
    executablePath: chromePath, headless: 'new',
    args: ['--enable-unsafe-webgpu', '--no-sandbox', '--disable-dev-shm-usage', '--window-size=1600,1000'],
    defaultViewport: { width: 1600, height: 1000 },
  });
  const page = await browser.newPage();
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/WGSL|WebGPU|uncaptured/i.test(m.text())) pageErrors.push(m.text()); });

  await page.goto(`${URL}#/sim`, { waitUntil: 'domcontentloaded' });
  // 等 WebGPU 引擎就绪
  await page.waitForFunction(() => {
    const pill = document.getElementById('engine-pill-text')?.textContent || '';
    return pill.includes('WebGPU') && !!window.__driftlab;
  }, { timeout: 90000 });
  await sleep(2000);
  const hud0 = await page.evaluate(() => document.querySelector('.sim-hud')?.textContent.replace(/\s+/g, ' ').slice(0, 200));
  step('推演页 WebGPU 引擎就绪', true, hud0);
  await page.screenshot({ path: resolve(shotDir, 'flow-sim-ready.png') });

  // 点击完整推演
  const clickedBatch = await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('完整推演'));
    if (!b) return false;
    b.click();
    return true;
  });
  step('点击“完整推演并分析”', clickedBatch);
  // 等待结果操作出现
  await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent.includes('查看沉积分析')), { timeout: 240000 });
  await sleep(1500);
  const resultInfo = await page.evaluate(() => {
    const banner = document.querySelector('.alarm-banner h3')?.textContent || '';
    const log = document.getElementById('sim-log')?.textContent || '';
    return { banner, logTail: log.split('\n').slice(-4).join(' | ') };
  });
  step('完整推演完成并生成结果卡', true, resultInfo.banner);
  await page.screenshot({ path: resolve(shotDir, 'flow-batch-done.png') });

  // 存为作业记录（sim 结果卡）
  const clickedSave = await page.evaluate(() => {
    const b = [...document.querySelectorAll('#sim-result-box button')].find((x) => x.textContent.includes('存为作业记录'));
    if (!b) return false;
    b.click();
    return true;
  });
  await sleep(1800);
  const countAfterSave = await page.evaluate(() => window.__driftlab.store.records.length);
  step('保存作业记录到 IndexedDB', clickedSave && countAfterSave === 4, `records=${countAfterSave}`);

  // 刷新页面验证持久化
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.__driftlab, { timeout: 60000 });
  await sleep(5000);
  const countAfterReload = await page.evaluate(() => window.__driftlab.store.records.length);
  step('刷新后记录仍在（IndexedDB 持久化）', countAfterReload === 4, `records=${countAfterReload}`);

  // 打开最新记录的分析页
  const newest = await page.evaluate(() => window.__driftlab.records()[0]);
  await page.evaluate((id) => window.__driftlab.openRecord(id), newest.id);
  await page.waitForFunction(() => !!document.querySelector('.alarm-banner') && !!document.querySelector('.heatmap-frame canvas'), { timeout: 60000 });
  await sleep(3500);
  const analysisInfo = await page.evaluate(() => ({
    banner: document.querySelector('.alarm-banner h3')?.textContent || '',
    stats: [...document.querySelectorAll('.stat-value')].slice(0, 4).map((e) => e.textContent),
    zones: [...document.querySelectorAll('.card-body .flex strong')].map((e) => e.textContent).slice(0, 4),
    hasChart: !!document.querySelector('#drift-chart'),
  }));
  step('分析页渲染新记录（热图/指标/敏感区/曲线）', analysisInfo.hasChart && analysisInfo.stats.length === 4, JSON.stringify(analysisInfo));
  await page.screenshot({ path: resolve(shotDir, 'flow-analysis-live.png') });

  // 回到推演页实时调风
  await page.goto(`${URL}#/sim`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.getElementById('engine-pill-text')?.textContent || '').includes('WebGPU'), { timeout: 90000 });
  await sleep(3000);
  await page.evaluate(() => {
    const input = document.querySelector('.slider-input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, '8.5');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await sleep(1500);
  const windHud = await page.evaluate(() => document.querySelector('.sim-hud')?.textContent.replace(/\s+/g, ' '));
  step('实时调风滑块生效', /8\.5/.test(windHud || ''), windHud?.slice(0, 160));
  await page.screenshot({ path: resolve(shotDir, 'flow-wind85.png') });

  report.pageErrors = pageErrors;
  report.ok = report.steps.every((s) => s.ok) && pageErrors.length === 0;
  writeFileSync(resolve(shotDir, 'flow-report.json'), JSON.stringify(report, null, 2));
  console.log('\n页面错误:', pageErrors.length ? pageErrors.join('\n') : '(无)');
  console.log('FLOW', report.ok ? 'PASS' : 'FAIL');
} catch (e) {
  console.error('流程验证异常:', e);
  report.fatal = String(e && e.stack || e);
  writeFileSync(resolve(shotDir, 'flow-report.json'), JSON.stringify(report, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

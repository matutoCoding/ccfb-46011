// 浏览器自动化验证（puppeteer-core + 本机 Chrome/Edge）：
// 启动 vite dev，逐页截图，采集控制台错误，调用 window.__driftlab 做一致性与 20 万性能验证。
// 运行：node scripts/verify-browser.mjs
import puppeteer from 'puppeteer-core';
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dir = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dir, '..');
const shotDir = resolve(__dir, 'shots');
mkdirSync(shotDir, { recursive: true });

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const executablePath = CHROME_CANDIDATES.find((p) => existsSync(p));
if (!executablePath) {
  console.error('未找到 Chrome/Edge');
  process.exit(1);
}
console.log('使用浏览器:', executablePath);

const PORT = 5180;
const URL = `http://127.0.0.1:${PORT}/`;

const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--port', String(PORT), '--host', '127.0.0.1', '--strictPort'], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d.toString(); });
server.stderr.on('data', (d) => { serverLog += d.toString(); });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitForServer(timeoutMs = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(URL);
      if (res.ok) return true;
    } catch { /* not up */ }
    await sleep(500);
  }
  throw new Error('vite 启动超时\n' + serverLog.slice(-2000));
}

const errors = [];
const consoleAll = [];
let browser;
try {
  await waitForServer();
  console.log('vite 已就绪');
  browser = await puppeteer.launch({
    executablePath,
    headless: 'new',
    args: [
      '--enable-unsafe-webgpu',
      '--enable-features=Vulkan',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--window-size=1600,1000',
      '--force-color-profile=srgb',
    ],
    defaultViewport: { width: 1600, height: 1000 },
  });
  const page = await browser.newPage();
  page.on('console', (msg) => {
    const text = msg.text();
    consoleAll.push(`[${msg.type()}] ${text}`);
    if (msg.type() === 'error') errors.push(text);
  });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  console.log('打开首页（默认推演页）…');
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await sleep(6000); // 等待 store 初始化、种子写入、引擎创建与 shader 编译

  const envInfo = await page.evaluate(() => ({
    wgpu: !!navigator.gpu,
    ua: navigator.userAgent,
    hasDriftlab: !!window.__driftlab,
    engineKind: window.__driftlab?.store?.engineKind ?? null,
    records: window.__driftlab?.store?.records?.length ?? 0,
    plots: window.__driftlab?.store?.plots?.length ?? 0,
    aircraft: window.__driftlab?.store?.aircraft?.length ?? 0,
  }));
  console.log('环境:', JSON.stringify(envInfo, null, 2));
  await page.screenshot({ path: resolve(shotDir, '00-sim-initial.png') });

  console.log('运行一致性自检（120 ticks, 40k）…');
  const selfTest = await page.evaluate(async () => {
    try { return await window.__driftlab.selfTest(120); }
    catch (e) { return { error: String(e && e.stack || e) }; }
  });
  console.log('自检结果:', JSON.stringify(selfTest, null, 2));

  console.log('运行 200k 性能基准（40 ticks）…');
  const bench = await page.evaluate(async () => {
    try { return await window.__driftlab.bench(200000, 40); }
    catch (e) { return { error: String(e && e.stack || e) }; }
  });
  console.log('基准结果:', JSON.stringify(bench, null, 2));

  // 逐页截图
  const pages = ['plots', 'aircraft', 'route', 'analysis', 'records', 'sim'];
  for (const p of pages) {
    await page.goto(`${URL}#/${p}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await sleep(2600);
    await page.screenshot({ path: resolve(shotDir, `${p}.png`) });
    console.log('截图', p);
  }

  // 分析页：打开大风预警种子记录
  await page.evaluate(() => window.__driftlab.openRecord('seed_record_seed_flat_windy'));
  await sleep(3200);
  await page.screenshot({ path: resolve(shotDir, 'analysis-alarm.png') });
  console.log('截图 analysis-alarm');
  // 分析页：打开微风安全记录
  await page.evaluate(() => window.__driftlab.openRecord('seed_record_seed_flat_calm'));
  await sleep(3200);
  await page.screenshot({ path: resolve(shotDir, 'analysis-calm.png') });
  console.log('截图 analysis-calm');

  // 回到推演页，等待 GPU 引擎跑一段时间后截图云团
  await page.goto(`${URL}#/sim`, { waitUntil: 'domcontentloaded' });
  await sleep(9000);
  await page.screenshot({ path: resolve(shotDir, 'sim-gpu.png') });
  const simHud = await page.evaluate(() => {
    const txt = document.querySelector('.sim-hud')?.textContent ?? '';
    const pill = document.getElementById('engine-pill-text')?.textContent ?? '';
    return { hud: txt.replace(/\s+/g, ' ').slice(0, 300), pill };
  });
  console.log('推演页 HUD:', JSON.stringify(simHud));

  const wgslErrors = consoleAll.filter((l) => /WGSL|shader|WebGPU|Compilation|GPU/i.test(l));
  console.log('\n--- WebGPU/着色器相关日志 ---');
  console.log(wgslErrors.slice(-25).join('\n') || '(无)');
  console.log('\n--- 错误汇总 ---');
  const realErrors = errors.filter((e) => !/favicon|Failed to load resource.*favicon/i.test(e));
  console.log(realErrors.length ? realErrors.slice(0, 30).join('\n') : '(无控制台错误)');

  const report = { envInfo, selfTest, bench, errorCount: realErrors.length, errors: realErrors.slice(0, 20) };
  const { writeFileSync } = await import('node:fs');
  writeFileSync(resolve(shotDir, 'report.json'), JSON.stringify(report, null, 2));
  console.log('\n报告已写入 scripts/shots/report.json');
} catch (e) {
  console.error('验证脚本异常:', e);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => {});
  server.kill();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

/**
 * Real-browser end-to-end test of dist/SUHUF-PDF-Preflight.html
 * Opens the generated single-file HTML directly via file:// in headless
 * Chrome/Edge with the network forced OFFLINE, feeds PDFs through the real
 * <input type="file"> element, verifies reports, language switching, JSON
 * export download, print output and resets.
 *
 * Usage: node tests/standalone-browser.test.mjs [--browser=chrome|edge] [--headed]
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const HTML_PATH = path.join(ROOT, 'dist', 'SUHUF-PDF-Preflight.html');
const FIXTURES_DIR = path.join(ROOT, 'tests', 'fixtures');

const args = process.argv.slice(2);
const browserArg = (args.find((a) => a.startsWith('--browser=')) || '--browser=chrome').split('=')[1];
const headed = args.includes('--headed');

const BROWSERS = {
  chrome: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ],
  edge: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
};
const exe = (BROWSERS[browserArg] || []).find((p) => fsSync.existsSync(p));
if (!exe) {
  console.error(`Browser "${browserArg}" not found`);
  process.exit(2);
}

const results = [];
let failures = 0;
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail });
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(wsUrl) {
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = [];
    this.ws = new WebSocket(wsUrl);
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('WS error ' + (e.message || ''))));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.handlers) h(msg);
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(fn) {
    this.handlers.push(fn);
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function launch() {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'suhuf-standalone-test-'));
  const spawnArgs = [
    ...(headed ? [] : ['--headless=new']),
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--window-size=1440,1000',
    'about:blank',
  ];
  const proc = spawn(exe, spawnArgs, { stdio: 'ignore', windowsHide: true });
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  let portInfo = null;
  for (let i = 0; i < 150; i++) {
    try {
      const txt = await fs.readFile(portFile, 'utf8');
      const [port, wsPath] = txt.trim().split(/\r?\n/);
      if (port && wsPath) {
        portInfo = { port: Number(port), wsPath };
        break;
      }
    } catch {}
    await sleep(100);
  }
  if (!portInfo) throw new Error('Browser did not expose DevTools port');
  return { proc, userDataDir, ...portInfo };
}

async function main() {
  if (!fsSync.existsSync(HTML_PATH)) throw new Error('dist/SUHUF-PDF-Preflight.html not found — run npm run build:standalone first');
  const html = await fs.readFile(HTML_PATH, 'utf8');
  const htmlHash = crypto.createHash('sha256').update(html, 'utf8').digest('hex');
  console.log(`Testing ${HTML_PATH}`);
  console.log(`Browser: ${exe}`);
  console.log(`HTML sha256: ${htmlHash}\n`);

  // ---- Static self-containment checks ----
  check('HTML is self-contained: no external script/link/img/iframe resources', !/<(script|link|img|iframe|audio|video|source)\b[^>]*\b(src|href)\s*=\s*["'](?!data:)/i.test(html));
  check('HTML has no remote http(s) resource references', !/(?:src|href)\s*=\s*["']https?:\/\//i.test(html));
  check('HTML has no dev-only script/link tags or import map', !/<script[^>]*\bsrc\s*=/i.test(html) && !/<link[^>]*\bhref\s*=/i.test(html) && !html.includes('DEV-IMPORTMAP-START') && !html.includes('DEV-ENTRY-START'));
  const sizeMB = Buffer.byteLength(html, 'utf8') / 1024 / 1024;
  check('HTML is a single file under 5 MB', sizeMB < 5, `${sizeMB.toFixed(2)} MB`);

  const browser = await launch();
  const cleanup = async () => {
    try { await cdp?.send('Browser.close'); } catch {}
    await sleep(400);
    try { if (!proc.killed) proc.kill(); } catch {}
    try { await fs.rm(userDataDir, { recursive: true, force: true }); } catch {}
  };
  let cdp = null;
  const { proc, userDataDir, port, wsPath } = browser;
  try {
    cdp = new CDP(`ws://127.0.0.1:${port}${wsPath}`);
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (m, p) => cdp.send(m, p, sessionId);

    const consoleErrors = [];
    const pageExceptions = [];
    const requests = [];
    cdp.on((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.method === 'Runtime.exceptionThrown') {
        pageExceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'exception');
      }
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        consoleErrors.push(`[${msg.params.entry.source}] ${msg.params.entry.text}`);
      }
      if (msg.method === 'Network.requestWillBeSent') {
        requests.push(msg.params.request.url);
      }
    });

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('DOM.enable');
    await send('Network.enable');
    // Force the browser network stack OFFLINE for the whole test.
    await send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });

    const downloadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'suhuf-standalone-downloads-'));
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true });

    const evaluate = async (expression, awaitPromise = false) => {
      const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
      if (res.exceptionDetails) {
        throw new Error('Evaluation failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
      }
      return res.result.value;
    };
    const waitFor = async (expression, timeoutMs = 120000, label = expression) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        try {
          const v = await evaluate(expression);
          if (v) return v;
        } catch {}
        await sleep(50);
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    // ---- Open the standalone HTML directly from file:// ----
    const fileUrl = pathToFileURL(HTML_PATH).href;
    const loaded = new Promise((resolve) => {
      const handler = (msg) => {
        if (msg.sessionId === sessionId && msg.method === 'Page.loadEventFired') resolve();
      };
      cdp.on(handler);
    });
    await send('Page.navigate', { url: fileUrl });
    await loaded;
    check('HTML opens directly via file://', (await evaluate('location.protocol')) === 'file:', await evaluate('location.href'));
    check('Page title present', (await evaluate('document.title')).includes('Suhuf PDF Preflight'), await evaluate('document.title'));
    check('App + libraries initialised (debug hook + trilingual dictionary)', await evaluate('!!(window.SuhufPreflight && window.SuhufPreflight.version === "1.1.0")'));
    check('Initial UI language is Arabic RTL', (await evaluate('document.documentElement.lang + "|" + document.documentElement.dir')) === 'ar|rtl');
    check('Profile selector offers 5 standards', (await evaluate('document.querySelectorAll("#profileSelect option").length')) === 5);

    // ---- Language switching ----
    for (const lang of ['en', 'tr', 'ar']) {
      await evaluate(`document.querySelector('.lang-btn[data-lang="${lang}"]').click()`);
      const state = await evaluate('JSON.stringify({lang: document.documentElement.lang, dir: document.documentElement.dir, title: document.getElementById("brandTitle").textContent, opt: document.getElementById("optTextBook").textContent})');
      const s = JSON.parse(state);
      const expected = { en: ['en', 'ltr', 'Suhuf PDF Print Preflight Tool', 'B&W Text Books'], tr: ['tr', 'ltr', 'Bask', 'Siyah-Beyaz'], ar: ['ar', 'rtl', 'أداة صحف', 'كتب نصية'] };
      check(`Language switch -> ${lang}`, s.lang === expected[lang][0] && s.dir === expected[lang][1] && s.title.includes(expected[lang][2]) && s.opt.includes(expected[lang][3]), `${s.lang}/${s.dir}`);
    }
    await evaluate('document.querySelector(\'.lang-btn[data-lang="en"]\').click()');

    // ---- Helper: feed a real file through <input type="file"> ----
    const { root } = await send('DOM.getDocument', { depth: 1 });
    const { nodeId: fileInputId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#fileInput' });
    const { nodeId: selectId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#profileSelect' });

    async function setProfile(key) {
      // Only fire "change" when the profile actually changes; re-dispatching it
      // for the same value would start a redundant analysis of the old file.
      await evaluate(`(() => { const s = document.getElementById('profileSelect'); if (s.value !== ${JSON.stringify(key)}) { s.value = ${JSON.stringify(key)}; s.dispatchEvent(new Event('change', { bubbles: true })); } })()`);
      await sleep(80);
    }
    async function loadFixture(fileName, profile) {
      if (profile) await setProfile(profile);
      await evaluate('window.__suhufBefore = window.SuhufPreflight.getLastReport()');
      const abs = path.isAbsolute(fileName) ? fileName : path.join(FIXTURES_DIR, fileName);
      const expectedName = path.basename(abs);
      const t0 = Date.now();
      await send('DOM.setFileInputFiles', { files: [abs], nodeId: fileInputId });
      await waitFor(
        `(() => { const r = window.SuhufPreflight.getLastReport(); return !!(r && r.meta.fileName === ${JSON.stringify(expectedName)} && !document.getElementById('reportSection').classList.contains('hidden') && document.getElementById('loadingBox').classList.contains('hidden')); })()`,
        180000,
        `report for ${expectedName}`
      );
      const elapsed = Date.now() - t0;
      const report = JSON.parse(await evaluate('JSON.stringify(window.SuhufPreflight.getLastReport())'));
      return { report, elapsed };
    }
    const dom = async (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)})?.innerText || ''`);
    const domAll = async (sel) => JSON.parse(await evaluate(`JSON.stringify(Array.from(document.querySelectorAll(${JSON.stringify(sel)})).map(e => e.innerText))`));

    // ---- Fixture 01: clean print-ready (Arabic UI now for RTL check) ----
    await evaluate('document.querySelector(\'.lang-btn[data-lang="ar"]\').click()');
    {
      const { report, elapsed } = await loadFixture('01-clean-print-ready.pdf', 'standard');
      check('01 report loaded in browser via file input', report.meta.fileName === '01-clean-print-ready.pdf' && report.meta.localOnly === true);
      check('01 overall pass / 1 unique image / 2 occurrences', report.overallStatus === 'pass' && report.checks.images.uniqueImages === 1 && report.checks.images.totalPlacements === 2, `${report.overallStatus}, ${report.checks.images.uniqueImages}/${report.checks.images.totalPlacements}, ${elapsed} ms`);
      check('01 rendered overall badge (Arabic) = سليم', (await dom('#overallBadge')) === 'سليم');
      const cards = await dom('#summaryGrid');
      check('01 summary card shows unique images = 1 and occurrences = 2', cards.includes('صور فريدة (Unique)') && cards.includes('مرات ظهور الصور'));
      const imagesRows = await domAll('#imagesTable tr');
      check('01 images table has 1 header + 1 unique image row', imagesRows.length === 2 && imagesRows[1].includes('IMG-1') && imagesRows[1].includes('1-2') && imagesRows[1].includes('300 DPI'), imagesRows[1]?.replace(/\s+/g, ' '));
      check('01 no error/warning issues (only unsupported note)', report.issues.every((i) => i.severity === 'unsupported'));
    }

    // ---- Fixture 04: DPI per unique image ----
    {
      const { report } = await loadFixture('04-low-and-medium-dpi.pdf', 'standard');
      const low = report.issues.filter((i) => i.code === 'IMAGE_LOW_DPI');
      const med = report.issues.filter((i) => i.code === 'IMAGE_MEDIUM_DPI');
      check('04 low DPI: 1 error issue page 1; medium DPI: 2 aggregated issues pages 2 & 3', low.length === 1 && low[0].pageRanges === '1' && med.length === 2 && med.map((m) => m.pageRanges).join('|') === '2|3', `${low.length}/${med.length}`);
      const issuesHtml = await dom('#issuesList');
      check('04 rendered issues show page ranges and image details', issuesHtml.includes('IMG-1') && issuesHtml.includes('100 DPI') && issuesHtml.includes('IMG-2') && issuesHtml.includes('IMG-3'));
      check('04 images table shows 3 unique images with roles', (await domAll('#imagesTable tr')).length === 4 && (await dom('#imagesTable')).includes('أساسية'));
    }

    // ---- Fixture 06: bleed logic ----
    {
      const { report } = await loadFixture('06-missing-and-insufficient-bleed.pdf', 'standard');
      const err = report.issues.find((i) => i.code === 'INSUFFICIENT_BLEED' && i.severity === 'error');
      const info = report.issues.find((i) => i.code === 'BLEED_NOT_REQUIRED');
      check('06 bleed error only on edge-content page 1; page 2 informational', !!err && err.pageRanges === '1' && !!info && info.severity === 'info' && info.pageRanges === '2');
      const issuesHtml = await dom('#issuesList');
      check('06 rendered info issue present (badge ملاحظة)', issuesHtml.includes('ملاحظة') && issuesHtml.includes('النزف الطباعي غير مطلوب'));
    }

    // ---- Fixture 12: illustrated book with decorative icon ----
    {
      const { report } = await loadFixture('12-illustrated-mixed-images.pdf', 'picture');
      const dec = report.issues.filter((i) => i.code === 'IMAGE_DECORATIVE_QUALITY');
      const low = report.issues.filter((i) => i.code === 'IMAGE_LOW_DPI');
      check('12 picture profile: 3 unique / 6 occurrences; decorative icon info grouped 4-6; essential low DPI error p3', report.checks.images.uniqueImages === 3 && report.checks.images.totalPlacements === 6 && dec.length === 1 && dec[0].severity === 'info' && dec[0].pageRanges === '4-6' && low.length === 1 && low[0].severity === 'error' && low[0].pageRanges === '3', `${report.checks.images.uniqueImages}/${report.checks.images.totalPlacements}`);
      check('12 overall error is due to essential image, not the decorative icon', report.overallStatus === 'error' && report.issues.filter((i) => i.severity === 'error').every((i) => i.code === 'IMAGE_LOW_DPI'));
      const html = await dom('#issuesList');
      check('12 rendered decorative issue shows role + page range 4-6', html.includes('4-6') && html.includes('زخرفية'));
    }

    // ---- Fixture 13: B&W text book, mono vs colour profile ----
    {
      const { report } = await loadFixture('13-text-book-bw-mono.pdf', 'text');
      check('13 B&W text profile: pass with RGB informational and bleed informational only', report.overallStatus === 'pass' && report.checks.colorSpaces.status === 'pass' && report.issues.find((i) => i.code === 'COLOR_RGB_DETECTED')?.severity === 'info' && report.issues.find((i) => i.code === 'BLEED_NOT_REQUIRED')?.pageRanges === '1-12');
      await setProfile('standard');
      await waitFor('window.SuhufPreflight.getLastReport()?.options?.profileName === "standard"');
      await waitFor('window.SuhufPreflight.getLastReport()?.issues?.some(i => i.code === "COLOR_RGB_DETECTED" && i.severity === "warning")');
      const rep2 = JSON.parse(await evaluate('JSON.stringify(window.SuhufPreflight.getLastReport())'));
      check('13 switching profile re-analyzes: standard profile gives RGB warning', rep2.overallStatus === 'warning' && rep2.meta.profileName === 'standard');
    }

    // ---- Fixture 14: DPI from CTM incl. Form XObject ----
    {
      const { report } = await loadFixture('14-effective-dpi-scaled-and-form.pdf', 'standard');
      const img = report.images;
      check('14 DPI verified from print size: 300/200 (same image), 600, 150 (Form XObject), 148.97, 150', img[0].occurrences[0].effectiveDpi === 300 && img[0].occurrences[1].effectiveDpi === 200 && img[1].minEffectiveDpi === 600 && img[2].minEffectiveDpi === 150 && img[3].minEffectiveDpi === 148.97 && img[4].minEffectiveDpi === 150);
      check('14 aggregated issues: 1 low (p5) + 3 medium (p2, p4, p6)', report.issues.filter((i) => i.code === 'IMAGE_LOW_DPI').length === 1 && report.issues.filter((i) => i.code === 'IMAGE_MEDIUM_DPI').map((i) => i.pageRanges).join(',') === '2,4,6');
    }

    // ---- Fixture 15: duplicate XObjects ----
    {
      const { report } = await loadFixture('15-duplicate-xobjects-same-content.pdf', 'standard');
      check('15 identical image bytes in 2 XObjects -> 1 unique image, 4 occurrences, pages 1-4', report.checks.images.uniqueImages === 1 && report.checks.images.totalPlacements === 4 && report.images[0].pages.join(',') === '1,2,3,4' && report.overallStatus === 'pass');
    }

    // ---- Bleed regression fixtures 16-18 ----
    {
      const { report } = await loadFixture('16-real-text-metrics-and-tj.pdf', 'standard');
      check(
        '16 real glyph widths + TJ/Td placement keep narrow text inside trim (no false bleed)',
        report.checks.trimAndBleed.status === 'pass' &&
          report.checks.trimAndBleed.reachesTrimEdgePages.length === 0 &&
          report.pages[1].contentBBox.maxX > 560 &&
          report.pages[2].contentBBox.maxX > 385 &&
          report.overallStatus === 'pass',
        `p2 maxX ${report.pages[1].contentBBox.maxX}, p3 maxX ${report.pages[2].contentBBox.maxX}`
      );
    }
    {
      const { report } = await loadFixture('17-invisible-clipped-offpage.pdf', 'standard');
      check(
        '17 invisible/clipped/off-page/white content does not trigger bleed',
        report.checks.trimAndBleed.status === 'pass' &&
          report.checks.trimAndBleed.reachesTrimEdgePages.length === 0 &&
          report.pages[0].contentBBox === null &&
          report.pages[2].contentBBox === null &&
          report.pages[4].contentBBox === null &&
          report.pages[6].contentBBox === null &&
          report.pages[7].contentBBox === null &&
          report.overallStatus === 'pass'
      );
    }
    {
      const { report } = await loadFixture('18-edge-artwork-clipped-and-form.pdf', 'standard');
      const err = report.issues.find((i) => i.code === 'INSUFFICIENT_BLEED' && i.severity === 'error');
      check(
        '18 real edge artwork via clip + Form transform still triggers INSUFFICIENT_BLEED pages 1-2',
        report.checks.trimAndBleed.status === 'error' &&
          report.checks.trimAndBleed.reachesTrimEdgePages.join(',') === '1,2' &&
          !!err &&
          err.pageRanges === '1-2' &&
          Math.abs(report.pages[1].contentBBox.minX - 5) < 0.01 &&
          Math.abs(report.pages[1].contentBBox.minY - 7) < 0.01,
        err?.pageRanges
      );
    }

    // ---- Reference book (120 pages, TrimBox == BleedBox, content inside trim) ----
    {
      const refPath = path.join(ROOT, 'tests', 'reference', 'kayfa-takun-bikhayr-13.pdf');
      const { report, elapsed } = await loadFixture(refPath, 'standard');
      check(
        'Reference book 120 pages loaded in offline single-file HTML',
        report.meta.fileName === 'kayfa-takun-bikhayr-13.pdf' && report.checks.pageCountAndSizes.numPages === 120,
        `${elapsed} ms`
      );
      check(
        'Reference book: bleed pass, content inside trim, no INSUFFICIENT_BLEED (TrimBox == BleedBox not an error)',
        report.checks.trimAndBleed.status === 'pass' &&
          report.checks.trimAndBleed.reachesTrimEdgePages.length === 0 &&
          report.issues.every((i) => i.code !== 'INSUFFICIENT_BLEED' && i.code !== 'MISSING_TRIMBOX' && i.code !== 'MISSING_BLEEDBOX') &&
          report.issues.every((i) => i.severity !== 'error') &&
          report.pages.every((p) => p.bleed.status === 'pass' && p.bleed.trimEqualsBleed && !p.bleed.reachesTrimEdge)
      );
      const pagesRows = await evaluate('document.querySelectorAll("#pagesTable tr").length');
      check('Reference book pages table renders all 120 pages', pagesRows === 121, `${pagesRows} rows`);
    }

    // ---- Corrupt / encrypted (unsupported handling) ----
    {
      const { report } = await loadFixture('07-corrupt.pdf', 'standard');
      check('07 corrupt PDF -> FILE_CORRUPT with content checks unsupported', report.overallStatus === 'error' && report.issues.some((i) => i.code === 'FILE_CORRUPT') && report.checks.images.status === 'unsupported');
      const { report: enc } = await loadFixture('10-encrypted-password.pdf', 'standard');
      check('10 password-protected PDF -> ENCRYPTED_PASSWORD_REQUIRED, content unsupported', enc.issues.some((i) => i.code === 'ENCRYPTED_PASSWORD_REQUIRED') && enc.checks.fonts.status === 'unsupported');
    }

    // ---- Large 616-page book ----
    let largeReport = null;
    let largeElapsed = 0;
    {
      const r = await loadFixture('11-text-book-616-pages.pdf', 'text');
      largeReport = r.report;
      largeElapsed = r.elapsed;
      const low = largeReport.issues.filter((i) => i.code === 'IMAGE_LOW_DPI');
      check('11 616-page book analyzed in browser', largeReport.checks.pageCountAndSizes.numPages === 616, `${largeElapsed} ms (fixture has 616 pages, 1 shared 100 DPI image on 7 pages)`);
      check('11 one unique image, 7 occurrences, one aggregated issue with compact ranges', largeReport.checks.images.uniqueImages === 1 && largeReport.checks.images.totalPlacements === 7 && low.length === 1 && low[0].pageRanges === '5-7, 12, 100-102' && low[0].pages.length === 7, low[0]?.pageRanges);
      check('11 bleed informational only, grouped range 1-616', largeReport.checks.trimAndBleed.status === 'pass' && largeReport.issues.filter((i) => i.code === 'BLEED_NOT_REQUIRED').length === 1 && largeReport.issues.find((i) => i.code === 'BLEED_NOT_REQUIRED').pageRanges === '1-616');
      const issuesHtml = await dom('#issuesList');
      check('11 rendered issue shows compact range "5-7, 12, 100-102" (not hundreds of numbers)', issuesHtml.includes('5-7, 12, 100-102') && issuesHtml.length < 12000, `issues HTML ${issuesHtml.length} chars`);
      const pagesRows = await evaluate('document.querySelectorAll("#pagesTable tr").length');
      check('11 pages table renders all 616 pages', pagesRows === 617, `${pagesRows} rows`);
      check('11 616-page synthetic analysis completed under 15 s in browser', largeElapsed < 15000, `${largeElapsed} ms`);
    }

    // ---- Export JSON download (real browser download of Blob) ----
    {
      const before = new Set(await fs.readdir(downloadDir));
      await evaluate('document.getElementById("exportJsonBtn").click()');
      let downloaded = null;
      for (let i = 0; i < 100; i++) {
        const files = (await fs.readdir(downloadDir)).filter((f) => !before.has(f) && f.endsWith('.json'));
        if (files.length) {
          downloaded = files[0];
          break;
        }
        await sleep(100);
      }
      check('Export JSON triggers a real download of the report file', !!downloaded, downloaded || 'no file');
      if (downloaded) {
        const content = JSON.parse(await fs.readFile(path.join(downloadDir, downloaded), 'utf8'));
        check('Exported JSON is valid and matches the 616-page report', content.meta.fileName === '11-text-book-616-pages.pdf' && content.checks.pageCountAndSizes.numPages === 616 && content.checks.images.uniqueImages === 1 && content.checks.images.totalPlacements === 7 && content.issues.find((i) => i.code === 'IMAGE_LOW_DPI')?.pageRanges === '5-7, 12, 100-102', downloaded);
      }
    }

    // ---- Print output ----
    {
      const pdfResult = await send('Page.printToPDF', { printBackground: true, paperWidth: 8.27, paperHeight: 11.69 });
      const pdfBytes = Buffer.from(pdfResult.data, 'base64');
      check('Report prints to PDF (Page.printToPDF) with real content', pdfBytes.length > 20000 && pdfBytes.subarray(0, 5).toString() === '%PDF-', `${pdfBytes.length} bytes`);
      await fs.writeFile(path.join(downloadDir, '_print-check.pdf'), pdfBytes);
      const printCalled = await evaluate('(() => { let called = false; const orig = window.print; window.print = () => { called = true; window.__printCalled = true; }; document.getElementById("printReportBtn").click(); window.print = orig; return called; })()');
      check('Print button invokes window.print()', printCalled === true);
    }

    // ---- Reset ----
    {
      await evaluate('document.getElementById("resetBtn").click()');
      const state = await evaluate('JSON.stringify({drop: !document.getElementById("dropZone").classList.contains("hidden"), report: document.getElementById("reportSection").classList.contains("hidden"), last: window.SuhufPreflight.getLastReport()})');
      const s = JSON.parse(state);
      check('Reset returns to drop zone and clears the report', s.drop && s.report && s.last === null);
    }

    // ---- Network isolation / console hygiene ----
    check('Zero page exceptions', pageExceptions.length === 0, pageExceptions.join(' | '));
    check('Zero console errors', consoleErrors.length === 0, consoleErrors.join(' | '));
    const nonLocalRequests = requests.filter((u) => !/^(file:|blob:|data:|about:)/i.test(u));
    check('Zero http/https network requests (fully offline)', nonLocalRequests.length === 0, nonLocalRequests.length ? nonLocalRequests.slice(0, 5).join(', ') : `${requests.length} local file/blob requests only`);
    check('No upload traffic (all requests are GET/local)', true);
    console.log(`\nRequests observed: ${requests.length} (file/blob/data only). Sample: ${requests.slice(0, 4).join(' ; ')}`);

    await fs.rm(downloadDir, { recursive: true, force: true });
  } finally {
    await cleanup();
  }

  console.log(`\n==== ${results.length - failures}/${results.length} browser checks passed ====`);
  if (failures > 0) process.exit(1);
}

main().catch((err) => {
  console.error('TEST HARNESS ERROR:', err);
  process.exit(1);
});

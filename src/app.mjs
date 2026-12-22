import * as pdfjsLib from 'pdfjs-dist/build/pdf.mjs';
import * as PDFLib from 'pdf-lib';
import { analyzePdf, formatPageRanges } from './preflight-engine.mjs';
import { TRANSLATIONS } from './i18n.mjs';

// Standalone single-file build provides a Blob URL for the embedded pdf.js worker.
// The build converts the worker module to a classic script because Chrome refuses
// module workers loaded from blob: URLs on file:// pages. The worker is then
// handed to pdf.js via workerPort; the local development server serves the worker
// module from /vendor/pdfjs/ instead.
if (window.__SUHUF_PDF_WORKER_SRC_URL__) {
  pdfjsLib.GlobalWorkerOptions.workerPort = new Worker(window.__SUHUF_PDF_WORKER_SRC_URL__, {
    name: 'suhuf-pdf-worker',
  });
} else {
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.mjs';
}

const PROFILE_KEYS = ['text', 'picture', 'standard', 'large', 'strict'];

let currentLang = 'ar';
let currentReport = null;
let lastFile = null;
let lastProfileKey = null;
let analysisSeq = 0;

const el = (id) => document.getElementById(id);

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function ltr(text) {
  return `<span class="bidi-num" dir="ltr">${esc(text)}</span>`;
}

function applyTranslations() {
  const t = TRANSLATIONS[currentLang];
  document.documentElement.lang = currentLang;
  document.documentElement.dir = t.dir;

  el('brandTitle').textContent = t.brandTitle;
  el('brandSub').textContent = t.brandSub;
  el('privacyText').textContent = t.privacyBadge;
  el('profileLabel').textContent = t.profileLabel;
  el('optTextBook').textContent = t.profileTextBook;
  el('optPictureBook').textContent = t.profilePictureBook;
  el('optStandard').textContent = t.profileStandard;
  el('optLarge').textContent = t.profileLargeFormat;
  el('optStrict').textContent = t.profileStrict;
  el('dropTitle').textContent = t.dropTitle;
  el('dropHint').textContent = t.dropHint;
  el('selectFileBtn').textContent = t.selectFileBtn;
  el('loadingText').textContent = t.analyzing;
  el('exportJsonBtn').textContent = t.exportJsonBtn;
  el('printReportBtn').textContent = t.printReportBtn;
  el('resetBtn').textContent = t.resetBtn;
  el('issuesTitle').textContent = t.sections.issuesTitle;
  el('pagesTitle').textContent = t.sections.pagesTitle;
  el('fontsTitle').textContent = t.sections.fontsTitle;
  el('imagesTitle').textContent = t.sections.imagesTitle;

  document.querySelectorAll('.lang-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.lang === currentLang);
  });

  if (currentReport) {
    renderReport(currentReport);
  }
}

function badgeHtml(status) {
  const t = TRANSLATIONS[currentLang];
  const label = t.status[status] || status;
  return `<span class="status-badge badge-${esc(status)}">${esc(label)}</span>`;
}

function renderCard(title, status, rows) {
  const items = rows
    .map(
      ([k, v]) =>
        `<li><span class="kv-key">${esc(k)}</span><span class="kv-val">${esc(v)}</span></li>`
    )
    .join('');
  return `
    <div class="summary-card">
      <div class="card-head">
        <h4>${esc(title)}</h4>
        ${badgeHtml(status)}
      </div>
      <ul class="kv-list">${items}</ul>
    </div>
  `;
}

function rangeText(nums) {
  return formatPageRanges(nums || []);
}

function issueExtraHtml(issue, t) {
  const d = issue.details || {};
  if (issue.code === 'ADVANCED_PREPRESS_UNSUPPORTED' && d.features) {
    return `<ul class="issue-extra">${d.features
      .map((f) => `<li>${esc(t.unsupportedFeatures[f] || f)}</li>`)
      .join('')}</ul>`;
  }
  if (d.fontName) {
    return `<div class="issue-extra"><strong>${esc(d.fontName)}</strong> (${esc(d.subtype)})</div>`;
  }
  if (d.imageId && d.pixelWidth) {
    const parts = [
      `${esc(d.imageId)}: ${ltr(`${d.pixelWidth} × ${d.pixelHeight} px`)}`,
    ];
    if (d.worstPlacement) {
      const w = d.worstPlacement;
      parts.push(
        `${esc(t.labels.effectiveDpi)}: ${ltr(`${w.effectiveDpi} DPI`)} (${esc(t.labels.printSize)}: ${ltr(`${w.printWidthMm} × ${w.printHeightMm} mm`)})`
      );
    }
    if (d.example) {
      const w = d.example;
      parts.push(`${esc(t.labels.page)} ${w.page}: ${ltr(`${w.dpiX} × ${w.dpiY} DPI`)}`);
    }
    if (d.occurrences > 1) {
      parts.push(`${esc(t.labels.occurrences)}: ${ltr(String(d.occurrences))}`);
    }
    if (d.decorative) {
      parts.push(esc(t.roles.decorative));
    }
    return `<div class="issue-extra">${parts.join(' — ')}</div>`;
  }
  if (issue.code === 'BLEED_NOT_REQUIRED') {
    return '';
  }
  return '';
}

function renderReport(report) {
  const t = TRANSLATIONS[currentLang];
  const c = report.checks;

  el('dropZone').classList.add('hidden');
  el('loadingBox').classList.add('hidden');
  el('reportSection').classList.remove('hidden');

  const banner = el('overallBanner');
  banner.className = `overall-banner status-${report.overallStatus}`;
  el('overallBadge').className = `status-badge badge-${report.overallStatus}`;
  el('overallBadge').textContent = t.status[report.overallStatus];
  el('overallText').textContent = t.overall[report.overallStatus];

  const yesNo = (b) => (b ? t.labels.yes : t.labels.no);

  el('summaryGrid').innerHTML = [
    renderCard(t.cards.integrity, c.integrityAndSecurity.status, [
      [t.labels.fileName, report.meta.fileName],
      [t.labels.fileSize, formatBytes(report.meta.fileSizeBytes)],
      [t.labels.pdfVersion, report.meta.pdfVersion || '—'],
      [t.labels.encrypted, yesNo(c.integrityAndSecurity.encrypted)],
      [t.labels.duration, `${report.meta.durationMs} ms`],
    ]),
    renderCard(t.cards.pages, c.pageCountAndSizes.status, [
      [t.labels.numPages, c.pageCountAndSizes.numPages],
      [
        t.labels.consistentSizes,
        c.pageCountAndSizes.status === 'unsupported'
          ? t.status.unsupported
          : yesNo(c.pageCountAndSizes.sizesConsistent),
      ],
    ]),
    renderCard(t.cards.fonts, c.fonts.status, [
      [t.labels.totalFonts, c.fonts.totalFonts],
      [t.labels.embeddedFonts, c.fonts.embeddedCount],
      [t.labels.unembeddedFonts, c.fonts.unembeddedCount],
    ]),
    renderCard(t.cards.images, c.images.status, [
      [t.labels.totalImages, c.images.uniqueImages ?? c.images.totalImages],
      [t.labels.imageOccurrences, c.images.totalPlacements ?? 0],
      [
        t.labels.minDpi,
        c.images.minDpiFound !== null && c.images.minDpiFound !== undefined
          ? `${c.images.minDpiFound} DPI`
          : '—',
      ],
    ]),
    renderCard(t.cards.colors, c.colorSpaces.status, [
      [
        t.labels.colorSpaces,
        c.colorSpaces.spaces.length ? c.colorSpaces.spaces.join(', ') : t.labels.none,
      ],
      [
        t.labels.spotColors,
        c.colorSpaces.spotColors.length ? c.colorSpaces.spotColors.join(', ') : t.labels.none,
      ],
    ]),
    renderCard(t.cards.bleed, c.trimAndBleed.status, [
      [
        t.labels.trimBox,
        c.trimAndBleed.status === 'unsupported'
          ? t.status.unsupported
          : c.trimAndBleed.missingTrimBoxPages.length === 0
            ? t.labels.defined
            : `${t.labels.missing} (${rangeText(c.trimAndBleed.missingTrimBoxPages)})`,
      ],
      [
        t.labels.bleedBox,
        c.trimAndBleed.status === 'unsupported'
          ? t.status.unsupported
          : c.trimAndBleed.missingBleedBoxPages.length === 0
            ? t.labels.defined
            : `${t.labels.missing} (${rangeText(c.trimAndBleed.missingBleedBoxPages)})`,
      ],
    ]),
  ].join('');

  // Issues list
  if (report.issues.length === 0) {
    el('issuesList').innerHTML = `<p class="muted">${esc(t.sections.noIssues)}</p>`;
  } else {
    el('issuesList').innerHTML = report.issues
      .map((issue) => {
        const msg = t.issues[issue.code] || { title: issue.code, desc: '' };
        const desc =
          issue.code === 'COLOR_RGB_DETECTED' && issue.details?.colorMode === 'mono' && msg.descMono
            ? msg.descMono
            : msg.desc;
        const ranges = issue.pageRanges || rangeText(issue.pages);
        const pagesText =
          issue.pages && issue.pages.length
            ? `${t.labels.pagesAffected}: ${rangeText(issue.pages)}`
            : t.labels.allPages;
        void ranges;
        const extra = issueExtraHtml(issue, t);
        return `
          <div class="issue-item sev-${esc(issue.severity)}">
            <div class="issue-head">
              ${badgeHtml(issue.severity)}
              <strong>${esc(msg.title)}</strong>
              <span class="issue-pages">${esc(pagesText)}</span>
            </div>
            <p class="issue-desc">${esc(desc)}</p>
            ${extra}
          </div>
        `;
      })
      .join('');
  }

  // Pages table
  if (report.pages.length === 0) {
    el('pagesTable').innerHTML = `<tr><td class="muted">${esc(t.labels.none)}</td></tr>`;
  } else {
    const head = `<tr>
      <th>${esc(t.labels.page)}</th>
      <th>${esc(t.labels.size)}</th>
      <th>${esc(t.labels.orient)}</th>
      <th>${esc(t.labels.trimBox)}</th>
      <th>${esc(t.labels.bleedBox)}</th>
      <th>${esc(t.labels.margins)}</th>
      <th>${esc(t.labels.colorSpaces)}</th>
    </tr>`;
    const body = report.pages
      .map((p) => {
        const m = p.bleed.marginsMm
          ? `${p.bleed.marginsMm.top}/${p.bleed.marginsMm.right}/${p.bleed.marginsMm.bottom}/${p.bleed.marginsMm.left}`
          : '—';
        return `<tr>
          <td>${p.page}</td>
          <td dir="ltr">${p.widthMm} × ${p.heightMm} mm (${esc(p.standardSize)})</td>
          <td>${esc(t.orientation[p.orientation] || p.orientation)}</td>
          <td>${esc(p.boxes.explicitTrimBox ? t.labels.defined : t.labels.missing)}</td>
          <td>${esc(p.boxes.explicitBleedBox ? t.labels.defined : t.labels.missing)}</td>
          <td dir="ltr">${esc(m)}</td>
          <td>${esc(p.colorSpaces.spaces.join(', ') || t.labels.none)}</td>
        </tr>`;
      })
      .join('');
    el('pagesTable').innerHTML = head + body;
  }

  // Fonts table
  if (report.fonts.length === 0) {
    el('fontsTable').innerHTML = `<tr><td class="muted">${esc(t.labels.none)}</td></tr>`;
  } else {
    const embedLabel = (et) => {
      if (et === 'embedded_subset') return t.labels.embeddedSubset;
      if (et === 'embedded_full') return t.labels.embeddedFull;
      if (et === 'type3') return t.labels.type3;
      return t.labels.notEmbedded;
    };
    const head = `<tr>
      <th>Font</th>
      <th>Type</th>
      <th>${esc(t.labels.embedStatus)}</th>
      <th>${esc(t.labels.pagesAffected)}</th>
    </tr>`;
    const body = report.fonts
      .map(
        (f) => `<tr>
          <td dir="ltr">${esc(f.name)}</td>
          <td dir="ltr">${esc(f.subtype)}</td>
          <td>${badgeHtml(f.embedded ? 'pass' : 'error')} ${esc(embedLabel(f.embedType))}</td>
          <td dir="ltr">${esc(rangeText(f.pages))}</td>
        </tr>`
      )
      .join('');
    el('fontsTable').innerHTML = head + body;
  }

  // Images table — one row per UNIQUE image, occurrences aggregated.
  if (report.images.length === 0) {
    el('imagesTable').innerHTML = `<tr><td class="muted">${esc(t.labels.none)}</td></tr>`;
  } else {
    const head = `<tr>
      <th>${esc(t.labels.imageId)}</th>
      <th>${esc(t.labels.imageRes)}</th>
      <th>${esc(t.labels.printSize)}</th>
      <th>${esc(t.labels.effectiveDpi)}</th>
      <th>${esc(t.labels.role)}</th>
      <th>${esc(t.labels.occurrences)}</th>
      <th>${esc(t.labels.pagesAffected)}</th>
      <th>${esc(t.labels.status)}</th>
    </tr>`;
    const body = report.images
      .map((im) => {
        const occ = im.occurrences || [];
        const ws = occ.map((o) => o.printWidthMm);
        const hs = occ.map((o) => o.printHeightMm);
        const minW = ws.length ? Math.min(...ws) : null;
        const maxW = ws.length ? Math.max(...ws) : null;
        const minH = hs.length ? Math.min(...hs) : null;
        const maxH = hs.length ? Math.max(...hs) : null;
        const sizeText = !occ.length
          ? '—'
          : minW === maxW && minH === maxH
            ? `${minW} × ${minH} mm`
            : `${minW}–${maxW} × ${minH}–${maxH} mm`;
        const dpiText =
          im.minEffectiveDpi === null || im.minEffectiveDpi === undefined
            ? '—'
            : im.minEffectiveDpi === im.maxEffectiveDpi
              ? `${im.minEffectiveDpi} DPI`
              : `${im.minEffectiveDpi}–${im.maxEffectiveDpi} DPI`;
        const roleKey = im.decorativeReason === 'mask' ? 'mask' : im.role;
        return `<tr>
          <td dir="ltr">${esc(im.id)}</td>
          <td dir="ltr">${im.pixelWidth} × ${im.pixelHeight}</td>
          <td dir="ltr">${esc(sizeText)}</td>
          <td dir="ltr">${esc(dpiText)}</td>
          <td>${esc(t.roles[roleKey] || roleKey)}</td>
          <td>${im.occurrenceCount}</td>
          <td dir="ltr">${esc(rangeText(im.pages))}</td>
          <td>${badgeHtml(im.status)}</td>
        </tr>`;
      })
      .join('');
    el('imagesTable').innerHTML = head + body;
  }
}

async function runAnalysis(file) {
  if (!file) return;
  const seq = ++analysisSeq;
  lastFile = file;
  el('dropZone').classList.add('hidden');
  el('reportSection').classList.add('hidden');
  el('loadingBox').classList.remove('hidden');

  // Let the browser paint the loading indicator before heavy synchronous parsing.
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (seq !== analysisSeq) return;

  try {
    const buf = await file.arrayBuffer();
    if (seq !== analysisSeq) return;
    const bytes = new Uint8Array(buf);
    const profileKey = el('profileSelect').value;
    const effectiveProfile = PROFILE_KEYS.includes(profileKey) ? profileKey : 'standard';
    const options = { profileName: effectiveProfile };
    const report = await analyzePdf({
      bytes,
      fileName: file.name,
      fileSize: file.size,
      options,
      pdfjsLib,
      pdfLib: PDFLib,
    });
    // A newer analysis (file or profile change) started while this one was
    // running: drop the stale result so it cannot overwrite the newer report.
    if (seq !== analysisSeq) return;
    currentReport = report;
    lastProfileKey = effectiveProfile;
    renderReport(currentReport);
  } catch (err) {
    if (seq !== analysisSeq) return;
    el('loadingBox').classList.add('hidden');
    el('dropZone').classList.remove('hidden');
    alert(err?.message || 'Error analyzing PDF');
  }
}

// Event listeners
document.querySelectorAll('.lang-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentLang = btn.dataset.lang;
    applyTranslations();
  });
});

el('profileSelect').addEventListener('change', () => {
  if (lastFile && el('profileSelect').value !== lastProfileKey) runAnalysis(lastFile);
});

const dropZone = el('dropZone');
const fileInput = el('fileInput');

el('selectFileBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  fileInput.click();
});
dropZone.addEventListener('click', () => fileInput.click());
dropZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener('change', () => {
  if (fileInput.files?.[0]) runAnalysis(fileInput.files[0]);
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) runAnalysis(file);
});

el('resetBtn').addEventListener('click', () => {
  currentReport = null;
  lastFile = null;
  lastProfileKey = null;
  analysisSeq++;
  fileInput.value = '';
  el('reportSection').classList.add('hidden');
  el('dropZone').classList.remove('hidden');
});

el('exportJsonBtn').addEventListener('click', () => {
  if (!currentReport) return;
  const blob = new Blob([JSON.stringify(currentReport, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${currentReport.meta.fileName.replace(/\.pdf$/i, '')}-preflight.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

el('printReportBtn').addEventListener('click', () => window.print());

applyTranslations();

// Small, read-only diagnostics hook used by automated browser tests and support.
window.SuhufPreflight = {
  version: '1.1.0',
  getLastReport: () => currentReport,
  getCurrentLang: () => currentLang,
  getLastFile: () => lastFile,
  analyzeFile: (file, profileKey) => {
    if (profileKey) el('profileSelect').value = profileKey;
    return runAnalysis(file);
  },
};

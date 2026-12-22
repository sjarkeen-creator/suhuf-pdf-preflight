import fs from 'node:fs/promises';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfLib from 'pdf-lib';
import { analyzePdf } from '../src/preflight-engine.mjs';

const files = process.argv.slice(2);
for (const p of files) {
  const raw = await fs.readFile(p);
  const fileName = p.split(/[\\/]/).pop();
  for (const profileName of ['text', 'standard', 'strict']) {
    const r = await analyzePdf({ bytes: new Uint8Array(raw), fileName, fileSize: raw.length, options: { profileName }, pdfjsLib, pdfLib });
    console.log(`\n#### ${p} [${profileName}] overall=${r.overallStatus}`);
    if (profileName !== 'standard') {
      console.log('  issues:', r.issues.map((i) => `${i.severity}:${i.code}(${i.pageRanges})`).join(' | '));
      continue;
    }
    console.log('  checks:');
    for (const [k, v] of Object.entries(r.checks)) {
      console.log('   ', k, JSON.stringify({ status: v.status, ...v }).slice(0, 500));
    }
    console.log('  issues:');
    for (const i of r.issues) console.log('   ', i.severity + ':' + i.code + '(' + i.pageRanges + ')', JSON.stringify(i.details).slice(0, 400));
    console.log('  images:', r.images.length);
    for (const im of r.images.slice(0, 30)) {
      console.log('   ', JSON.stringify({
        id: im.id, px: `${im.pixelWidth}x${im.pixelHeight}`, bpc: im.bitsPerComponent, cs: im.colorSpace,
        role: im.role, status: im.status, minDpi: im.minEffectiveDpi, occ: im.occurrenceCount, pages: im.pages,
        occs: im.occurrences.slice(0, 3).map((o) => ({ p: o.page, dpi: o.effectiveDpi, w: o.printWidthMm, h: o.printHeightMm, st: o.status })),
      }));
    }
    console.log('  fonts:', r.fonts.length);
    for (const f of r.fonts) {
      console.log('   ', JSON.stringify({ name: f.baseFont, embedded: f.embedded, pages: f.pages, status: f.status, used: f.usedOnPages ?? f.used }));
    }
  }
}

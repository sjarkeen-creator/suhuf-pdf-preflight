// Temporary local pixel/metadata inspection of reference images (not product code).
import fs from 'node:fs/promises';
import path from 'node:path';
import * as pdfLib from 'pdf-lib';
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFRawStream, PDFNumber, decodePDFRawStream } = pdfLib;

const [fileArg, ...specs] = process.argv.slice(2);
const raw = await fs.readFile(path.resolve('tests/reference', fileArg));
const doc = await PDFDocument.load(raw, { ignoreEncryption: true, updateMetadata: false });
const ctx = doc.context;
const resolved = (o) => (o ? ctx.lookup(o) : null);
const nameOf = (o) => (o ? (typeof o.decodeText === 'function' ? o.decodeText() : String(o).replace(/^\//, '')) : '');
const num = (v, d = 0) => (v && typeof v.asNumber === 'function' ? v.asNumber() : typeof v === 'number' ? v : d);
function decodeBytes(stream) {
  if (!stream) return null;
  if (stream instanceof Uint8Array) return stream;
  if (typeof stream.asBytes === 'function') return stream.asBytes();
  if (stream instanceof PDFRawStream || stream.contents instanceof Uint8Array) {
    try { return decodePDFRawStream(stream).decode(); } catch (e) { return { error: String(e && e.message || e) }; }
  }
  if (stream.dict && stream.contents) { try { return decodePDFRawStream(stream).decode(); } catch (e) { return { error: String(e && e.message || e) }; } }
  return null;
}
function describeCs(o) {
  const x = resolved(o);
  if (x instanceof PDFName) return { kind: nameOf(x), raw: nameOf(x) };
  if (x instanceof PDFArray) {
    const kind = nameOf(resolved(x.get(0)));
    if (kind === 'Indexed') return { kind, base: describeCs(x.get(1)), hival: num(resolved(x.get(2))), lookup: resolved(x.get(3)) };
    if (kind === 'ICCBased') { const st = resolved(x.get(1)); const d = st?.dict || st; const n = d instanceof PDFDict ? num(d.lookup(PDFName.of('N'))) : 0; return { kind: 'ICCBased', n, raw: `ICCBased(${n})` }; }
    return { kind, raw: kind };
  }
  return { kind: 'unknown', raw: String(x) };
}
function decodeIndexedPalette(cs) {
  let base = cs.base;
  let n = base.kind === 'ICCBased' ? base.n : base.kind === 'DeviceRGB' || base.kind === 'CalRGB' ? 3 : base.kind === 'DeviceCMYK' ? 4 : 1;
  const bytes = decodeBytes(cs.lookup);
  if (!bytes || bytes.error) throw new Error('palette decode fail ' + JSON.stringify(bytes));
  const colors = [];
  for (let i = 0; i <= cs.hival; i++) {
    const comps = [];
    for (let k = 0; k < n; k++) comps.push((bytes[i * n + k] ?? 0) / 255);
    colors.push(comps);
  }
  return { n, colors };
}
function toRgb(cs, comps, palette) {
  if (cs.kind === 'Indexed') { const idx = Math.round(comps[0] * 255); return palette.colors[idx] ? toRgb(cs.base, palette.colors[idx], null) : [0, 0, 0]; }
  const kind = cs.kind;
  if (kind === 'DeviceGray' || kind === 'CalGray' || (kind === 'ICCBased' && cs.n === 1)) return [comps[0], comps[0], comps[0]];
  if (kind === 'DeviceRGB' || kind === 'CalRGB' || (kind === 'ICCBased' && cs.n === 3)) return [comps[0], comps[1], comps[2]];
  if (kind === 'DeviceCMYK' || (kind === 'ICCBased' && cs.n === 4)) { const [c, m, y, k] = comps; return [(1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k)]; }
  return comps.slice(0, 3).concat(Array(Math.max(0, 3 - comps.length)).fill(0));
}
function sampleAt(bytes, w, h, bpc, n, x, y) {
  const bits = bpc * n;
  if (bpc === 8 || bpc === 16) { const b = bpc / 8; const off = (y * w + x) * n * b; const out = []; for (let k = 0; k < n; k++) out.push(b === 1 ? bytes[off + k] / 255 : ((bytes[off + k * 2] << 8) | bytes[off + k * 2 + 1]) / 65535); return out; }
  const rowBytes = Math.ceil((w * bits) / 8);
  const off = y * rowBytes + Math.floor((x * bits) / 8);
  const bitPos = (x * bits) % 8;
  const chunk = ((bytes[off] << 16) | ((bytes[off + 1] ?? 0) << 8) | (bytes[off + 2] ?? 0)) >>> 0;
  const val = (chunk >>> (24 - bitPos - bits)) & ((1 << bits) - 1);
  return [(bpc === 1 ? val : val / ((1 << bpc) - 1))];
}
function analyzeStream(refStr) {
  const m = refStr.match(/(\d+)\s+(\d+)\s+R/);
  if (!m) throw new Error('bad ref ' + refStr);
  const x = resolved(PDFRef.of(Number(m[1]), Number(m[2])));
  const d = x.dict;
  const w = num(d.lookup(PDFName.of('Width'))), h = num(d.lookup(PDFName.of('Height'))), bpc = num(d.lookup(PDFName.of('BitsPerComponent')), 1);
  const cs = describeCs(d.lookup(PDFName.of('ColorSpace')));
  const palette = cs.kind === 'Indexed' ? decodeIndexedPalette(cs) : null;
  const n = palette ? 1 : cs.kind === 'DeviceGray' || cs.kind === 'CalGray' || (cs.kind === 'ICCBased' && cs.n === 1) ? 1 : cs.kind === 'DeviceRGB' || cs.kind === 'CalRGB' || (cs.kind === 'ICCBased' && cs.n === 3) ? 3 : cs.kind === 'DeviceCMYK' || (cs.kind === 'ICCBased' && cs.n === 4) ? 4 : 0;
  const bytes = decodeBytes(x);
  console.log(`\n== ${refStr} ${w}x${h} bpc=${bpc} cs=${JSON.stringify(cs, (k, v) => (k === 'lookup' ? '<stream>' : v))} n=${n} rawDecoded=${bytes?.length ?? bytes?.error}`);
  if (!bytes || bytes.error || !n) return;
  const sm = d.lookup(PDFName.of('SMask'));
  let mask = null;
  if (sm && (sm.dict || sm.contents)) {
    const mw = num(sm.dict.lookup(PDFName.of('Width'))), mh = num(sm.dict.lookup(PDFName.of('Height'))), mbpc = num(sm.dict.lookup(PDFName.of('BitsPerComponent')), 8);
    const mcs = describeCs(sm.dict.lookup(PDFName.of('ColorSpace')));
    const mb = decodeBytes(sm);
    mask = { w: mw, h: mh, bpc: mbpc, cs: mcs.kind, bytes: mb };
    console.log(`   SMask ${mw}x${mh} bpc=${mbpc} cs=${mcs.kind} decoded=${mb?.length ?? mb?.error}`);
  }
  if (palette) {
    console.log(`   palette entries=${palette.colors.length} baseN=${palette.n} first=${JSON.stringify(palette.colors.slice(0, Math.min(8, palette.colors.length)).map((a) => a.map((v) => Math.round(v * 255))))} last=${JSON.stringify(palette.colors.slice(-3).map((a) => a.map((v) => Math.round(v * 255))))}`);
  }
  const stats = { count: w * h, chromaPx: 0, chromaGt5: 0, chromaGt10: 0, chromaGt15: 0, chromaGt20: 0, chromaGt30: 0, chromaSum: 0, visibleColorPx: 0, maxChroma: 0, grayLevels: new Set(), darkPx: 0, nonWhite252: 0, nonWhite250: 0, nonWhite240: 0, nonWhite128: 0, alphaZero: 0, visibleInk: 0, alphaLevels: new Set() };
  let bb = [w, h, -1, -1];
  let bbLoose = [w, h, -1, -1];
  let bbDark = [w, h, -1, -1];
  for (let y = 0; y < h; y++) {
    for (let xp = 0; xp < w; xp++) {
      const comps = sampleAt(bytes, w, h, bpc, n, xp, y);
      const rgb = toRgb(cs, comps, palette).map((v) => Math.round(v * 255));
      const c = Math.max(...rgb) - Math.min(...rgb);
      if (c > 2) stats.chromaPx++;
      if (c > 5) stats.chromaGt5++;
      if (c > 10) stats.chromaGt10++;
      if (c > 15) stats.chromaGt15++;
      if (c > 20) stats.chromaGt20++;
      if (c > 30) stats.chromaGt30++;
      if (c > stats.maxChroma) stats.maxChroma = c;
      if (rgb.every((v) => v === rgb[0])) stats.grayLevels.add(rgb[0]);
      let a = 1;
      if (mask) {
        const mx = Math.min(mask.w - 1, Math.floor((xp / w) * mask.w)), my = Math.min(mask.h - 1, Math.floor((y / h) * mask.h));
        const mv = sampleAt(mask.bytes, mask.w, mask.h, mask.bpc, 1, mx, my)[0];
        a = mv;
        stats.alphaLevels.add(Math.round(mv * 255));
        if (mv === 0) stats.alphaZero++;
      }
      const lum = 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2];
      if (a > 0.02 && lum < 250) { stats.visibleColorPx++; stats.chromaSum += c; }
      const minch = Math.min(...rgb);
      if (a > 0 && minch < 252) { stats.nonWhite252++; if (xp < bb[0]) bb[0] = xp; if (y < bb[1]) bb[1] = y; if (xp > bb[2]) bb[2] = xp; if (y > bb[3]) bb[3] = y; }
      if (a > 0 && lum < 250) { stats.nonWhite250++; }
      if (a > 0 && lum < 240) { stats.nonWhite240++; if (xp < bbLoose[0]) bbLoose[0] = xp; if (y < bbLoose[1]) bbLoose[1] = y; if (xp > bbLoose[2]) bbLoose[2] = xp; if (y > bbLoose[3]) bbLoose[3] = y; }
      if (a > 0.02 && lum < 128) { stats.darkPx++; stats.nonWhite128++; if (xp < bbDark[0]) bbDark[0] = xp; if (y < bbDark[1]) bbDark[1] = y; if (xp > bbDark[2]) bbDark[2] = xp; if (y > bbDark[3]) bbDark[3] = y; }
    }
  }
  console.log(`   px=${stats.count} chroma>2=${stats.chromaPx} >5=${stats.chromaGt5} >10=${stats.chromaGt10} >15=${stats.chromaGt15} >20=${stats.chromaGt20} >30=${stats.chromaGt30} maxChroma=${stats.maxChroma} avgVisibleChroma=${(stats.chromaSum / Math.max(1, stats.visibleColorPx)).toFixed(3)} visibleColorPx=${stats.visibleColorPx} exactGrayLevels=${stats.grayLevels.size} sampleGray=${JSON.stringify([...stats.grayLevels].slice(0, 12))}`);
  console.log(`   nonWhite(minch<252)=${stats.nonWhite252} lum<250=${stats.nonWhite250} lum<240=${stats.nonWhite240} lum<128=${stats.nonWhite128} darkAlpha=${stats.darkPx} alphaZero=${stats.alphaZero} alphaLevels=${stats.alphaLevels.size}`);
  console.log(`   bbox strict(minch<252,alpha>0)=${JSON.stringify(bb)} loose(lum<240)=${JSON.stringify(bbLoose)} dark(lum<128,a>0.02)=${JSON.stringify(bbDark)}`);
  if (w <= 4 && h <= 4) {
    const rows = [];
    for (let y = 0; y < h; y++) { const row = []; for (let xp = 0; xp < w; xp++) row.push(toRgb(cs, sampleAt(bytes, w, h, bpc, n, xp, y), palette).map((v) => Math.round(v * 255)).join(',')); rows.push('[' + row.join(' | ') + ']'); }
    console.log('   base pixels ' + rows.join(' '));
    if (mask) {
      const ones = stats.count; let set = 0; // mask stats independent below
      let maskSet = 0; const mb = mask.bytes; for (let i = 0; i < mb.length; i++) maskSet += mb[i].toString(2).replaceAll('0', '').length;
      console.log(`   mask onesBits≈${maskSet} of ${mask.w * mask.h}; alphaLevels=${JSON.stringify([...stats.alphaLevels])}`);
    }
  }
}
if (specs.includes('--all')) {
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    try {
      if (obj instanceof PDFRawStream) {
        const d = obj.dict;
        const st = nameOf(d.lookup(PDFName.of('Subtype')));
        if (st === 'Image' && d.lookup(PDFName.of('Width')) && d.lookup(PDFName.of('Height'))) analyzeStream(ref.toString());
      }
    } catch (e) { console.log('ERR', ref.toString(), e.message); }
  }
} else {
  for (const s of specs) { try { analyzeStream(s); } catch (e) { console.log('ERR', s, e.message); } }
}

// Temporary local reference inspection helper (not part of the product).
import fs from 'node:fs/promises';
import path from 'node:path';
import * as pdfLib from 'pdf-lib';
const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, decodePDFRawStream } = pdfLib;

const [fileArg, ...pageArgs] = process.argv.slice(2);
const file = path.resolve('tests/reference', fileArg);
const raw = await fs.readFile(file);
const doc = await PDFDocument.load(raw, { ignoreEncryption: true, updateMetadata: false });
const ctx = doc.context;
const name = (o) => (o ? (typeof o.decodeText === 'function' ? o.decodeText() : String(o).replace(/^\//, '')) : '');
function resolved(o) { return o ? ctx.lookup(o) : null; }
function descVal(v) {
  if (v === null || v === undefined) return String(v);
  if (v && (v.dict || v.contents)) return '<stream>';
  if (v instanceof PDFName) return '/' + name(v);
  if (v instanceof PDFRef) return v.toString();
  if (v instanceof PDFDict) return '{dict}';
  if (v instanceof PDFArray) return '[array:' + v.size() + ']';
  if (typeof v === 'object' && typeof v.asString === 'function') return v.asString();
  if (typeof v === 'object' && v.contents) return '<stream ' + v.contents.length + '>';
  return String(v);
}
function decode(stream) {
  try { return decodePDFRawStream(stream).decode(); } catch (e) { try { return Buffer.from(stream.contents || []); } catch { return null; } }
}
function csSummary(v) {
  const x = resolved(v);
  if (x instanceof PDFName) return name(x);
  if (x instanceof PDFArray) return '[' + x.asArray().map((e) => { const r = resolved(e); return r instanceof PDFArray ? csSummary(r) : r instanceof PDFName ? name(r) : r instanceof PDFRef ? r.toString() : typeof r?.asNumber === 'function' ? r.asNumber() : typeof r === 'number' ? r : r instanceof PDFDict ? '{dict}' : r && r.dict ? '<stream>' : typeof r === 'string' ? JSON.stringify(r) : '?'; }).join(' ') + ']';
  return x && x.dict ? '<stream>' : String(x);
}
function inspectResources(resources, tag) {
  if (!(resources instanceof PDFDict)) return;
  const colorSpaces = resolved(resources.get(PDFName.of('ColorSpace')));
  if (colorSpaces instanceof PDFDict) {
    for (const [k, v] of colorSpaces.entries()) console.log(`CS ${tag} ${k.toString()} -> ${csSummary(v)}`);
  }
  const fonts = resolved(resources.get(PDFName.of('Font')));
  if (fonts instanceof PDFDict) {
    for (const [k, v] of fonts.entries()) {
      const f = resolved(v);
      if (!(f instanceof PDFDict)) continue;
      const keys = {};
      for (const key of ['Subtype','BaseFont','Encoding','FirstChar','LastChar','ToUnicode']) keys[key] = descVal(f.lookup(PDFName.of(key)));
      const hasWidths = f.lookup(PDFName.of('Widths')) !== undefined;
      const df = resolved(f.lookup(PDFName.of('DescendantFonts')));
      let desc = f.lookup(PDFName.of('FontDescriptor'));
      if (df instanceof PDFArray) {
        const d0 = resolved(df.get(0));
        if (d0 instanceof PDFDict) { keys.descendant = descVal(d0.lookup(PDFName.of('Subtype'))) + '/' + descVal(d0.lookup(PDFName.of('BaseFont'))); desc = d0.lookup(PDFName.of('FontDescriptor')); }
      }
      const fd = resolved(desc);
      const embedded = fd instanceof PDFDict && ['FontFile','FontFile2','FontFile3'].some((n) => fd.lookup(PDFName.of(n)));
      console.log(`FONT ${tag} ${k.toString()} -> ${v.toString()} ${JSON.stringify(keys)} widths=${hasWidths} embedded=${!!embedded}`);
    }
  }
  const xobjects = resolved(resources.get(PDFName.of('XObject')));
  if (xobjects instanceof PDFDict) {
    for (const [k, v] of xobjects.entries()) {
      const x = resolved(v);
      const d = x?.dict || (x instanceof PDFDict ? x : null);
      if (!d) continue;
      const subtype = name(d.lookup(PDFName.of('Subtype')));
      if (subtype === 'Image') {
        const props = {};
        for (const key of ['Width','Height','BitsPerComponent','ColorSpace','ImageMask','SMask','Mask','Filter','Intent','Interpolate']) {
          const val = d.lookup(PDFName.of(key));
          props[key] = val instanceof PDFName ? descVal(val) : val instanceof PDFRef ? val.toString() : val instanceof PDFArray ? '[array]' : val instanceof PDFDict ? '{dict}' : val && (val.dict || val.contents) ? '<stream>' : typeof val?.asNumber === 'function' ? val.asNumber() : typeof val?.asBoolean === 'function' ? String(val.asBoolean()) : typeof val === 'string' ? val : val === undefined ? undefined : String(val);
        }
        console.log(`XOBJ ${tag} ${k.toString()} -> ${v.toString()} IMAGE ${JSON.stringify(props)} raw=${x.contents?.length}`);
      } else {
        console.log(`XOBJ ${tag} ${k.toString()} -> ${v.toString()} ${subtype}`);
      }
    }
  }
}

console.log(`FILE ${fileArg} pages=${doc.getPageCount()}`);
const onlyPages = pageArgs.filter((a) => /^\d+$/.test(a)).map(Number);
const mode = pageArgs.find((a) => !/^\d+$/.test(a)) || 'summary';
const pages = onlyPages.length ? onlyPages : doc.getPageIndices().map((i) => i + 1);
if (mode === 'fonts') {
  for (const pn of pages) {
    const p = doc.getPage(pn - 1).node;
    const res = resolved(p.lookup(PDFName.of('Resources')));
    inspectResources(res, `p${pn}`);
  }
} else if (mode === 'content') {
  for (const pn of pages) {
    const p = doc.getPage(pn - 1).node;
    console.log(`\n===== PAGE ${pn} =====`);
    for (const boxName of ['MediaBox','CropBox','TrimBox','BleedBox','ArtBox','Rotate']) {
      const v = p.lookup(PDFName.of(boxName));
      if (v instanceof PDFArray) console.log(boxName, v.asArray().map((x) => { const r=resolved(x); return typeof r?.asNumber === 'function' ? r.asNumber() : String(r); }).join(' '));
      else if (v !== undefined) console.log(boxName, descVal(v));
    }
    inspectResources(resolved(p.lookup(PDFName.of('Resources'))), `p${pn}`);
    let contents = resolved(p.lookup(PDFName.of('Contents')));
    const streams = [];
    if (contents instanceof PDFArray) for (let i=0;i<contents.size();i++) streams.push(resolved(contents.get(i)));
    else if (contents) streams.push(contents);
    let text = '';
    for (const s of streams) { const b = decode(s); if (b) text += new TextDecoder('latin1').decode(b) + '\n'; }
    const max = mode === 'content' ? 25000 : 3000;
    console.log(`--- content (${text.length} chars) ---\n` + text.slice(0, max));
    const seen = new Set();
    const dumpForms = (resourcesObj, tag, depth) => {
      if (depth > 6) return;
      const xobjs = resolved(resolved(resourcesObj)?.get(PDFName.of('XObject')));
      if (!(xobjs instanceof PDFDict)) return;
      for (const [k, v] of xobjs.entries()) {
        const x = resolved(v);
        const d = x?.dict || (x instanceof PDFDict ? x : null);
        if (!d || name(d.lookup(PDFName.of('Subtype'))) !== 'Form' || seen.has(v.toString())) continue;
        seen.add(v.toString());
        const props = {};
        for (const key of ['Matrix','BBox']) { const val = d.lookup(PDFName.of(key)); const r = resolved(val); props[key] = r instanceof PDFArray ? r.asArray().map((e) => resolved(e)?.asNumber?.() ?? descVal(resolved(e))) : descVal(r); }
        const label = `${tag}/${k.toString()}`;
        console.log(`\n--- FORM ${label} -> ${v.toString()} ${JSON.stringify(props)} ---`);
        inspectResources(resolved(d.lookup(PDFName.of('Resources'))), label);
        const fb = decodePDFRawStream(x).decode();
        console.log(new TextDecoder('latin1').decode(fb).slice(0, 30000));
        dumpForms(d.lookup(PDFName.of('Resources')), label, depth + 1);
      }
    };
    dumpForms(p.lookup(PDFName.of('Resources')), `p${pn}`, 0);
  }
} else {
  for (const pn of pages) {
    const p = doc.getPage(pn - 1).node;
    const boxes = {};
    for (const boxName of ['MediaBox','CropBox','TrimBox','BleedBox','ArtBox','Rotate']) {
      const v = p.lookup(PDFName.of(boxName));
      if (v instanceof PDFArray) boxes[boxName] = v.asArray().map((x) => resolved(x)?.asNumber?.() ?? String(x)).join(' ');
      else if (v !== undefined) boxes[boxName] = descVal(v);
    }
    console.log(`PAGE ${pn} ${JSON.stringify(boxes)}`);
    let contents = resolved(p.lookup(PDFName.of('Contents')));
    const streams = [];
    if (contents instanceof PDFArray) for (let i=0;i<contents.size();i++) streams.push(resolved(contents.get(i)));
    else if (contents) streams.push(contents);
    let text = '';
    for (const s of streams) { const b = decode(s); if (b) text += new TextDecoder('latin1').decode(b) + '\n'; }
    const counts = {};
    for (const op of ['Tf','Do','Tj','TJ','BI','rg','RG','k','K','g','G','cs','CS','sc','scn','gs','W','W*']) {
      counts[op] = (text.match(new RegExp('(?:^|\\s)' + op.replace('*','\\*') + '(?=\\s|$)', 'g')) || []).length;
    }
    console.log(`  contentLen=${text.length} opCounts=${JSON.stringify(counts)}`);
    inspectResources(resolved(p.lookup(PDFName.of('Resources'))), `p${pn}`);
  }
}

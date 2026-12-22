// Temporary map of image XObjects actually painted by content streams.
import fs from 'node:fs/promises';
import path from 'node:path';
import * as pdfLib from 'pdf-lib';
import { scanPdfPageContent } from '../src/pdf-content-parser.mjs';
const fileArg = process.argv[2];
const raw = await fs.readFile(path.resolve('tests/reference', fileArg));
const doc = await pdfLib.PDFDocument.load(raw, { ignoreEncryption: true, throwOnInvalidObject: false, updateMetadata: false });
const map = new Map();
for (let i = 0; i < doc.getPageCount(); i++) {
  const page = doc.getPage(i);
  const scanned = scanPdfPageContent({ pdfLib, context: doc.context, pageNode: page.node, pageNumber: i + 1, inspectColorSpace: null, pageBox: null });
  for (const im of scanned.images) {
    const k = im.ref || im.name;
    if (!map.has(k)) map.set(k, { ref: k, dims: `${im.pixelWidth}x${im.pixelHeight}`, isMask: im.isMask, fp: im.fingerprint, names: new Set(), pages: new Set(), count: 0 });
    const e = map.get(k); e.names.add(im.name); e.pages.add(i + 1); e.count++;
  }
}
for (const e of map.values()) console.log(`${e.ref} ${e.dims} mask=${e.isMask} fp=${e.fp} count=${e.count} pages=${[...e.pages].slice(0,12).join(',').concat(e.pages.size>12?'…':'')} names=${[...e.names].slice(0,6).join(',')}`);
console.log('unique refs', map.size);

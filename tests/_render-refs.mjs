// Temporary local renderer used only to visually inspect reference pages.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

const [fileArg, pageArg, scaleArg, outArg] = process.argv.slice(2);
const file = path.resolve('tests/reference', fileArg);
const data = new Uint8Array(await fs.readFile(file));
const loadingTask = pdfjsLib.getDocument({ data, verbosity: 0, isEvalSupported: false, disableFontFace: true });
const doc = await loadingTask.promise;
const page = await doc.getPage(Number(pageArg));
const scale = Number(scaleArg) || 1.5;
const viewport = page.getViewport({ scale });
const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
await page.render({ canvas, viewport }).promise;
const out = outArg || path.join(os.tmpdir(), `suhuf-ref-${Number(pageArg)}.png`);
await fs.writeFile(out, canvas.toBuffer('image/png'));
console.log(JSON.stringify({ out, width: canvas.width, height: canvas.height, pages: doc.numPages }));
await loadingTask.destroy();

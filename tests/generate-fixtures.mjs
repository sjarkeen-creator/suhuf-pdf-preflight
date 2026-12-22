import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import {
  PDFDocument,
  StandardFonts,
  cmyk,
  rgb,
  grayscale,
  PDFName,
  PDFNumber,
  PDFArray,
  PDFDict,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const MM_TO_PT = 72 / 25.4;

/**
 * Create a raw (Flate-compressed) image XObject with uniform pixel data.
 * `seed` changes the pixel bytes so visually/logically different synthetic
 * images do not share a content fingerprint.
 */
function makeRawImageRef(doc, pxW, pxH, csName, seed) {
  let pixels;
  if (csName === 'DeviceCMYK') {
    pixels = Buffer.alloc(pxW * pxH * 4, 0);
    const c = (seed * 37 + 10) & 0xff;
    const m = (seed * 11) & 0xff;
    const y = (seed * 5) & 0xff;
    for (let i = 0; i < pixels.length; i += 4) {
      pixels[i] = c;
      pixels[i + 1] = m;
      pixels[i + 2] = y;
      pixels[i + 3] = 0;
    }
  } else {
    const gray = (30 + seed * 23) & 0xff;
    pixels = Buffer.alloc(pxW * pxH, gray);
  }
  const stream = doc.context.flateStream(pixels, {
    Type: 'XObject',
    Subtype: 'Image',
    Width: pxW,
    Height: pxH,
    ColorSpace: csName,
    BitsPerComponent: 8,
  });
  return doc.context.register(stream);
}

function addXObjectToResources(doc, page, name, ref) {
  let res = page.node.lookup(PDFName.of('Resources'));
  if (!(res instanceof PDFDict)) {
    res = doc.context.obj({});
    page.node.set(PDFName.of('Resources'), res);
  }
  let xobjs = res.lookup(PDFName.of('XObject'));
  if (!(xobjs instanceof PDFDict)) {
    xobjs = doc.context.obj({});
    res.set(PDFName.of('XObject'), xobjs);
  }
  xobjs.set(PDFName.of(name), ref);
}

function appendContentOps(doc, page, ops) {
  const contentStream = doc.context.flateStream(ops);
  const contentRef = doc.context.register(contentStream);
  const existing = page.node.Contents();
  if (existing instanceof PDFArray) {
    existing.push(contentRef);
  } else if (existing) {
    page.node.set(PDFName.of('Contents'), doc.context.obj([existing, contentRef]));
  } else {
    page.node.set(PDFName.of('Contents'), contentRef);
  }
}

function drawRawImage(doc, page, imgRef, name, xPt, yPt, wPt, hPt) {
  addXObjectToResources(doc, page, name, imgRef);
  appendContentOps(doc, page, `q ${wPt} 0 0 ${hPt} ${xPt} ${yPt} cm /${name} Do Q\n`);
}

/** Give a page identical TrimBox and BleedBox equal to its MediaBox (no bleed). */
function setEqualTrimBleedBoxes(page, w, h) {
  page.setMediaBox(0, 0, w, h);
  page.setTrimBox(0, 0, w, h);
  page.setBleedBox(0, 0, w, h);
}

function ensureResources(doc, page) {
  let res = page.node.lookup(PDFName.of('Resources'));
  if (!(res instanceof PDFDict)) {
    res = doc.context.obj({});
    page.node.set(PDFName.of('Resources'), res);
  }
  return res;
}

/** Name (e.g. "/ArialMT-123") of the first font registered in a page's resources. */
function firstFontResourceName(page) {
  const res = page.node.lookup(PDFName.of('Resources'));
  const fonts = res instanceof PDFDict ? res.lookup(PDFName.of('Font')) : null;
  if (!(fonts instanceof PDFDict)) return null;
  const key = fonts.keys()[0];
  return key ? key.toString() : null;
}

function addExtGState(doc, page, name, entries) {
  const res = ensureResources(doc, page);
  let egs = res.lookup(PDFName.of('ExtGState'));
  if (!(egs instanceof PDFDict)) {
    egs = doc.context.obj({});
    res.set(PDFName.of('ExtGState'), egs);
  }
  egs.set(PDFName.of(name), doc.context.obj(entries));
}

function makeRgbPng(w, h) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  function crc32(buf) {
    let c = 0xffffffff;
    for (const b of buf) {
      c ^= b;
      for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  }
  function chunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // 8-bit RGB
  const raw = Buffer.alloc(h * (1 + w * 3), 180);
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0;
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function addCmykImageToPage(doc, page, pxW, pxH, xPt, yPt, drawWPt, drawHPt) {
  const pixels = Buffer.alloc(pxW * pxH * 4, 0);
  // Fill with subtle cyan/magenta tint (CMYK)
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 40;
    pixels[i + 1] = 10;
    pixels[i + 2] = 0;
    pixels[i + 3] = 0;
  }
  const compressed = zlib.deflateSync(pixels);
  const imgStream = doc.context.flateStream(compressed, {
    Type: PDFName.of('XObject'),
    Subtype: PDFName.of('Image'),
    Width: PDFNumber.of(pxW),
    Height: PDFNumber.of(pxH),
    ColorSpace: PDFName.of('DeviceCMYK'),
    BitsPerComponent: PDFNumber.of(8),
  });
  // flateStream compresses again if given uncompressed; pass uncompressed pixels instead:
  const rawStream = doc.context.flateStream(pixels, {
    Type: 'XObject',
    Subtype: 'Image',
    Width: pxW,
    Height: pxH,
    ColorSpace: 'DeviceCMYK',
    BitsPerComponent: 8,
  });
  void imgStream;
  const imgRef = doc.context.register(rawStream);

  // Add XObject to page Resources
  let res = page.node.lookup(PDFName.of('Resources'));
  if (!(res instanceof PDFDict)) {
    res = doc.context.obj({});
    page.node.set(PDFName.of('Resources'), res);
  }
  let xobjs = res.lookup(PDFName.of('XObject'));
  if (!(xobjs instanceof PDFDict)) {
    xobjs = doc.context.obj({});
    res.set(PDFName.of('XObject'), xobjs);
  }
  xobjs.set(PDFName.of('ImCMYK'), imgRef);

  // Append draw operators to page content stream
  const ops = `q ${drawWPt} 0 0 ${drawHPt} ${xPt} ${yPt} cm /ImCMYK Do Q\n`;
  const contentStream = doc.context.flateStream(ops);
  const contentRef = doc.context.register(contentStream);
  const existing = page.node.Contents();
  if (existing instanceof PDFArray) {
    existing.push(contentRef);
  } else if (existing) {
    page.node.set(PDFName.of('Contents'), doc.context.obj([existing, contentRef]));
  } else {
    page.node.set(PDFName.of('Contents'), contentRef);
  }
}

async function generateAll() {
  await fs.mkdir(FIXTURES_DIR, { recursive: true });

  // 1. Clean print-ready PDF: 2x A4 Portrait, 3mm bleed, embedded TTF font, CMYK only, 300 DPI CMYK image
  {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const fontBytes = await fs.readFile('C:\\Windows\\Fonts\\arial.ttf');
    const embeddedFont = await doc.embedFont(fontBytes, { subset: true });

    const trimW = 210 * MM_TO_PT;
    const trimH = 297 * MM_TO_PT;
    const bleed = 3 * MM_TO_PT;
    const mediaW = trimW + 2 * bleed;
    const mediaH = trimH + 2 * bleed;

    for (let i = 1; i <= 2; i++) {
      const p = doc.addPage([mediaW, mediaH]);
      p.setMediaBox(0, 0, mediaW, mediaH);
      p.setBleedBox(0, 0, mediaW, mediaH);
      p.setTrimBox(bleed, bleed, trimW, trimH);
      p.drawText(`Suhuf Print Ready Page ${i}`, {
        x: bleed + 40,
        y: mediaH - bleed - 60,
        size: 16,
        font: embeddedFont,
        color: cmyk(0.9, 0.2, 0, 0.1),
      });
      // 300x300 px drawn at 72x72 pt (1x1 inch) => 300 DPI CMYK!
      addCmykImageToPage(doc, p, 300, 300, bleed + 40, bleed + 100, 72, 72);
    }

    await fs.writeFile(path.join(FIXTURES_DIR, '01-clean-print-ready.pdf'), await doc.save());
  }

  // 2. Page size mismatch (A4 Portrait, A4 Landscape, A3 Portrait)
  {
    const doc = await PDFDocument.create();
    doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]); // A4 Portrait
    doc.addPage([297 * MM_TO_PT, 210 * MM_TO_PT]); // A4 Landscape
    doc.addPage([297 * MM_TO_PT, 420 * MM_TO_PT]); // A3 Portrait
    await fs.writeFile(path.join(FIXTURES_DIR, '02-page-size-mismatch.pdf'), await doc.save());
  }

  // 3. Unembedded font (Standard14 Helvetica)
  {
    const doc = await PDFDocument.create();
    const helv = await doc.embedFont(StandardFonts.Helvetica);
    const p = doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]);
    p.drawText('Unembedded Standard Helvetica', { x: 50, y: 700, size: 14, font: helv });
    await fs.writeFile(path.join(FIXTURES_DIR, '03-unembedded-font.pdf'), await doc.save());
  }

  // 4. Low & medium DPI images + non-proportional scaling
  {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]);
    const img100 = await doc.embedPng(makeRgbPng(100, 100));
    p1.drawImage(img100, { x: 50, y: 600, width: 72, height: 72 }); // 100 DPI -> Error

    const p2 = doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]);
    const img200 = await doc.embedPng(makeRgbPng(200, 200));
    p2.drawImage(img200, { x: 50, y: 600, width: 72, height: 72 }); // 200 DPI -> Warning

    const p3 = doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]);
    const imgDist = await doc.embedPng(makeRgbPng(300, 600));
    p3.drawImage(imgDist, { x: 50, y: 600, width: 144, height: 72 }); // 150x600 DPI -> Distorted Warning

    await fs.writeFile(path.join(FIXTURES_DIR, '04-low-and-medium-dpi.pdf'), await doc.save());
  }

  // 5. RGB and Spot (Separation) colors
  {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]);
    p1.drawRectangle({ x: 50, y: 600, width: 100, height: 100, color: rgb(0.9, 0.1, 0.1) });

    const p2 = doc.addPage([210 * MM_TO_PT, 297 * MM_TO_PT]);
    // Define a Separation color space /PantoneRed in Resources
    let res = p2.node.lookup(PDFName.of('Resources'));
    if (!(res instanceof PDFDict)) {
      res = doc.context.obj({});
      p2.node.set(PDFName.of('Resources'), res);
    }
    const tintFn = doc.context.obj({
      FunctionType: 2,
      Domain: [0, 1],
      C0: [0, 0, 0, 0],
      C1: [0, 0.95, 0.85, 0],
      N: 1,
    });
    const sepArr = doc.context.obj([
      PDFName.of('Separation'),
      PDFName.of('PantoneRed'),
      PDFName.of('DeviceCMYK'),
      tintFn,
    ]);
    res.set(PDFName.of('ColorSpace'), doc.context.obj({ CS1: sepArr }));

    await fs.writeFile(path.join(FIXTURES_DIR, '05-rgb-and-spot-colors.pdf'), await doc.save());
  }

  // 6. Missing and insufficient bleed
  {
    const doc = await PDFDocument.create();
    const trimW = 210 * MM_TO_PT;
    const trimH = 297 * MM_TO_PT;
    const smallBleed = 1 * MM_TO_PT; // Only 1mm (< 3mm)
    const p1 = doc.addPage([trimW + 2 * smallBleed, trimH + 2 * smallBleed]);
    p1.setMediaBox(0, 0, trimW + 2 * smallBleed, trimH + 2 * smallBleed);
    p1.setBleedBox(0, 0, trimW + 2 * smallBleed, trimH + 2 * smallBleed);
    p1.setTrimBox(smallBleed, smallBleed, trimW, trimH);
    // Printed element reaching the trim edge -> bleed is genuinely required.
    p1.drawRectangle({
      x: 0,
      y: 0,
      width: trimW + 2 * smallBleed,
      height: trimH + 2 * smallBleed,
      color: cmyk(0.05, 0.02, 0, 0),
    });

    // Page 2: No explicit TrimBox or BleedBox and no content near the trim edge.
    doc.addPage([trimW, trimH]);

    await fs.writeFile(path.join(FIXTURES_DIR, '06-missing-and-insufficient-bleed.pdf'), await doc.save());
  }

  // 7. Corrupt PDF
  {
    const corrupt = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Corrupt true\n%%%BROKEN%%%\n', 'latin1');
    await fs.writeFile(path.join(FIXTURES_DIR, '07-corrupt.pdf'), corrupt);
  }

  // 8. Non-PDF file
  {
    await fs.writeFile(path.join(FIXTURES_DIR, '08-not-a-pdf.pdf'), 'This is plain text, not a PDF.');
  }

  // 9. Empty file (0 bytes)
  {
    await fs.writeFile(path.join(FIXTURES_DIR, '09-empty.pdf'), Buffer.alloc(0));
  }

  // 10. Password-protected PDF (minimal valid PDF structure with /Encrypt Standard dictionary)
  {
    const pdfBody = [
      '%PDF-1.4\n',
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>\nendobj\n',
      '4 0 obj\n<< /Filter /Standard /V 1 /R 2 /O <0000000000000000000000000000000000000000000000000000000000000000> /U <0000000000000000000000000000000000000000000000000000000000000000> /P -4 >>\nendobj\n',
    ];
    let offset = 0;
    const offsets = [0];
    for (let i = 1; i < pdfBody.length; i++) {
      offsets.push(offset + pdfBody[0].length);
      offset += pdfBody[i].length;
    }
    const xrefStart = pdfBody.join('').length;
    const xref = [
      `xref\n0 5\n`,
      `0000000000 65535 f \n`,
      ...offsets.slice(1).map((o) => `${String(o).padStart(10, '0')} 00000 n \n`),
      `trailer\n<< /Size 5 /Root 1 0 R /Encrypt 4 0 R /ID [<0123456789ABCDEF><0123456789ABCDEF>] >>\n`,
      `startxref\n${xrefStart}\n%%EOF\n`,
    ].join('');
    await fs.writeFile(path.join(FIXTURES_DIR, '10-encrypted-password.pdf'), pdfBody.join('') + xref);
  }

  const arialBytes = await fs.readFile('C:\\Windows\\Fonts\\arial.ttf');

  // 11. B&W text book, 616 pages, embedded font, no bleed boxes, content inside
  //     margins, ONE shared grayscale image (100 DPI) repeated on pages
  //     [5, 6, 7, 12, 100, 101, 102] -> 1 unique image, 7 occurrences, 1 issue.
  {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(arialBytes, { subset: true });
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const imgRef = makeRawImageRef(doc, 236, 236, 'DeviceGray', 1); // 236px @ 60mm = 99.92 DPI
    const imgPages = new Set([5, 6, 7, 12, 100, 101, 102]);
    const totalPages = 616;
    for (let i = 1; i <= totalPages; i++) {
      const p = doc.addPage([pageW, pageH]);
      const top = pageH - 24 * MM_TO_PT;
      p.drawText(`Suhuf Classic Novels - Chapter ${Math.ceil(i / 20)}`, {
        x: 20 * MM_TO_PT,
        y: top,
        size: 10,
        font,
        color: grayscale(0),
      });
      for (let line = 0; line < 8; line++) {
        p.drawText(`Page ${i} line ${line + 1}: sample body text set inside safe print margins.`, {
          x: 20 * MM_TO_PT,
          y: top - 18 - line * 15,
          size: 11,
          font,
          color: grayscale(0),
        });
      }
      p.drawText(`${i}`, {
        x: pageW / 2 - 8,
        y: 15 * MM_TO_PT,
        size: 9,
        font,
        color: grayscale(0),
      });
      if (imgPages.has(i)) {
        drawRawImage(doc, p, imgRef, 'GrayPlate', 20 * MM_TO_PT, 120 * MM_TO_PT, 60 * MM_TO_PT, 60 * MM_TO_PT);
      }
    }
    await fs.writeFile(path.join(FIXTURES_DIR, '11-text-book-616-pages.pdf'), await doc.save());
  }

  // 12. Illustrated book mix: one shared 300 DPI CMYK illustration (pages 1-2),
  //     one low-DPI essential illustration (page 3), one small decorative icon
  //     (48px @ 10mm = 121.9 DPI) repeated on pages 4-6.
  {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(arialBytes, { subset: true });
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const illusGood = makeRawImageRef(doc, 1394, 1064, 'DeviceCMYK', 2); // @118x90mm = 300.06 x 300.39 DPI
    const illusLow = makeRawImageRef(doc, 300, 229, 'DeviceCMYK', 3); // @118x90mm = 64.58 x 64.63 DPI (proportional)
    const icon = makeRawImageRef(doc, 48, 48, 'DeviceGray', 4); // @10x10mm = 121.92 DPI
    for (let i = 1; i <= 8; i++) {
      const p = doc.addPage([pageW, pageH]);
      p.drawText(`Illustrated Story - Page ${i}`, {
        x: 20 * MM_TO_PT,
        y: pageH - 20 * MM_TO_PT,
        size: 12,
        font,
        color: cmyk(0, 0, 0, 1),
      });
      if (i <= 2) drawRawImage(doc, p, illusGood, 'IllusGood', 20 * MM_TO_PT, 120 * MM_TO_PT, 118 * MM_TO_PT, 90 * MM_TO_PT);
      if (i === 3) drawRawImage(doc, p, illusLow, 'IllusLow', 20 * MM_TO_PT, 120 * MM_TO_PT, 118 * MM_TO_PT, 90 * MM_TO_PT);
      if (i >= 4 && i <= 6) drawRawImage(doc, p, icon, 'Icon', 20 * MM_TO_PT, 250 * MM_TO_PT, 10 * MM_TO_PT, 10 * MM_TO_PT);
    }
    await fs.writeFile(path.join(FIXTURES_DIR, '12-illustrated-mixed-images.pdf'), await doc.save());
  }

  // 13. Clean B&W text book (12 pages): embedded font, grayscale 300 DPI image,
  //     one RGB vector rule on page 1 (acceptable for grayscale output),
  //     no bleed boxes and no content at the trim edge.
  {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(arialBytes, { subset: true });
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const grayImg = makeRawImageRef(doc, 600, 400, 'DeviceGray', 5); // @50.8x33.867mm = 300 DPI
    for (let i = 1; i <= 12; i++) {
      const p = doc.addPage([pageW, pageH]);
      p.drawText(`B&W Text Book - Page ${i}`, {
        x: 20 * MM_TO_PT,
        y: pageH - 24 * MM_TO_PT,
        size: 11,
        font,
        color: grayscale(0),
      });
      if (i === 1) {
        p.drawRectangle({ x: 20 * MM_TO_PT, y: pageH - 34 * MM_TO_PT, width: 80 * MM_TO_PT, height: 1, color: rgb(0.2, 0.2, 0.2) });
      }
      if (i === 2) {
        drawRawImage(doc, p, grayImg, 'GrayFig', 20 * MM_TO_PT, 200 * MM_TO_PT, 50.8 * MM_TO_PT, 33.8667 * MM_TO_PT);
      }
    }
    await fs.writeFile(path.join(FIXTURES_DIR, '13-text-book-bw-mono.pdf'), await doc.save());
  }

  // 14. Effective DPI from real print size (CTM) including a nested Form XObject:
  //     p1: img A (600x300) @ 144x72pt  = 300 DPI  -> pass
  //     p2: img A (600x300) @ 216x108pt = 200 DPI  -> medium (same unique image)
  //     p3: img B (600x600) @ 72x72pt   = 600 DPI  -> pass
  //     p4: img C (300x300) inside Form XObject @ 72pt, form painted at 2x -> 144pt = 150 DPI -> medium
  //     p5: img D (300x300) @ 145x145pt = 148.97 DPI -> error (<150)
  //     p6: img E (300x300) @ 144x144pt = 150 DPI -> medium (boundary)
  {
    const doc = await PDFDocument.create();
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const imgA = makeRawImageRef(doc, 600, 300, 'DeviceCMYK', 6);
    const imgB = makeRawImageRef(doc, 600, 600, 'DeviceCMYK', 7);
    const imgC = makeRawImageRef(doc, 300, 300, 'DeviceCMYK', 8);
    const imgD = makeRawImageRef(doc, 300, 300, 'DeviceCMYK', 9);
    const imgE = makeRawImageRef(doc, 300, 300, 'DeviceCMYK', 10);

    const p1 = doc.addPage([pageW, pageH]);
    drawRawImage(doc, p1, imgA, 'ImA', 50, 600, 144, 72);

    const p2 = doc.addPage([pageW, pageH]);
    drawRawImage(doc, p2, imgA, 'ImA', 50, 600, 216, 108);

    const p3 = doc.addPage([pageW, pageH]);
    drawRawImage(doc, p3, imgB, 'ImB', 50, 600, 72, 72);

    const p4 = doc.addPage([pageW, pageH]);
    // Form space is scaled 2x by the page CTM, so the form draws the 300px
    // image over 72pt in form space => 144pt (2in) on the page => 150 DPI.
    const formStream = doc.context.flateStream('q 72 0 0 72 25 300 cm /ImC Do Q\n', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 300, 300],
      Resources: doc.context.obj({ XObject: { ImC: imgC } }),
    });
    const formRef = doc.context.register(formStream);
    addXObjectToResources(doc, p4, 'FmC', formRef);
    appendContentOps(doc, p4, 'q 2 0 0 2 0 0 cm /FmC Do Q\n');

    const p5 = doc.addPage([pageW, pageH]);
    drawRawImage(doc, p5, imgD, 'ImD', 50, 600, 145, 145);

    const p6 = doc.addPage([pageW, pageH]);
    drawRawImage(doc, p6, imgE, 'ImE', 50, 600, 144, 144);

    await fs.writeFile(path.join(FIXTURES_DIR, '14-effective-dpi-scaled-and-form.pdf'), await doc.save());
  }

  // 15. Two separate XObjects with identical image bytes painted on pages 1-4:
  //     must be counted as ONE unique image with 4 occurrences (pages 1-4).
  {
    const doc = await PDFDocument.create();
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const refA = makeRawImageRef(doc, 300, 300, 'DeviceCMYK', 11);
    const refB = makeRawImageRef(doc, 300, 300, 'DeviceCMYK', 11);
    for (let i = 1; i <= 4; i++) {
      const p = doc.addPage([pageW, pageH]);
      drawRawImage(doc, p, i <= 2 ? refA : refB, `Dup${i <= 2 ? 'A' : 'B'}`, 50, 600, 72, 72); // 300 DPI
    }
    await fs.writeFile(path.join(FIXTURES_DIR, '15-duplicate-xobjects-same-content.pdf'), await doc.save());
  }

  // 16. Real glyph widths and text-matrix placement (regression for the false
  //     bleed rejection of narrow Arabic glyphs in the reference book):
  //     p1: 100 narrow "i" glyphs (real width ~267pt, naive 0.5em estimate 600pt)
  //         must stay inside the page and not require bleed.
  //     p2: raw-content text with Tm carrying the 12x scale (Tf=1): a
  //         multi-chunk TJ array must advance between chunks and stay inside.
  //     p3: raw-content Tj followed by a Td-displaced Tj must apply Td through
  //         the scaled text line matrix (second chunk lands at x ~260pt).
  {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(arialBytes, { subset: true });
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const ink = cmyk(0, 0, 0, 1);

    const p1 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p1, pageW, pageH);
    p1.drawText('i'.repeat(100), { x: 40, y: 760, size: 12, font, color: ink });

    const enc100 = font.encodeText('i'.repeat(100)).toString();
    const enc50 = font.encodeText('i'.repeat(50)).toString();

    const p2 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p2, pageW, pageH);
    p2.drawText('i', { x: 20, y: 820, size: 8, font, color: ink });
    const fontKey2 = firstFontResourceName(p2);
    appendContentOps(doc, p2, `BT ${fontKey2} 1 Tf 12 0 0 12 30 700 Tm [${enc100} -120 ${enc100}] TJ ET\n`);

    const p3 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p3, pageW, pageH);
    p3.drawText('i', { x: 20, y: 820, size: 8, font, color: ink });
    const fontKey3 = firstFontResourceName(p3);
    appendContentOps(doc, p3, `BT ${fontKey3} 1 Tf 12 0 0 12 20 650 Tm ${enc50} Tj 20 0 Td ${enc50} Tj ET\n`);

    await fs.writeFile(path.join(FIXTURES_DIR, '16-real-text-metrics-and-tj.pdf'), await doc.save());
  }

  // 17. Invisible / clipped / off-page elements near the trim edge must not be
  //     treated as printed content that requires bleed. TrimBox = BleedBox.
  //     p1: opacity-0 text at the right edge
  //     p2: text rendering mode 3 (invisible) at the right edge
  //     p3: rectangle covering the page painted through ca=0 ExtGState
  //     p4: oversized rectangle clipped down to 50x50pt, inset 7mm from the corner
  //     p5: rectangle entirely outside the page
  //     p6: full-page stroked rectangle clipped to 10x10pt, inset 7mm from the corner
  //     p7: pure white fill covering the page (ink-free)
  //     p8: pure white stroke around the page edge (ink-free)
  {
    const doc = await PDFDocument.create();
    doc.registerFontkit(fontkit);
    const font = await doc.embedFont(arialBytes, { subset: true });
    const pageW = 210 * MM_TO_PT;
    const pageH = 297 * MM_TO_PT;
    const ink = cmyk(0, 0, 0, 1);

    const p1 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p1, pageW, pageH);
    p1.drawText('INVISIBLE TEXT AT THE RIGHT EDGE', { x: pageW - 80, y: 20, size: 12, font, color: ink, opacity: 0 });

    const p2 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p2, pageW, pageH);
    p2.drawText('i', { x: 20, y: 820, size: 8, font, color: ink });
    const fontKey2 = firstFontResourceName(p2);
    const hiddenHex = font.encodeText('i'.repeat(140)).toString();
    appendContentOps(doc, p2, `BT ${fontKey2} 1 Tf 3 Tr 12 0 0 12 520 100 Tm ${hiddenHex} Tj 0 Tr ET\n`);

    const p3 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p3, pageW, pageH);
    addExtGState(doc, p3, 'GS0', { Type: 'ExtGState', ca: 0, CA: 0 });
    appendContentOps(doc, p3, `q /GS0 gs 0 0 0 1 k 0 0 ${pageW} ${pageH} re f Q\n`);

    const p4 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p4, pageW, pageH);
    appendContentOps(doc, p4, `q 20 20 50 50 re W n 0 0 0 1 k -50 -50 700 940 re f Q\n`);

    const p5 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p5, pageW, pageH);
    appendContentOps(doc, p5, `q 0 0 0 1 k -100 -100 50 50 re f Q\n`);

    const p6 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p6, pageW, pageH);
    appendContentOps(doc, p6, `q 20 20 10 10 re W n 0 0 0 1 k 0 0 700 900 re S Q\n`);

    // p7: pure white fill covering the page (no ink on paper)
    const p7 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p7, pageW, pageH);
    appendContentOps(doc, p7, `q 1 g 0 0 ${pageW} ${pageH} re f Q\n`);

    // p8: pure white stroke around the page edge (no ink on paper)
    const p8 = doc.addPage([pageW, pageH]);
    setEqualTrimBleedBoxes(p8, pageW, pageH);
    appendContentOps(doc, p8, `q 1 G 0 0 0 1 k 0 0 ${pageW} ${pageH} re S Q\n`);

    await fs.writeFile(path.join(FIXTURES_DIR, '17-invisible-clipped-offpage.pdf'), await doc.save());
  }

  // 18. Real edge artwork must still trigger INSUFFICIENT_BLEED even when it is
  //     produced through clipping and a Form XObject transform chain.
  //     p1: oversized fill clipped to the full page (1mm bleed only)
  //     p2: unit-square fill inside a Form with Matrix scaling to the page and
  //         painted through a translated CTM (tests CTM x FormMatrix order)
  {
    const doc = await PDFDocument.create();
    const trimW = 210 * MM_TO_PT;
    const trimH = 297 * MM_TO_PT;
    const bleed = 1 * MM_TO_PT;
    const mediaW = trimW + 2 * bleed;
    const mediaH = trimH + 2 * bleed;

    const addBoxes = (p) => {
      p.setMediaBox(0, 0, mediaW, mediaH);
      p.setBleedBox(0, 0, mediaW, mediaH);
      p.setTrimBox(bleed, bleed, trimW, trimH);
    };

    const p1 = doc.addPage([mediaW, mediaH]);
    addBoxes(p1);
    appendContentOps(doc, p1, `q 0 0 ${mediaW} ${mediaH} re W n 0 0 0 1 k -20 -20 ${mediaW + 40} ${mediaH + 40} re f Q\n`);

    const p2 = doc.addPage([mediaW, mediaH]);
    addBoxes(p2);
    const formStream = doc.context.flateStream('0 0 0 1 k 0 0 1 1 re f\n', {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 1, 1],
      Matrix: [mediaW, 0, 0, mediaH, 0, 0],
    });
    const formRef = doc.context.register(formStream);
    addXObjectToResources(doc, p2, 'FmFull', formRef);
    appendContentOps(doc, p2, 'q 1 0 0 1 5 7 cm /FmFull Do Q\n');

    await fs.writeFile(path.join(FIXTURES_DIR, '18-edge-artwork-clipped-and-form.pdf'), await doc.save());
  }

  console.log(`Generated 18 synthetic test fixtures in ${FIXTURES_DIR}`);
}

generateAll().catch((err) => {
  console.error(err);
  process.exit(1);
});

/**
 * SUHUF-PDF-PREFLIGHT-001
 * Local PDF Print Preflight Engine (Node.js & Browser compatible)
 * Uses pdfjs-dist (Apache-2.0) and pdf-lib (MIT) — 100% local processing.
 *
 * Accuracy notes (v1.1):
 *  - Images are identified as UNIQUE image resources (by object reference and by
 *    content fingerprint) and every placement is tracked as an OCCURRENCE.
 *  - Effective DPI is computed from the real placement size (CTM chain, including
 *    nested Form XObjects), not from the image's pixel dimensions alone.
 *  - Repeated problems of one image are aggregated into ONE issue listing all
 *    affected pages (with compact page ranges).
 *  - Small decorative images (icons/bullets/masks) are separated from essential
 *    content images: their quality notes are informational and never hide real
 *    quality problems of essential images.
 *  - Print profiles (text book B&W, picture book, colour print, large format,
 *    strict) tune DPI thresholds and colour expectations.
 *  - Missing/inadequate bleed is only an error/warning when painted content
 *    actually reaches the trim edge; otherwise it is an informational note.
 */

import { scanPdfPageContent, fingerprintBytes } from './pdf-content-parser.mjs';
import { createPdfImageAnalyzer } from './pdf-image-analyzer.mjs';

const PT_TO_MM = 25.4 / 72;
const MM_TO_PT = 72 / 25.4;
const PT_TO_IN = 1 / 72;

const STANDARD_SIZES_MM = [
  { name: 'A3', w: 297, h: 420 },
  { name: 'A4', w: 210, h: 297 },
  { name: 'A5', w: 148, h: 210 },
  { name: 'A6', w: 105, h: 148 },
  { name: 'B5', w: 176, h: 250 },
  { name: 'Letter', w: 215.9, h: 279.4 },
  { name: 'Legal', w: 215.9, h: 355.6 },
  { name: 'Tabloid', w: 279.4, h: 431.8 },
];

/**
 * The three print levels exposed by the UI (v1.2). All numeric limits are
 * defaults and can be overridden per call through `options`.
 *  - economic     : 150 DPI target, warning <150, error for actual images <75.
 *  - standard     : 300 DPI target, warning <300, error for actual images <150.
 *  - professional : 300 DPI target, warning <300, error for actual images <250,
 *                   strict colour audit.
 * RGB presence is never a warning by default at the economic level.
 */
export const PRINT_PROFILES = {
  economic: {
    targetDpi: 150,
    minDpiError: 75,
    minDpiWarning: 150,
    minBleedMm: 3,
    colorMode: 'cmyk',
    colorAudit: 'economic',
    rgbPolicy: 'info',
    spotSeverity: 'warning',
  },
  standard: {
    targetDpi: 300,
    minDpiError: 150,
    minDpiWarning: 300,
    minBleedMm: 3,
    colorMode: 'cmyk',
    colorAudit: 'standard',
    rgbPolicy: 'colored-warning',
    spotSeverity: 'warning',
  },
  professional: {
    targetDpi: 300,
    minDpiError: 250,
    minDpiWarning: 300,
    minBleedMm: 3,
    colorMode: 'cmyk',
    colorAudit: 'strict',
    rgbPolicy: 'colored-error',
    spotSeverity: 'error',
  },
};

/**
 * Deprecated v1.1 API names. Kept only so existing programmatic callers do
 * not break; the user interface offers the three levels above.
 */
export const LEGACY_PRINT_PROFILES = {
  text: { targetDpi: 300, minDpiError: 200, minDpiWarning: 300, minBleedMm: 3, colorMode: 'mono', colorAudit: 'legacy', rgbPolicy: 'info', spotSeverity: 'warning' },
  picture: { targetDpi: 300, minDpiError: 200, minDpiWarning: 300, minBleedMm: 3, colorMode: 'cmyk', colorAudit: 'legacy', rgbPolicy: 'colored-warning', spotSeverity: 'warning' },
  color: { targetDpi: 300, minDpiError: 150, minDpiWarning: 300, minBleedMm: 3, colorMode: 'cmyk', colorAudit: 'legacy', rgbPolicy: 'colored-warning', spotSeverity: 'warning' },
  large: { targetDpi: 150, minDpiError: 100, minDpiWarning: 150, minBleedMm: 3, colorMode: 'cmyk', colorAudit: 'legacy', rgbPolicy: 'colored-warning', spotSeverity: 'warning' },
  strict: { targetDpi: 300, minDpiError: 200, minDpiWarning: 300, minBleedMm: 5, colorMode: 'cmyk', colorAudit: 'legacy', rgbPolicy: 'colored-warning', spotSeverity: 'warning' },
};

export const DEFAULT_OPTIONS = {
  profileName: 'standard',
  targetDpi: 300,
  minDpiError: 150,
  minDpiWarning: 300,
  minBleedMm: 3,
  sizeToleranceMm: 1.5,
  consistencyToleranceMm: 0.5,
  colorMode: 'cmyk', // 'cmyk' | 'mono' (legacy text profile)
  colorAudit: 'standard',
  rgbPolicy: 'colored-warning',
  spotSeverity: 'warning',
  bleedPolicy: 'auto', // 'auto' (only when content reaches trim edge) | 'always'
  edgeToleranceMm: 1.5, // painted content within this distance from trim edge counts as reaching it
  decorativeMaxSizeMm: 25, // images printed at or below this largest dimension are decorative
};

export function resolveOptions(options = {}) {
  const requested = options.profileName;
  const profileKey = requested && (PRINT_PROFILES[requested] || LEGACY_PRINT_PROFILES[requested]) ? requested : null;
  const profile = profileKey ? PRINT_PROFILES[profileKey] || LEGACY_PRINT_PROFILES[profileKey] : null;
  return {
    ...DEFAULT_OPTIONS,
    ...(profile || {}),
    ...(profileKey ? { profileName: profileKey } : {}),
    ...options,
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function ptToMm(pt) {
  return round2(pt * PT_TO_MM);
}

/**
 * Compact page ranges: [1,2,3,5,7,8,10] -> "1-3, 5, 7-8, 10"
 */
export function formatPageRanges(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return '';
  const nums = Array.from(new Set(pages.filter((p) => Number.isFinite(p)).map((p) => Math.trunc(p)))).sort((a, b) => a - b);
  const parts = [];
  let start = nums[0];
  let prev = nums[0];
  for (let i = 1; i < nums.length; i++) {
    const n = nums[i];
    if (n === prev + 1) {
      prev = n;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = n;
    prev = n;
  }
  parts.push(start === prev ? `${start}` : `${start}-${prev}`);
  return parts.join(', ');
}

function detectStandardSize(widthMm, heightMm, toleranceMm = 1.5) {
  const minDim = Math.min(widthMm, heightMm);
  const maxDim = Math.max(widthMm, heightMm);
  for (const s of STANDARD_SIZES_MM) {
    if (Math.abs(minDim - s.w) <= toleranceMm && Math.abs(maxDim - s.h) <= toleranceMm) {
      return s.name;
    }
  }
  return 'Custom';
}

function getOrientation(widthMm, heightMm) {
  if (Math.abs(widthMm - heightMm) <= 0.5) return 'square';
  return heightMm > widthMm ? 'portrait' : 'landscape';
}

function parsePdfVersion(bytes) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 32));
  const match = head.match(/%PDF-(\d+\.\d+)/);
  return match ? match[1] : null;
}

function hasPdfHeader(bytes) {
  if (!bytes || bytes.length < 8) return false;
  // Allow leading whitespace/BOM before %PDF- (within first 1024 bytes per PDF spec)
  const slice = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 1024)));
  return slice.includes('%PDF-');
}

function resolveBox(pdfLib, pageNode, boxName) {
  const { PDFName, PDFArray, PDFNumber } = pdfLib;
  const raw = pageNode.lookup(PDFName.of(boxName));
  if (!raw || !(raw instanceof PDFArray) || raw.size() < 4) {
    return null;
  }
  const nums = [];
  for (let i = 0; i < 4; i++) {
    const val = pageNode.context.lookup(raw.get(i));
    if (val instanceof PDFNumber) {
      nums.push(val.asNumber());
    } else if (val && typeof val.asNumber === 'function') {
      nums.push(val.asNumber());
    } else {
      return null;
    }
  }
  const x1 = Math.min(nums[0], nums[2]);
  const y1 = Math.min(nums[1], nums[3]);
  const x2 = Math.max(nums[0], nums[2]);
  const y2 = Math.max(nums[1], nums[3]);
  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
    widthMm: ptToMm(x2 - x1),
    heightMm: ptToMm(y2 - y1),
  };
}

function decodePdfName(nameObj) {
  if (!nameObj) return 'Unknown';
  if (typeof nameObj.decodeText === 'function') return nameObj.decodeText();
  const str = String(nameObj.encodedName || nameObj.toString() || '');
  return str.startsWith('/') ? str.slice(1) : str;
}

function inspectColorSpaceObject(pdfLib, context, csObj, depth = 0) {
  if (!csObj || depth > 5) return [];
  const { PDFName, PDFArray, PDFDict, PDFNumber } = pdfLib;
  const resolved = context.lookup(csObj);

  if (resolved instanceof PDFName) {
    const name = decodePdfName(resolved);
    return [{ space: name, detail: name }];
  }

  if (resolved instanceof PDFArray && resolved.size() > 0) {
    const first = context.lookup(resolved.get(0));
    const typeName = first instanceof PDFName ? decodePdfName(first) : 'Unknown';

    if (typeName === 'ICCBased' && resolved.size() >= 2) {
      const stream = context.lookup(resolved.get(1));
      const dict = stream?.dict || (stream instanceof PDFDict ? stream : null);
      let n = null;
      if (dict) {
        const nObj = dict.lookup(PDFName.of('N'));
        if (nObj instanceof PDFNumber) n = nObj.asNumber();
      }
      const mapped =
        n === 1 ? 'ICCBased(Gray)' : n === 3 ? 'ICCBased(RGB)' : n === 4 ? 'ICCBased(CMYK)' : 'ICCBased';
      return [{ space: mapped, n, detail: mapped }];
    }

    if (typeName === 'Separation' && resolved.size() >= 2) {
      const spotObj = context.lookup(resolved.get(1));
      const spotName = spotObj instanceof PDFName ? decodePdfName(spotObj) : 'Spot';
      return [{ space: 'Separation', spotName, detail: `Separation(${spotName})` }];
    }

    if (typeName === 'DeviceN' && resolved.size() >= 2) {
      const namesArr = context.lookup(resolved.get(1));
      const inks = [];
      if (namesArr instanceof PDFArray) {
        for (let i = 0; i < namesArr.size(); i++) {
          const item = context.lookup(namesArr.get(i));
          if (item instanceof PDFName) inks.push(decodePdfName(item));
        }
      }
      return [{ space: 'DeviceN', inks, detail: `DeviceN(${inks.join(', ')})` }];
    }

    if (typeName === 'Indexed' && resolved.size() >= 2) {
      const base = inspectColorSpaceObject(pdfLib, context, resolved.get(1), depth + 1);
      return [{ space: 'Indexed', base, detail: `Indexed(${base.map((b) => b.detail).join('+')})` }];
    }

    return [{ space: typeName, detail: typeName }];
  }

  return [];
}

function inspectResourcesRecursive(pdfLib, context, resourcesObj, visitedRefs, fontResults, colorSpaceResults) {
  if (!resourcesObj) return;
  const { PDFName, PDFDict } = pdfLib;
  const resources = context.lookup(resourcesObj);
  if (!(resources instanceof PDFDict)) return;

  // 1. Fonts
  const fontDict = resources.lookup(PDFName.of('Font'));
  if (fontDict instanceof PDFDict) {
    for (const [key, val] of fontDict.entries()) {
      const fDict = context.lookup(val);
      if (!(fDict instanceof PDFDict)) continue;

      const uniqueId = val?.toString ? val.toString() : decodePdfName(key);
      if (visitedRefs.has(`font:${uniqueId}`)) continue;
      visitedRefs.add(`font:${uniqueId}`);

      const subtypeObj = fDict.lookup(PDFName.of('Subtype'));
      const subtype = subtypeObj instanceof PDFName ? decodePdfName(subtypeObj) : 'Unknown';
      const baseFontObj = fDict.lookup(PDFName.of('BaseFont'));
      const baseFont = baseFontObj instanceof PDFName ? decodePdfName(baseFontObj) : decodePdfName(key);

      let embedded = false;
      let embedType = 'not_embedded';

      if (subtype === 'Type3') {
        embedded = true;
        embedType = 'type3';
      } else {
        let descriptor = fDict.lookup(PDFName.of('FontDescriptor'));
        if (!(descriptor instanceof PDFDict) && subtype === 'Type0') {
          const descendants = fDict.lookup(PDFName.of('DescendantFonts'));
          const descArr = context.lookup(descendants);
          if (descArr && typeof descArr.get === 'function' && descArr.size() > 0) {
            const cidFont = context.lookup(descArr.get(0));
            if (cidFont instanceof PDFDict) {
              descriptor = cidFont.lookup(PDFName.of('FontDescriptor'));
            }
          }
        }

        if (descriptor instanceof PDFDict) {
          const ff1 = descriptor.lookup(PDFName.of('FontFile'));
          const ff2 = descriptor.lookup(PDFName.of('FontFile2'));
          const ff3 = descriptor.lookup(PDFName.of('FontFile3'));
          if (ff1 || ff2 || ff3) {
            embedded = true;
            const isSubset = /^[A-Z]{6}\+/.test(baseFont);
            embedType = isSubset ? 'embedded_subset' : 'embedded_full';
          }
        }
      }

      fontResults.push({
        objectId: uniqueId,
        name: baseFont,
        subtype,
        embedded,
        embedType,
      });
    }
  }

  // 2. Named ColorSpaces in Resources
  const csDict = resources.lookup(PDFName.of('ColorSpace'));
  if (csDict instanceof PDFDict) {
    for (const [, val] of csDict.entries()) {
      const detected = inspectColorSpaceObject(pdfLib, context, val);
      for (const item of detected) colorSpaceResults.push(item);
    }
  }

  // 3. XObjects (Images ColorSpace + Form XObjects recursion)
  const xObjDict = resources.lookup(PDFName.of('XObject'));
  if (xObjDict instanceof PDFDict) {
    for (const [, val] of xObjDict.entries()) {
      const refStr = val?.toString ? val.toString() : null;
      if (refStr && visitedRefs.has(`xobj:${refStr}`)) continue;
      if (refStr) visitedRefs.add(`xobj:${refStr}`);

      const xStream = context.lookup(val);
      const xDict = xStream?.dict || (xStream instanceof PDFDict ? xStream : null);
      if (!xDict) continue;

      const subtypeObj = xDict.lookup(PDFName.of('Subtype'));
      const subtype = subtypeObj instanceof PDFName ? decodePdfName(subtypeObj) : '';

      if (subtype === 'Image') {
        const csVal = xDict.lookup(PDFName.of('ColorSpace'));
        if (csVal) {
          const detected = inspectColorSpaceObject(pdfLib, context, csVal);
          for (const item of detected) colorSpaceResults.push(item);
        }
      } else if (subtype === 'Form') {
        const nestedRes = xDict.lookup(PDFName.of('Resources'));
        if (nestedRes) {
          inspectResourcesRecursive(pdfLib, context, nestedRes, visitedRefs, fontResults, colorSpaceResults);
        }
      }
    }
  }
}

function scanContentStreamColorOps(pdfLib, context, contentsObj, colorSpaceResults) {
  if (!contentsObj) return;
  const { PDFArray, PDFRawStream, decodePDFRawStream } = pdfLib;
  const resolved = context.lookup(contentsObj);
  const streams = [];
  if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i++) {
      const item = context.lookup(resolved.get(i));
      if (item instanceof PDFRawStream) streams.push(item);
    }
  } else if (resolved instanceof PDFRawStream) {
    streams.push(resolved);
  }

  for (const st of streams) {
    try {
      const decoded = decodePDFRawStream(st).decode();
      const text = new TextDecoder('latin1').decode(decoded);
      // Match PDF color operators as standalone tokens (not inside strings/names)
      if (/(?:^|\s)\d*\.?\d+\s+\d*\.?\d+\s+\d*\.?\d+\s+(?:rg|RG)(?:\s|$)/.test(text)) {
        colorSpaceResults.push({ space: 'DeviceRGB', detail: 'DeviceRGB' });
      }
      if (/(?:^|\s)\d*\.?\d+\s+\d*\.?\d+\s+\d*\.?\d+\s+\d*\.?\d+\s+(?:k|K)(?:\s|$)/.test(text)) {
        colorSpaceResults.push({ space: 'DeviceCMYK', detail: 'DeviceCMYK' });
      }
      if (/(?:^|\s)\d*\.?\d+\s+(?:g|G)(?:\s|$)/.test(text)) {
        colorSpaceResults.push({ space: 'DeviceGray', detail: 'DeviceGray' });
      }
    } catch {
      // Ignore undecodable streams
    }
  }
}

function classifyColorSpaces(rawColorSpaces) {
  const summary = new Set();
  const spotColors = new Set();
  let hasRGB = false;
  let hasCMYK = false;
  let hasGray = false;
  let hasSpot = false;

  for (const cs of rawColorSpaces) {
    const s = cs.space;
    summary.add(cs.detail || s);
    if (s === 'DeviceRGB' || s === 'CalRGB' || s === 'ICCBased(RGB)') {
      hasRGB = true;
    } else if (s === 'DeviceCMYK' || s === 'ICCBased(CMYK)') {
      hasCMYK = true;
    } else if (s === 'DeviceGray' || s === 'CalGray' || s === 'ICCBased(Gray)') {
      hasGray = true;
    } else if (s === 'Separation') {
      hasSpot = true;
      if (cs.spotName && cs.spotName !== 'All' && cs.spotName !== 'None') {
        spotColors.add(cs.spotName);
      }
    } else if (s === 'DeviceN') {
      hasSpot = true;
      for (const ink of cs.inks || []) {
        spotColors.add(ink);
      }
    } else if (s === 'Indexed' && Array.isArray(cs.base)) {
      const nested = classifyColorSpaces(cs.base);
      if (nested.hasRGB) hasRGB = true;
      if (nested.hasCMYK) hasCMYK = true;
      if (nested.hasGray) hasGray = true;
      if (nested.hasSpot) hasSpot = true;
      for (const sc of nested.spotColors) spotColors.add(sc);
    }
  }

  return {
    spaces: Array.from(summary),
    spotColors: Array.from(spotColors),
    hasRGB,
    hasCMYK,
    hasGray,
    hasSpot,
  };
}

function mapPermissions(permsArray, pdfjsLib) {
  if (!Array.isArray(permsArray)) return null;
  const P = pdfjsLib.PermissionFlag || {};
  const set = new Set(permsArray);
  return {
    print: P.PRINT !== undefined ? set.has(P.PRINT) : null,
    printHighQuality: P.PRINT_HIGH_QUALITY !== undefined ? set.has(P.PRINT_HIGH_QUALITY) : null,
    copy: P.COPY !== undefined ? set.has(P.COPY) : null,
    modifyContents: P.MODIFY_CONTENTS !== undefined ? set.has(P.MODIFY_CONTENTS) : null,
  };
}

/**
 * Decide whether painted content reaches the trim edge (and therefore needs bleed).
 * Content that stays safely inside the trim area does not require bleed artwork.
 */
function contentReachesTrimEdge(contentBBox, boxes, toleranceMm) {
  if (!contentBBox) return false;
  const trim = boxes.trimBox || boxes.cropBox || boxes.mediaBox;
  if (!trim) return false;
  // Only the part of the content inside the visible page area can be printed.
  // Elements entirely outside the page (common leftovers in InDesign exports)
  // must not trigger bleed requirements.
  const visible = boxes.cropBox || boxes.mediaBox;
  let probe = contentBBox;
  if (visible) {
    probe = {
      minX: Math.max(contentBBox.minX, visible.x),
      minY: Math.max(contentBBox.minY, visible.y),
      maxX: Math.min(contentBBox.maxX, visible.x + visible.width),
      maxY: Math.min(contentBBox.maxY, visible.y + visible.height),
    };
    if (probe.minX > probe.maxX || probe.minY > probe.maxY) return false;
  }
  const tolPt = toleranceMm * MM_TO_PT;
  // No overlap with the trim area at all -> content is outside/irrelevant.
  if (
    probe.maxX < trim.x ||
    probe.minX > trim.x + trim.width ||
    probe.maxY < trim.y ||
    probe.minY > trim.y + trim.height
  ) {
    return false;
  }
  return (
    probe.minX <= trim.x + tolPt ||
    probe.maxX >= trim.x + trim.width - tolPt ||
    probe.minY <= trim.y + tolPt ||
    probe.maxY >= trim.y + trim.height - tolPt
  );
}

function evaluatePageTrimAndBleed(boxes, opts, reachesEdge) {
  const trim = boxes.trimBox || boxes.cropBox || boxes.mediaBox;
  const outer = boxes.bleedBox || boxes.mediaBox;
  if (!trim || !outer) {
    return {
      status: 'unsupported',
      marginsMm: null,
      reachesTrimEdge: false,
      bleedRequired: false,
      enoughBleed: false,
      note: 'BOXES_UNAVAILABLE',
    };
  }

  const left = ptToMm(trim.x - outer.x);
  const bottom = ptToMm(trim.y - outer.y);
  const right = ptToMm(outer.x + outer.width - (trim.x + trim.width));
  const top = ptToMm(outer.y + outer.height - (trim.y + trim.height));
  const minMargin = Math.min(left, right, top, bottom);
  const enoughBleed = minMargin >= opts.minBleedMm - 0.1;
  const bleedRequired = reachesEdge || opts.bleedPolicy === 'always';
  const boxesMissing = !boxes.explicitTrimBox || !boxes.explicitBleedBox;
  const bb = boxes.bleedBox;
  const trimEqualsBleed = !!(
    boxes.explicitTrimBox &&
    boxes.explicitBleedBox &&
    bb &&
    Math.abs(trim.x - bb.x) < 0.01 &&
    Math.abs(trim.y - bb.y) < 0.01 &&
    Math.abs(trim.x + trim.width - (bb.x + bb.width)) < 0.01 &&
    Math.abs(trim.y + trim.height - (bb.y + bb.height)) < 0.01
  );

  let status = 'pass';
  let note = 'OK';
  if (bleedRequired) {
    if (!enoughBleed) {
      status = 'error';
      note = 'INSUFFICIENT_BLEED';
    } else if (boxesMissing) {
      status = 'warning';
      note = 'MISSING_BOX_WITH_EDGE_CONTENT';
    }
  } else if (boxesMissing) {
    // Content stays inside the trim area: bleed is not physically required.
    // A missing/equal TrimBox & BleedBox is not an error by itself.
    status = 'info';
    note = 'BLEED_NOT_REQUIRED';
  }

  return {
    status,
    marginsMm: { top, right, bottom, left, min: minMargin },
    reachesTrimEdge: reachesEdge,
    bleedRequired,
    enoughBleed,
    trimEqualsBleed,
    explicitTrimBox: boxes.explicitTrimBox,
    explicitBleedBox: boxes.explicitBleedBox,
    note,
  };
}

export async function analyzePdf({
  bytes,
  fileName = 'document.pdf',
  fileSize = null,
  options = {},
  pdfjsLib,
  pdfLib,
}) {
  const opts = resolveOptions(options);
  const actualSize = fileSize ?? (bytes ? bytes.byteLength : 0);
  const startedAt = Date.now();
  const imageAnalyzer = pdfLib ? createPdfImageAnalyzer(pdfLib) : null;

  const report = {
    meta: {
      tool: 'SUHUF-PDF-PREFLIGHT-001',
      engineVersion: '1.2.0',
      fileName,
      fileSizeBytes: actualSize,
      analyzedAt: new Date().toISOString(),
      durationMs: 0,
      localOnly: true,
      pdfVersion: null,
      profileName: opts.profileName,
    },
    options: opts,
    overallStatus: 'pass', // 'pass' | 'warning' | 'error'
    checks: {
      integrityAndSecurity: { status: 'pass', encrypted: false, passwordRequired: false, permissions: null, detail: null },
      pageCountAndSizes: { status: 'pass', numPages: 0, sizesConsistent: true },
      fonts: { status: 'pass', totalFonts: 0, embeddedCount: 0, unembeddedCount: 0, declaredUnembeddedCount: 0, usedFontsCount: 0 },
      images: {
        status: 'pass',
        totalImages: 0, // unique images (backward-compatible alias of uniqueImages)
        uniqueImages: 0,
        totalPlacements: 0,
        occurrences: 0,
        lowDpiCount: 0,
        mediumDpiCount: 0,
        okDpiCount: 0,
        decorativeFlaggedCount: 0,
        masksCount: 0,
        actualImages: 0,
        auxiliaryImages: 0,
        decorativeImages: 0,
        pixelAnalysisIncompleteCount: 0,
        minDpiFound: null,
        minDpiAllImages: null,
      },
      colorSpaces: {
        status: 'pass',
        spaces: [],
        hasRGB: false,
        hasCMYK: false,
        hasGray: false,
        hasSpot: false,
        spotColors: [],
        rgbAnalysis: { blackPages: [], neutralGrayPages: [], coloredPages: [], unknownPages: [], sources: [] },
      },
      trimAndBleed: {
        status: 'pass',
        missingTrimBoxPages: [],
        missingBleedBoxPages: [],
        insufficientBleedPages: [],
        bleedNotRequiredPages: [],
        reachesTrimEdgePages: [],
      },
      advancedUnsupported: {
        status: 'unsupported',
        features: [
          'TOTAL_INK_COVERAGE_TAC',
          'OVERPRINT_SIMULATION',
          'HAIRLINE_STROKE_CHECK',
          'TRANSPARENCY_FLATTENING_CHECK',
        ],
      },
    },
    issues: [], // { severity: 'error' | 'warning' | 'info' | 'unsupported', code, category, pages: number[], pageRanges: string, details: object }
    pages: [],
    fonts: [],
    images: [], // unique images with their placement occurrences
  };

  const addIssue = (severity, code, category, pages = [], details = {}) => {
    const sortedPages = Array.from(new Set(pages)).sort((a, b) => a - b);
    report.issues.push({
      severity,
      code,
      category,
      pages: sortedPages,
      pageRanges: formatPageRanges(sortedPages),
      details,
    });
  };

  // 1. Basic file validation
  if (!bytes || bytes.byteLength === 0) {
    report.checks.integrityAndSecurity.status = 'error';
    report.checks.integrityAndSecurity.detail = 'EMPTY_FILE';
    addIssue('error', 'FILE_EMPTY', 'integrity', []);
    markContentChecksUnsupported(report, 'FILE_UNREADABLE');
    finalizeOverallStatus(report, startedAt);
    return report;
  }

  if (!hasPdfHeader(bytes)) {
    report.checks.integrityAndSecurity.status = 'error';
    report.checks.integrityAndSecurity.detail = 'INVALID_PDF_HEADER';
    addIssue('error', 'FILE_INVALID_HEADER', 'integrity', []);
    markContentChecksUnsupported(report, 'FILE_UNREADABLE');
    finalizeOverallStatus(report, startedAt);
    return report;
  }

  report.meta.pdfVersion = parsePdfVersion(bytes);

  // 2. Load with pdfjs-dist (handles corruption and encryption detection)
  let pdfjsDoc = null;
  let loadingTask = null;
  try {
    const dataCopy = new Uint8Array(bytes);
    loadingTask = pdfjsLib.getDocument({
      data: dataCopy,
      verbosity: 0,
      isEvalSupported: false,
    });
    pdfjsDoc = await loadingTask.promise;
  } catch (err) {
    const isPassword =
      err?.name === 'PasswordException' ||
      err?.code === 1 ||
      err?.code === 2 ||
      /password/i.test(err?.message || '');

    if (isPassword) {
      report.checks.integrityAndSecurity.status = 'error';
      report.checks.integrityAndSecurity.encrypted = true;
      report.checks.integrityAndSecurity.passwordRequired = true;
      report.checks.integrityAndSecurity.detail = 'PASSWORD_PROTECTED';
      addIssue('error', 'ENCRYPTED_PASSWORD_REQUIRED', 'security', [], {
        message: err?.message || 'Password required',
      });
      markContentChecksUnsupported(report, 'ENCRYPTED_CONTENT_UNREADABLE');
    } else {
      report.checks.integrityAndSecurity.status = 'error';
      report.checks.integrityAndSecurity.detail = 'CORRUPT_PDF';
      addIssue('error', 'FILE_CORRUPT', 'integrity', [], {
        message: err?.message || 'Corrupt PDF',
      });
      markContentChecksUnsupported(report, 'CORRUPT_CONTENT_UNREADABLE');
    }

    if (loadingTask) {
      try {
        await loadingTask.destroy();
      } catch {}
    }
    finalizeOverallStatus(report, startedAt);
    return report;
  }

  // 3. Check encryption / permissions on opened pdfjsDoc
  let permissions = null;
  try {
    const rawPerms = await pdfjsDoc.getPermissions();
    if (rawPerms !== null) {
      report.checks.integrityAndSecurity.encrypted = true;
      permissions = mapPermissions(rawPerms, pdfjsLib);
      report.checks.integrityAndSecurity.permissions = permissions;
      report.checks.integrityAndSecurity.status = 'warning';
      report.checks.integrityAndSecurity.detail = 'ENCRYPTED_WITH_RESTRICTIONS';
      addIssue('warning', 'ENCRYPTED_RESTRICTIONS', 'security', [], { permissions });
    }
  } catch {
    // getPermissions not critical
  }

  // 4. Load with pdf-lib for low-level dictionary inspection (boxes, fonts, colorspaces, images)
  let pdfLibDoc = null;
  let pdfLibError = null;
  try {
    pdfLibDoc = await pdfLib.PDFDocument.load(bytes, {
      ignoreEncryption: true,
      throwOnInvalidObject: false,
      updateMetadata: false,
    });
    if (pdfLibDoc.isEncrypted && !report.checks.integrityAndSecurity.encrypted) {
      report.checks.integrityAndSecurity.encrypted = true;
      report.checks.integrityAndSecurity.status = 'warning';
      report.checks.integrityAndSecurity.detail = 'ENCRYPTED_WITH_RESTRICTIONS';
      addIssue('warning', 'ENCRYPTED_RESTRICTIONS', 'security', [], { permissions });
    }
  } catch (err) {
    pdfLibError = err?.message || 'pdf-lib parse error';
  }

  // 5. Inspect pages
  const numPages = pdfjsDoc.numPages;
  report.checks.pageCountAndSizes.numPages = numPages;
  if (numPages === 0) {
    report.checks.pageCountAndSizes.status = 'error';
    addIssue('error', 'NO_PAGES', 'pages', []);
  }

  const allFontsMap = new Map(); // key -> { ..., pages: Set }
  const docColorSpaces = [];
  const docRgbUsage = [];
  const allOccurrences = [];
  const pageSizeSignatures = [];

  for (let pageNum = 1; pageNum <= numPages; pageNum++) {
    const page = await pdfjsDoc.getPage(pageNum);
    const view = page.view || [0, 0, 0, 0];
    const rotate = (((page.rotate || 0) % 360) + 360) % 360;
    const rawW = Math.abs(view[2] - view[0]);
    const rawH = Math.abs(view[3] - view[1]);
    const effectiveWPt = rotate === 90 || rotate === 270 ? rawH : rawW;
    const effectiveHPt = rotate === 90 || rotate === 270 ? rawW : rawH;
    const widthMm = ptToMm(effectiveWPt);
    const heightMm = ptToMm(effectiveHPt);
    const orientation = getOrientation(widthMm, heightMm);
    const standardSize = detectStandardSize(widthMm, heightMm, opts.sizeToleranceMm);

    let boxes = {
      mediaBox: { x: view[0], y: view[1], width: rawW, height: rawH, widthMm: ptToMm(rawW), heightMm: ptToMm(rawH) },
      cropBox: null,
      trimBox: null,
      bleedBox: null,
      artBox: null,
      explicitTrimBox: false,
      explicitBleedBox: false,
    };

    const pageFonts = [];
    const pageRawColorSpaces = [];
    let contentBBox = null;
    let scanImages = [];
    let pageRgbUsage = [];
    let pageFontUsage = [];
    let scanError = null;

    if (pdfLibDoc && pageNum <= pdfLibDoc.getPageCount()) {
      const libPage = pdfLibDoc.getPage(pageNum - 1);
      const node = libPage.node;
      const mb = resolveBox(pdfLib, node, 'MediaBox') || boxes.mediaBox;
      const cb = resolveBox(pdfLib, node, 'CropBox');
      const tb = resolveBox(pdfLib, node, 'TrimBox');
      const bb = resolveBox(pdfLib, node, 'BleedBox');
      const ab = resolveBox(pdfLib, node, 'ArtBox');

      boxes = {
        mediaBox: mb,
        cropBox: cb,
        trimBox: tb,
        bleedBox: bb,
        artBox: ab,
        explicitTrimBox: tb !== null,
        explicitBleedBox: bb !== null,
      };

      const res = node.lookup(pdfLib.PDFName.of('Resources'));
      if (res) {
        inspectResourcesRecursive(pdfLib, pdfLibDoc.context, res, new Set(), pageFonts, pageRawColorSpaces);
      }
      scanContentStreamColorOps(pdfLib, pdfLibDoc.context, node.lookup(pdfLib.PDFName.of('Contents')), pageRawColorSpaces);

      // Placement-accurate image scan + painted content bounding box.
      try {
        const scanned = scanPdfPageContent({
          pdfLib,
          context: pdfLibDoc.context,
          pageNode: node,
          pageNumber: pageNum,
          inspectColorSpace: (csObj) => inspectColorSpaceObject(pdfLib, pdfLibDoc.context, csObj),
          pageBox: boxes.mediaBox,
          imageAnalyzer,
        });
        contentBBox = scanned.contentBBox;
        scanImages = scanned.images;
        pageRgbUsage = scanned.rgbUsage || [];
        pageFontUsage = scanned.fontUsage || [];
        for (const im of scanImages) {
          for (const cs of im.colorSpaces) {
            if (cs && cs.space) pageRawColorSpaces.push(cs);
          }
        }
      } catch (err) {
        // Never turn an interpreter failure into a silent "pass": the page is
        // recorded as unverified and reported below.
        scanError = err?.message || String(err);
      }
    }

    for (const f of pageFonts) {
      const fKey = f.objectId || `${f.name}|${f.subtype}|${f.embedType}`;
      if (!allFontsMap.has(fKey)) {
        allFontsMap.set(fKey, {
          ...f,
          pages: new Set(),
          selected: false,
          selectionCount: 0,
          shows: 0,
          nonWhitespaceRuns: 0,
          whitespaceRuns: 0,
          invisibleRuns: 0,
          clippedRuns: 0,
          nonPaintingRuns: 0,
          usedForClipping: false,
          visiblyUsed: false,
          usedPages: new Set(),
          visiblePages: new Set(),
          resourceNames: new Set(),
        });
      }
      allFontsMap.get(fKey).pages.add(pageNum);
    }
    for (const u of pageFontUsage) {
      let f = allFontsMap.get(u.objectId);
      if (!f) {
        f = {
          objectId: u.objectId,
          name: u.baseFont,
          subtype: u.subtype,
          embedded: false,
          embedType: 'not_embedded',
          pages: new Set(),
          selected: false,
          selectionCount: 0,
          shows: 0,
          nonWhitespaceRuns: 0,
          whitespaceRuns: 0,
          invisibleRuns: 0,
          clippedRuns: 0,
          nonPaintingRuns: 0,
          usedForClipping: false,
          visiblyUsed: false,
          usedPages: new Set(),
          visiblePages: new Set(),
          resourceNames: new Set(),
        };
        allFontsMap.set(u.objectId, f);
      }
      f.selected = f.selected || u.selected;
      f.selectionCount += u.selectionCount || 0;
      f.shows += u.shows || 0;
      f.nonWhitespaceRuns += u.nonWhitespaceRuns || 0;
      f.whitespaceRuns += u.whitespaceRuns || 0;
      f.invisibleRuns += u.invisibleRuns || 0;
      f.clippedRuns += u.clippedRuns || 0;
      f.nonPaintingRuns += u.nonPaintingRuns || 0;
      f.usedForClipping = f.usedForClipping || !!u.usedForClipping;
      f.visiblyUsed = f.visiblyUsed || !!u.visiblyUsed;
      if (u.used) f.usedPages.add(pageNum);
      if (u.visiblyUsed) f.visiblePages.add(pageNum);
      for (const rn of u.resourceNames || []) f.resourceNames.add(rn);
    }
    for (const u of pageRgbUsage) docRgbUsage.push({ ...u, page: pageNum, values: u.values.slice() });

    // Image occurrences on this page: effective DPI from real print size (CTM).
    const pageOccurrences = [];
    for (const im of scanImages) {
      const ctm = im.ctm;
      const renderedWPt = Math.hypot(ctm[0], ctm[1]);
      const renderedHPt = Math.hypot(ctm[2], ctm[3]);
      if (!(renderedWPt > 0.01) || !(renderedHPt > 0.01)) continue;
      if (!(im.pixelWidth > 0) || !(im.pixelHeight > 0)) continue;

      const dpiX = round2(im.pixelWidth / (renderedWPt * PT_TO_IN));
      const dpiY = round2(im.pixelHeight / (renderedHPt * PT_TO_IN));
      const effectiveDpi = round2(Math.min(dpiX, dpiY));
      const distorted = Math.max(dpiX, dpiY) > 0 && Math.abs(dpiX - dpiY) / Math.max(dpiX, dpiY) > 0.15;

      const imageKey = im.fingerprint ? `fp:${im.pixelWidth}x${im.pixelHeight}:${im.isMask ? 'm' : 'i'}:${im.fingerprint}` : `ref:${im.ref || im.name}`;

      const occ = {
        page: pageNum,
        imageKey,
        inline: im.inline,
        isMask: im.isMask,
        pixelWidth: im.pixelWidth,
        pixelHeight: im.pixelHeight,
        printWidthMm: ptToMm(renderedWPt),
        printHeightMm: ptToMm(renderedHPt),
        printWidthPt: round2(renderedWPt),
        printHeightPt: round2(renderedHPt),
        dpiX,
        dpiY,
        effectiveDpi,
        distorted,
      };
      pageOccurrences.push(occ);
      allOccurrences.push(occ);
    }

    // Merge page-local occurrences into unique images (stable order of first appearance).
    for (const occ of pageOccurrences) {
      let img = report.images.find((x) => x._key === occ.imageKey);
      if (!img) {
        img = {
          _key: occ.imageKey,
          id: `IMG-${report.images.length + 1}`,
          pixelWidth: occ.pixelWidth,
          pixelHeight: occ.pixelHeight,
          isMask: occ.isMask,
          inline: occ.inline,
          pages: [],
          occurrenceCount: 0,
          occurrences: [],
          role: 'essential',
          status: 'pass',
        };
        report.images.push(img);
      }
      if (!img.pages.includes(occ.page)) img.pages.push(occ.page);
      img.occurrenceCount += 1;
    }

    docColorSpaces.push(...pageRawColorSpaces);
    const pageColorSummary = classifyColorSpaces(pageRawColorSpaces);

    // Trim & Bleed calculation based on whether content reaches the trim edge.
    const reachesEdge = contentReachesTrimEdge(contentBBox, boxes, opts.edgeToleranceMm);
    const bleedInfo = evaluatePageTrimAndBleed(boxes, opts, reachesEdge);

    pageSizeSignatures.push({
      page: pageNum,
      widthMm,
      heightMm,
      orientation,
      standardSize,
    });

    report.pages.push({
      page: pageNum,
      widthMm,
      heightMm,
      widthPt: round2(effectiveWPt),
      heightPt: round2(effectiveHPt),
      rotate,
      orientation,
      standardSize,
      boxes,
      contentBBox: contentBBox
        ? {
            minX: round2(contentBBox.minX),
            minY: round2(contentBBox.minY),
            maxX: round2(contentBBox.maxX),
            maxY: round2(contentBBox.maxY),
          }
        : null,
      bleed: bleedInfo,
      fontsCount: pageFonts.length,
      unembeddedFonts: pageFonts.filter((f) => !f.embedded).map((f) => f.name),
      imagesCount: pageOccurrences.length,
      uniqueImagesOnPage: new Set(pageOccurrences.map((o) => o.imageKey)).size,
      minDpi: null, // filled after image classification
      colorSpaces: pageColorSummary,
    });

    // Release pdfjs page resources early (important for very large books).
    try {
      page.cleanup();
    } catch {}
  }

  try {
    await loadingTask.destroy();
  } catch {}

  // 5b. Classify unique images (essential vs decorative) and evaluate their occurrences.
  for (const img of report.images) {
    img.occurrences = allOccurrences.filter((o) => o.imageKey === img._key);
    const printDims = img.occurrences.map((o) => Math.max(o.printWidthMm, o.printHeightMm));
    const maxPrintDimMm = printDims.length ? Math.max(...printDims) : 0;
    img.maxPrintDimensionMm = round2(maxPrintDimMm);
    img.role = img.isMask || maxPrintDimMm <= opts.decorativeMaxSizeMm ? 'decorative' : 'essential';
    img.decorativeReason = img.isMask
      ? 'mask'
      : img.role === 'decorative'
        ? 'small_print_size'
        : null;

    const essential = img.role === 'essential';
    let hasLow = false;
    let hasMedium = false;
    let hasDistorted = false;
    for (const occ of img.occurrences) {
      if (occ.isMask) {
        occ.status = 'ok';
        continue;
      }
      if (occ.effectiveDpi < opts.minDpiError) {
        occ.status = 'low';
        hasLow = true;
      } else if (occ.effectiveDpi < opts.minDpiWarning) {
        occ.status = 'medium';
        hasMedium = true;
      } else {
        occ.status = 'ok';
      }
      if (occ.distorted) hasDistorted = true;
    }

    const dpiValues = img.occurrences.filter((o) => !o.isMask).map((o) => o.effectiveDpi);
    img.minEffectiveDpi = dpiValues.length ? Math.min(...dpiValues) : null;
    img.maxEffectiveDpi = dpiValues.length ? Math.max(...dpiValues) : null;

    if (img.isMask) {
      img.status = 'pass';
    } else if (essential) {
      img.status = hasLow ? 'error' : hasMedium || hasDistorted ? 'warning' : 'pass';
    } else {
      img.status = hasLow || hasMedium || hasDistorted ? 'info' : 'pass';
    }
  }

  // Fill per-page image statistics now that roles are known.
  for (const p of report.pages) {
    const occs = allOccurrences.filter((o) => o.page === p.page);
    const essentialOccs = occs.filter((o) => !o.isMask && report.images.find((im) => im._key === o.imageKey)?.role === 'essential');
    p.minDpi = essentialOccs.length ? Math.min(...essentialOccs.map((o) => o.effectiveDpi)) : null;
  }

  // 6. Page size mismatch check
  if (pageSizeSignatures.length > 1) {
    const base = pageSizeSignatures[0];
    const mismatchedPages = [];
    for (let i = 1; i < pageSizeSignatures.length; i++) {
      const p = pageSizeSignatures[i];
      if (
        Math.abs(p.widthMm - base.widthMm) > opts.consistencyToleranceMm ||
        Math.abs(p.heightMm - base.heightMm) > opts.consistencyToleranceMm ||
        p.orientation !== base.orientation
      ) {
        mismatchedPages.push(p);
      }
    }
    if (mismatchedPages.length > 0) {
      report.checks.pageCountAndSizes.sizesConsistent = false;
      report.checks.pageCountAndSizes.status = 'warning';
      addIssue(
        'warning',
        'PAGE_SIZE_MISMATCH',
        'pages',
        mismatchedPages.map((p) => p.page),
        {
          baseSize: `${base.widthMm}x${base.heightMm}mm (${base.orientation})`,
          mismatched: mismatchedPages.map((p) => ({
            page: p.page,
            size: `${p.widthMm}x${p.heightMm}mm`,
            orientation: p.orientation,
            standardSize: p.standardSize,
          })),
        }
      );
    }
  }

  // 7. Fonts summary & issues
  if (pdfLibDoc === null) {
    report.checks.fonts.status = 'unsupported';
    addIssue('unsupported', 'FONT_INSPECTION_UNAVAILABLE', 'fonts', [], { reason: pdfLibError });
  } else {
    const fontList = Array.from(allFontsMap.values()).map((f) => ({
      name: f.name,
      subtype: f.subtype,
      embedded: f.embedded,
      embedType: f.embedType,
      pages: Array.from(f.pages).sort((a, b) => a - b),
    }));
    report.fonts = fontList;
    report.checks.fonts.totalFonts = fontList.length;
    report.checks.fonts.embeddedCount = fontList.filter((f) => f.embedded).length;
    const unembedded = fontList.filter((f) => !f.embedded);
    report.checks.fonts.unembeddedCount = unembedded.length;

    if (unembedded.length > 0) {
      report.checks.fonts.status = 'error';
      for (const uf of unembedded) {
        addIssue('error', 'FONT_NOT_EMBEDDED', 'fonts', uf.pages, {
          fontName: uf.name,
          subtype: uf.subtype,
        });
      }
    }
  }

  // 8. Images summary & issues — aggregated per UNIQUE image.
  const uniqueImages = report.images;
  const imageChecks = report.checks.images;
  imageChecks.uniqueImages = uniqueImages.length;
  imageChecks.totalImages = uniqueImages.length;
  imageChecks.totalPlacements = allOccurrences.length;
  imageChecks.occurrences = allOccurrences.length;
  imageChecks.masksCount = uniqueImages.filter((im) => im.isMask).length;

  const essentialImages = uniqueImages.filter((im) => im.role === 'essential' && !im.isMask);
  const decorativeImages = uniqueImages.filter((im) => im.role === 'decorative' && !im.isMask);

  imageChecks.lowDpiCount = essentialImages.filter((im) => im.status === 'error').length;
  imageChecks.mediumDpiCount = essentialImages.filter((im) => im.status === 'warning' && im.occurrences.some((o) => o.status === 'medium')).length;
  imageChecks.decorativeFlaggedCount = decorativeImages.filter((im) => im.status === 'info').length;
  imageChecks.okDpiCount = essentialImages.filter((im) => im.status === 'pass').length;
  imageChecks.minDpiFound = essentialImages.length
    ? Math.min(...essentialImages.map((im) => im.minEffectiveDpi))
    : null;
  const allDpi = uniqueImages.filter((im) => !im.isMask && im.minEffectiveDpi !== null).map((im) => im.minEffectiveDpi);
  imageChecks.minDpiAllImages = allDpi.length ? Math.min(...allDpi) : null;

  if (imageChecks.lowDpiCount > 0) imageChecks.status = 'error';
  else if (imageChecks.mediumDpiCount > 0 || essentialImages.some((im) => im.status === 'warning')) imageChecks.status = 'warning';

  for (const img of uniqueImages) {
    if (img.isMask) continue;
    const essential = img.role === 'essential';
    const pagesOf = (occs) => Array.from(new Set(occs.map((o) => o.page))).sort((a, b) => a - b);
    const worst = (occs) => occs.reduce((a, b) => (b.effectiveDpi < a.effectiveDpi ? b : a));
    const lowOccs = img.occurrences.filter((o) => o.status === 'low');
    const medOccs = img.occurrences.filter((o) => o.status === 'medium');
    const distOccs = img.occurrences.filter((o) => o.distorted);
    const baseDetails = {
      imageId: img.id,
      pixelWidth: img.pixelWidth,
      pixelHeight: img.pixelHeight,
      occurrences: img.occurrenceCount,
      role: img.role,
      maxPrintDimensionMm: img.maxPrintDimensionMm,
    };

    if (lowOccs.length > 0) {
      const w = worst(lowOccs);
      addIssue(essential ? 'error' : 'info', essential ? 'IMAGE_LOW_DPI' : 'IMAGE_DECORATIVE_QUALITY', 'images', pagesOf(lowOccs), {
        ...baseDetails,
        decorative: !essential,
        quality: 'low',
        threshold: opts.minDpiError,
        minEffectiveDpi: w.effectiveDpi,
        affectedOccurrences: lowOccs.length,
        worstPlacement: {
          page: w.page,
          pixelWidth: w.pixelWidth,
          pixelHeight: w.pixelHeight,
          printWidthMm: w.printWidthMm,
          printHeightMm: w.printHeightMm,
          dpiX: w.dpiX,
          dpiY: w.dpiY,
          effectiveDpi: w.effectiveDpi,
        },
      });
    }
    if (medOccs.length > 0) {
      const w = worst(medOccs);
      addIssue(essential ? 'warning' : 'info', essential ? 'IMAGE_MEDIUM_DPI' : 'IMAGE_DECORATIVE_QUALITY', 'images', pagesOf(medOccs), {
        ...baseDetails,
        decorative: !essential,
        quality: 'medium',
        threshold: opts.minDpiWarning,
        minEffectiveDpi: w.effectiveDpi,
        affectedOccurrences: medOccs.length,
        worstPlacement: {
          page: w.page,
          pixelWidth: w.pixelWidth,
          pixelHeight: w.pixelHeight,
          printWidthMm: w.printWidthMm,
          printHeightMm: w.printHeightMm,
          dpiX: w.dpiX,
          dpiY: w.dpiY,
          effectiveDpi: w.effectiveDpi,
        },
      });
    }
    if (distOccs.length > 0) {
      const w = distOccs[0];
      addIssue(essential ? 'warning' : 'info', 'IMAGE_NON_PROPORTIONAL_SCALING', 'images', pagesOf(distOccs), {
        ...baseDetails,
        decorative: !essential,
        count: distOccs.length,
        example: { page: w.page, dpiX: w.dpiX, dpiY: w.dpiY, effectiveDpi: w.effectiveDpi },
      });
    }
  }

  // 9. Color Spaces summary & issues (profile-aware)
  const docColorSummary = classifyColorSpaces(docColorSpaces);
  report.checks.colorSpaces = {
    status: 'pass',
    ...docColorSummary,
  };
  const mono = opts.colorMode === 'mono';
  if (docColorSummary.hasRGB) {
    const rgbPages = report.pages.filter((p) => p.colorSpaces.hasRGB).map((p) => p.page);
    if (mono) {
      // Grayscale / B&W text books: RGB content is normally converted to grayscale.
      addIssue('info', 'COLOR_RGB_DETECTED', 'colors', rgbPages, {
        spaces: docColorSummary.spaces,
        colorMode: 'mono',
        note: 'RGB_ACCEPTED_FOR_GRAYSCALE_OUTPUT',
      });
    } else {
      report.checks.colorSpaces.status = 'warning';
      addIssue('warning', 'COLOR_RGB_DETECTED', 'colors', rgbPages, {
        spaces: docColorSummary.spaces,
        colorMode: opts.colorMode,
      });
    }
  }
  if (docColorSummary.hasSpot) {
    report.checks.colorSpaces.status = 'warning';
    const spotPages = report.pages.filter((p) => p.colorSpaces.hasSpot).map((p) => p.page);
    addIssue('warning', 'COLOR_SPOT_DETECTED', 'colors', spotPages, {
      spotColors: docColorSummary.spotColors,
    });
  }

  // 10. Trim & Bleed summary & issues (content-aware)
  if (pdfLibDoc === null) {
    report.checks.trimAndBleed.status = 'unsupported';
    addIssue('unsupported', 'TRIM_BLEED_INSPECTION_UNAVAILABLE', 'bleed', [], { reason: pdfLibError });
  } else if (numPages > 0) {
    const tb = report.checks.trimAndBleed;
    const pages = report.pages;
    const missingTrim = pages.filter((p) => !p.boxes.explicitTrimBox).map((p) => p.page);
    const missingBleed = pages.filter((p) => !p.boxes.explicitBleedBox).map((p) => p.page);
    const insufficient = pages.filter((p) => p.bleed.marginsMm && !p.bleed.enoughBleed).map((p) => p.page);
    const edgePages = pages.filter((p) => p.bleed.bleedRequired);
    const infoPages = pages.filter((p) => p.bleed.status === 'info');
    const errorPages = pages.filter((p) => p.bleed.status === 'error');
    const warningPages = pages.filter((p) => p.bleed.status === 'warning');

    tb.missingTrimBoxPages = missingTrim;
    tb.missingBleedBoxPages = missingBleed;
    tb.insufficientBleedPages = insufficient;
    tb.bleedNotRequiredPages = infoPages.map((p) => p.page);
    tb.reachesTrimEdgePages = pages.filter((p) => p.bleed.reachesTrimEdge).map((p) => p.page);

    if (edgePages.length > 0) {
      const missingTrimEdge = edgePages.filter((p) => !p.boxes.explicitTrimBox).map((p) => p.page);
      const missingBleedEdge = edgePages.filter((p) => !p.boxes.explicitBleedBox).map((p) => p.page);
      if (missingTrimEdge.length > 0) {
        tb.status = 'warning';
        addIssue('warning', 'MISSING_TRIMBOX', 'bleed', missingTrimEdge, {
          reason: 'CONTENT_REACHES_TRIM_EDGE',
          reachesTrimEdgePages: tb.reachesTrimEdgePages,
        });
      }
      if (missingBleedEdge.length > 0) {
        if (tb.status === 'pass') tb.status = 'warning';
        addIssue('warning', 'MISSING_BLEEDBOX', 'bleed', missingBleedEdge, {
          reason: 'CONTENT_REACHES_TRIM_EDGE',
          reachesTrimEdgePages: tb.reachesTrimEdgePages,
        });
      }
      if (errorPages.length > 0) {
        tb.status = 'error';
        addIssue('error', 'INSUFFICIENT_BLEED', 'bleed', errorPages.map((p) => p.page), {
          requiredMm: opts.minBleedMm,
          reason: opts.bleedPolicy === 'always' ? 'POLICY_ALWAYS' : 'CONTENT_REACHES_TRIM_EDGE',
        });
      }
      void warningPages;
    }

    if (infoPages.length > 0) {
      addIssue('info', 'BLEED_NOT_REQUIRED', 'bleed', infoPages.map((p) => p.page), {
        requiredMm: opts.minBleedMm,
        reason: 'CONTENT_INSIDE_TRIM',
        edgeToleranceMm: opts.edgeToleranceMm,
        explicitBleedMissing: infoPages.filter((p) => !p.boxes.explicitBleedBox).length,
      });
    }
  }

  // Always explicitly report unsupported advanced print checks
  addIssue('unsupported', 'ADVANCED_PREPRESS_UNSUPPORTED', 'unsupported', [], {
    features: report.checks.advancedUnsupported.features,
  });

  // Remove internal keys before returning.
  for (const img of report.images) {
    delete img._key;
  }

  finalizeOverallStatus(report, startedAt);
  return report;
}

function markContentChecksUnsupported(report, reason) {
  report.checks.pageCountAndSizes.status = 'unsupported';
  report.checks.fonts.status = 'unsupported';
  report.checks.images.status = 'unsupported';
  report.checks.colorSpaces.status = 'unsupported';
  report.checks.trimAndBleed.status = 'unsupported';
  report.issues.push({
    severity: 'unsupported',
    code: 'CONTENT_CHECKS_SKIPPED',
    category: 'unsupported',
    pages: [],
    pageRanges: '',
    details: { reason },
  });
}

function finalizeOverallStatus(report, startedAt) {
  report.meta.durationMs = Date.now() - startedAt;
  const hasError = report.issues.some((i) => i.severity === 'error');
  const hasWarning = report.issues.some((i) => i.severity === 'warning');
  if (hasError) report.overallStatus = 'error';
  else if (hasWarning) report.overallStatus = 'warning';
  else report.overallStatus = 'pass';
}

export { fingerprintBytes };

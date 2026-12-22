/**
 * SUHUF-PDF-PREFLIGHT-001
 * Lightweight PDF content-stream scanner (pure JS, browser + Node compatible).
 *
 * Used to determine:
 *  - every painted image occurrence (XObject, nested Form XObjects, inline images)
 *    together with its real placement CTM -> effective print size -> effective DPI.
 *  - the bounding box of actually painted content (paths, images, estimated text)
 *    so bleed requirements can be judged by whether content reaches the trim edge.
 *
 * It intentionally does not modify or interpret the document beyond graphics state
 * tracking needed for the above measurements.
 */

const IDENTITY = [1, 0, 0, 1, 0, 0];
const MAX_FORM_DEPTH = 12;

function isWs(ch) {
  return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t' || ch === '\f' || ch === '\0';
}

function isDelim(ch) {
  return (
    ch === '(' || ch === ')' || ch === '<' || ch === '>' || ch === '[' || ch === ']' ||
    ch === '{' || ch === '}' || ch === '/' || ch === '%'
  );
}

export function multiplyMatrices(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function transformPoint(m, x, y) {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function emptyBBox() {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

function extendBBox(bbox, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  if (x < bbox.minX) bbox.minX = x;
  if (y < bbox.minY) bbox.minY = y;
  if (x > bbox.maxX) bbox.maxX = x;
  if (y > bbox.maxY) bbox.maxY = y;
}

function isEmptyBBox(b) {
  return !b || !(b.minX <= b.maxX && b.minY <= b.maxY);
}

function unionBBox(target, src) {
  if (isEmptyBBox(src)) return;
  extendBBox(target, src.minX, src.minY);
  extendBBox(target, src.maxX, src.maxY);
}

function intersectBBox(a, b) {
  if (isEmptyBBox(a) || isEmptyBBox(b)) return emptyBBox();
  const out = {
    minX: Math.max(a.minX, b.minX),
    minY: Math.max(a.minY, b.minY),
    maxX: Math.min(a.maxX, b.maxX),
    maxY: Math.min(a.maxY, b.maxY),
  };
  return isEmptyBBox(out) ? emptyBBox() : out;
}

export function transformBBox(m, b) {
  const out = emptyBBox();
  if (isEmptyBBox(b)) return out;
  for (const [x, y] of [
    [b.minX, b.minY],
    [b.minX, b.maxY],
    [b.maxX, b.minY],
    [b.maxX, b.maxY],
  ]) {
    const [tx, ty] = transformPoint(m, x, y);
    extendBBox(out, tx, ty);
  }
  return out;
}

function decodePdfName(raw) {
  return raw.replace(/#([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/** 64-bit-ish FNV-1a fingerprint (two independent 32-bit lanes) for byte arrays. */
export function fingerprintBytes(bytes) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

function fingerprintString(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const b = str.charCodeAt(i) & 0xff;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/**
 * Tokenizer for PDF content streams.
 * Yields: {t:'num',v}, {t:'name',v}, {t:'str',len}, {t:'[',v:'['}, {t:']',v:']'},
 *         {t:'<<',v:'<<'}, {t:'>>',v:'>>'}, {t:'inlineData',v}, {t:'op',v}
 */
function* tokenize(text) {
  const n = text.length;
  let i = 0;
  while (i < n) {
    const ch = text[i];
    if (isWs(ch)) {
      i++;
      continue;
    }
    if (ch === '%') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i++;
      continue;
    }
    if (ch === '(') {
      // Literal string: decode escapes into actual byte values (needed for real
      // glyph widths), while skipping balanced parentheses.
      let depth = 1;
      let j = i + 1;
      const bytes = [];
      while (j < n && depth > 0) {
        const c = text[j];
        if (c === '\\') {
          j++;
          if (j >= n) break;
          const esc = text[j];
          if (esc === 'n') { bytes.push(10); j++; }
          else if (esc === 'r') { bytes.push(13); j++; }
          else if (esc === 't') { bytes.push(9); j++; }
          else if (esc === 'b') { bytes.push(8); j++; }
          else if (esc === 'f') { bytes.push(12); j++; }
          else if (esc === '\r') { j++; if (text[j] === '\n') j++; }
          else if (esc === '\n') { j++; }
          else if (esc >= '0' && esc <= '7') {
            let oct = esc;
            j++;
            for (let k = 0; k < 2 && text[j] >= '0' && text[j] <= '7'; k++) {
              oct += text[j];
              j++;
            }
            bytes.push(parseInt(oct, 8) & 0xff);
          } else {
            bytes.push(esc.charCodeAt(0) & 0xff);
            j++;
          }
          continue;
        }
        if (c === '(') depth++;
        else if (c === ')') {
          depth--;
          if (depth === 0) { j++; break; }
        }
        bytes.push(c.charCodeAt(0) & 0xff);
        j++;
      }
      yield { t: 'str', len: bytes.length, bytes };
      i = j;
      continue;
    }
    if (ch === '<') {
      if (text[i + 1] === '<') {
        yield { t: '<<', v: '<<' };
        i += 2;
        continue;
      }
      const end = text.indexOf('>', i + 1);
      const stop = end < 0 ? n : end;
      const hex = text.slice(i + 1, stop).replace(/\s+/g, '');
      const bytes = [];
      for (let k = 0; k < hex.length; k += 2) {
        const pair = hex.slice(k, k + 2).padEnd(2, '0');
        const v = parseInt(pair, 16);
        bytes.push(Number.isFinite(v) ? v & 0xff : 0);
      }
      yield { t: 'str', len: bytes.length, bytes };
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (ch === '>') {
      if (text[i + 1] === '>') {
        yield { t: '>>', v: '>>' };
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === '[') {
      yield { t: '[', v: '[' };
      i++;
      continue;
    }
    if (ch === ']') {
      yield { t: ']', v: ']' };
      i++;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ')' || ch === '>') {
      i++;
      continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < n && !isWs(text[j]) && !isDelim(text[j])) j++;
      yield { t: 'name', v: decodePdfName(text.slice(i + 1, j)) };
      i = j;
      continue;
    }
    let j = i;
    while (j < n && !isWs(text[j]) && !isDelim(text[j])) j++;
    const word = text.slice(i, j);
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      yield { t: 'num', v: parseFloat(word) };
      continue;
    }
    if (word === 'ID') {
      // Inline image binary data starts after exactly one whitespace byte.
      let start = i;
      if (start < n && isWs(text[start])) start++;
      // Find terminating EI (preceded by whitespace, followed by whitespace/EOF/delimiter).
      let k = start;
      let found = -1;
      while (k < n - 1) {
        if (
          text[k] === 'E' &&
          text[k + 1] === 'I' &&
          k > start &&
          isWs(text[k - 1]) &&
          (k + 2 >= n || isWs(text[k + 2]) || isDelim(text[k + 2]))
        ) {
          found = k;
          break;
        }
        k++;
      }
      if (found < 0) {
        // Unterminated inline image: consume the rest.
        yield { t: 'inlineData', v: text.slice(start) };
        yield { t: 'op', v: 'EI' };
        i = n;
        break;
      }
      yield { t: 'inlineData', v: text.slice(start, found) };
      yield { t: 'op', v: 'EI' };
      i = found + 2;
      continue;
    }
    yield { t: 'op', v: word };
  }
}

function toNumberArray(pdfLib, context, raw, expectedLen) {
  if (!raw) return null;
  const arr = context.lookup(raw);
  if (!arr || typeof arr.size !== 'function' || arr.size() < expectedLen) return null;
  const nums = [];
  for (let i = 0; i < expectedLen; i++) {
    const v = context.lookup(arr.get(i));
    const num = typeof v?.asNumber === 'function' ? v.asNumber() : Number(v);
    if (!Number.isFinite(num)) return null;
    nums.push(num);
  }
  return nums;
}

function decodeStreamBytes(pdfLib, stream) {
  try {
    if (!stream) return null;
    if (pdfLib.PDFRawStream && stream instanceof pdfLib.PDFRawStream) {
      return pdfLib.decodePDFRawStream(stream).decode();
    }
    if (stream.contents instanceof Uint8Array) return stream.contents;
    if (stream.dict && stream.dict.contents instanceof Uint8Array) return stream.dict.contents;
  } catch {
    return null;
  }
  return null;
}

function decodeText(bytes) {
  // latin1 keeps a 1:1 byte <-> char mapping, which is what PDF syntax tokens need.
  return new TextDecoder('latin1').decode(bytes);
}

/**
 * Scan one page.
 * @returns {{ images: Array, contentBBox: object|null, hasPaintedContent: boolean }}
 */
export function scanPdfPageContent({ pdfLib, context, pageNode, pageNumber = 1, inspectColorSpace = null, pageBox = null, imageAnalyzer = null }) {
  const { PDFName, PDFDict, PDFArray, PDFRawStream, PDFRef, PDFNumber, PDFBoolean } = pdfLib;

  const images = [];
  const rootBBox = emptyBBox();
  let hasPaintedContent = false;
  const fontUsageMap = new Map();
  const rgbUsageMap = new Map();
  const recordRgbUse = (paint, kind, comps) => {
    if (kind !== 'rgb' || !Array.isArray(comps) || comps.length < 3) return;
    const values = comps.slice(-3).map((v) => Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 1000) / 1000);
    const hi = Math.max(...values);
    const lo = Math.min(...values);
    const nature = hi - lo <= 0.02 ? (hi <= 0.04 ? 'black' : 'neutralGray') : 'colored';
    const key = `${paint}|${nature}|${values.join(',')}`;
    let entry = rgbUsageMap.get(key);
    if (!entry) {
      entry = { paint, nature, values, count: 0 };
      rgbUsageMap.set(key, entry);
    }
    entry.count++;
  };

  const pageContents = pageNode.lookup(PDFName.of('Contents'));
  const contentStreams = [];
  if (pageContents instanceof PDFArray) {
    for (let i = 0; i < pageContents.size(); i++) {
      const item = context.lookup(pageContents.get(i));
      if (item instanceof PDFRawStream || (item && item.dict)) contentStreams.push(item);
    }
  } else if (pageContents && (pageContents instanceof PDFRawStream || pageContents.dict)) {
    contentStreams.push(pageContents);
  }

  if (contentStreams.length === 0) {
    return { images, contentBBox: null, hasPaintedContent: false, fontUsage: [], rgbUsage: [] };
  }

  const chunks = [];
  for (const st of contentStreams) {
    const dec = decodeStreamBytes(pdfLib, st);
    if (dec) chunks.push(decodeText(dec));
  }
  const pageText = chunks.join('\n');
  if (!pageText.trim()) {
    return { images, contentBBox: null, hasPaintedContent: false, fontUsage: [], rgbUsage: [] };
  }

  const decodeNameObj = (obj) => {
    if (!obj) return '';
    if (typeof obj.decodeText === 'function') return obj.decodeText();
    const s = String(obj.encodedName || obj.toString() || '');
    return s.startsWith('/') ? s.slice(1) : s;
  };

  function getSubDict(resources, key) {
    if (!resources) return null;
    const raw = resources.lookup(PDFName.of(key));
    const resolved = raw ? context.lookup(raw) : null;
    if (resolved instanceof PDFDict) return resolved;
    return null;
  }

  function describeCs(csObj) {
    if (!csObj) return [];
    if (Array.isArray(csObj)) return csObj; // already described (inline image)
    if (typeof inspectColorSpace === 'function') {
      try {
        return inspectColorSpace(csObj) || [];
      } catch {
        return [];
      }
    }
    return [];
  }

  function streamDictOf(obj) {
    if (!obj) return null;
    if (obj.dict instanceof PDFDict) return obj.dict;
    if (obj instanceof PDFDict) return obj;
    return null;
  }

  function recordImage({ streamObj, refVal, name, ctm }) {
    const dict = streamDictOf(streamObj);
    if (!dict) return;
    const subtypeObj = dict.lookup(PDFName.of('Subtype'));
    const subtype = decodeNameObj(subtypeObj);
    if (subtype !== 'Image') return;

    const wObj = dict.lookup(PDFName.of('Width'));
    const hObj = dict.lookup(PDFName.of('Height'));
    const pixelWidth = wObj && typeof wObj.asNumber === 'function' ? wObj.asNumber() : Number(wObj) || 0;
    const pixelHeight = hObj && typeof hObj.asNumber === 'function' ? hObj.asNumber() : Number(hObj) || 0;
    if (!(pixelWidth > 0) || !(pixelHeight > 0)) return;

    const maskObj = dict.lookup(PDFName.of('ImageMask'));
    const isMask = maskObj === true || (PDFBoolean && maskObj instanceof PDFBoolean && maskObj.asBoolean());

    const csObj = dict.lookup(PDFName.of('ColorSpace'));
    const colorSpaces = csObj ? describeCs(csObj) : [];

    // Fingerprint the stored (encoded) stream bytes so identical image data
    // re-used through different XObject references is still recognised as one
    // unique image, without paying the cost of decoding every image.
    let fingerprint = null;
    const rawBytes = streamObj && streamObj.contents instanceof Uint8Array ? streamObj.contents : null;
    if (rawBytes && rawBytes.length) {
      fingerprint = fingerprintBytes(rawBytes);
    } else {
      const bytes = decodeStreamBytes(pdfLib, streamObj);
      if (bytes && bytes.length) fingerprint = fingerprintBytes(bytes);
    }
    const refStr = refVal instanceof PDFRef ? refVal.toString() : null;
    const analysis = imageAnalyzer ? imageAnalyzer.analyze(streamObj, dict) : null;

    images.push({
      inline: false,
      name,
      ref: refStr,
      fingerprint,
      pixelWidth,
      pixelHeight,
      isMask,
      colorSpaces,
      analysis,
      ctm: ctm.slice(),
      page: pageNumber,
    });
  }

  function concatBytes(list) {
    // The caller passes strings; helper kept for clarity.
    return list.join('\n');
  }

  const initialClip = pageBox
    ? {
        minX: Math.min(pageBox.x, pageBox.x + pageBox.width),
        minY: Math.min(pageBox.y, pageBox.y + pageBox.height),
        maxX: Math.max(pageBox.x, pageBox.x + pageBox.width),
        maxY: Math.max(pageBox.y, pageBox.y + pageBox.height),
      }
    : null;

  const fontMetricsCache = new WeakMap();

  const numeric = (raw, fallback) => {
    if (raw === undefined || raw === null) return fallback;
    const v = context.lookup(raw);
    if (v && typeof v.asNumber === 'function') {
      const n = v.asNumber();
      return Number.isFinite(n) ? n : fallback;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  const resolveArray = (raw) => {
    const arr = raw ? context.lookup(raw) : null;
    return arr instanceof PDFArray ? arr : null;
  };

  /**
   * Real font metrics so text bounds use actual glyph widths instead of a
   * rough character-count estimate. This is essential for bleed detection:
   * an over-wide estimate made ordinary Arabic text look like it reached the
   * trim edge (the reference book "كيف تكون بخير 13.pdf" regression).
   */
  function getFontMetrics(fontDict, rawRef = null) {
    if (!(fontDict instanceof PDFDict)) return null;
    const cached = fontMetricsCache.get(fontDict);
    if (cached) return cached;

    const subtype = decodeNameObj(fontDict.lookup(PDFName.of('Subtype')));
    let metrics;
    if (subtype === 'Type0') {
      const descArray = resolveArray(fontDict.lookup(PDFName.of('DescendantFonts')));
      const desc = descArray && descArray.size() > 0 ? context.lookup(descArray.get(0)) : null;
      const descDict = desc instanceof PDFDict ? desc : null;
      const defaultWidth = descDict ? numeric(descDict.lookup(PDFName.of('DW')), 1000) : 1000;
      const widths = new Map();
      const wArray = descDict ? resolveArray(descDict.lookup(PDFName.of('W'))) : null;
      if (wArray) {
        for (let i = 0; i < wArray.size(); ) {
          const first = numeric(wArray.get(i), NaN);
          if (!Number.isFinite(first)) {
            i++;
            continue;
          }
          const nextRaw = context.lookup(wArray.get(i + 1));
          if (nextRaw instanceof PDFArray) {
            for (let k = 0; k < nextRaw.size(); k++) {
              widths.set(first + k, numeric(nextRaw.get(k), defaultWidth));
            }
            i += 2;
          } else {
            const last = numeric(wArray.get(i + 1), first);
            const width = numeric(wArray.get(i + 2), defaultWidth);
            for (let code = first; code <= last && code - first < 65536; code++) {
              widths.set(code, width);
            }
            i += 3;
          }
        }
      }
      const descriptorRaw = descDict ? descDict.lookup(PDFName.of('FontDescriptor')) : null;
      const descriptor = descriptorRaw ? context.lookup(descriptorRaw) : null;
      const ascent = descriptor instanceof PDFDict ? numeric(descriptor.lookup(PDFName.of('Ascent')), 800) : 800;
      const descent = descriptor instanceof PDFDict ? numeric(descriptor.lookup(PDFName.of('Descent')), -200) : -200;
      metrics = {
        twoByte: true,
        widths,
        defaultWidth,
        ascent: Math.max(0, ascent),
        descent: Math.min(0, descent),
      };
    } else {
      const firstChar = numeric(fontDict.lookup(PDFName.of('FirstChar')), 0);
      const widthArray = resolveArray(fontDict.lookup(PDFName.of('Widths')));
      const widthsArray = [];
      if (widthArray) {
        for (let i = 0; i < widthArray.size(); i++) {
          widthsArray.push(numeric(widthArray.get(i), 0));
        }
      }
      const descriptorRaw = fontDict.lookup(PDFName.of('FontDescriptor'));
      const descriptor = descriptorRaw ? context.lookup(descriptorRaw) : null;
      const missingWidth =
        descriptor instanceof PDFDict ? numeric(descriptor.lookup(PDFName.of('MissingWidth')), 500) : 500;
      const ascent = descriptor instanceof PDFDict ? numeric(descriptor.lookup(PDFName.of('Ascent')), 800) : 800;
      const descent = descriptor instanceof PDFDict ? numeric(descriptor.lookup(PDFName.of('Descent')), -200) : -200;
      metrics = {
        twoByte: false,
        firstChar,
        widthsArray,
        defaultWidth: missingWidth > 0 ? missingWidth : 500,
        ascent: Math.max(0, ascent),
        descent: Math.min(0, descent),
      };
    }
    metrics.subtype = subtype;
    metrics.baseFont = decodeNameObj(fontDict.lookup(PDFName.of('BaseFont'))) || '(unnamed)';
    metrics.objectId = rawRef instanceof PDFRef ? rawRef.toString() : `direct:${metrics.baseFont}:${metrics.subtype}`;
    fontMetricsCache.set(fontDict, metrics);
    return metrics;
  }

  function scanStreamText(text, resources, ctm, bbox, depth, activeForms, inheritedState = null) {
    const inheritedText = inheritedState?.textState || null;
    const gstack = [];
    let currentCtm = ctm;
    let currentResources = resources;
    // A Form XObject inherits the caller's graphics state (clipping path,
    // transparency, line width, text state), but not its text matrices.
    let currentClip = inheritedState?.clip
      ? { ...inheritedState.clip }
      : initialClip
        ? { ...initialClip }
        : null;
    let pendingClip = null;
    let fillAlpha = inheritedState?.fillAlpha ?? 1;
    let strokeAlpha = inheritedState?.strokeAlpha ?? 1;
    let lineWidth = inheritedState?.lineWidth ?? 1;
    // Pure white paint puts no ink on paper. It is tracked as a Device space
    // colour; custom/unknown colour spaces are always treated as visible.
    let fillSpace = inheritedState?.fillSpace ?? 'DeviceGray';
    let strokeSpace = inheritedState?.strokeSpace ?? 'DeviceGray';
    let fillWhite = inheritedState?.fillWhite ?? false;
    let strokeWhite = inheritedState?.strokeWhite ?? false;
    let fillKind = inheritedState?.fillKind ?? 'gray';
    let strokeKind = inheritedState?.strokeKind ?? 'gray';
    let fillComps = inheritedState?.fillComps ? inheritedState.fillComps.slice() : [0];
    let strokeComps = inheritedState?.strokeComps ? inheritedState.strokeComps.slice() : [0];

    const pathBBox = emptyBBox();
    let inPath = false;

    const textState = {
      tm: IDENTITY,
      tlm: IDENTITY,
      fontSize: inheritedText?.fontSize ?? 0,
      leading: inheritedText?.leading ?? 0,
      twoByte: inheritedText?.twoByte ?? false,
      font: inheritedText?.font ?? null,
      tc: inheritedText?.tc ?? 0,
      tw: inheritedText?.tw ?? 0,
      tz: inheritedText?.tz ?? 100,
      ts: inheritedText?.ts ?? 0,
      tr: inheritedText?.tr ?? 0,
    };

    const stack = [];
    const args = [];
    // Inline image state
    let inlineMode = false;
    let inlineDict = {};
    let pendingKey = null;
    let inlineData = '';

    const markPathPoint = (x, y) => {
      const [tx, ty] = transformPoint(currentCtm, x, y);
      extendBBox(pathBBox, tx, ty);
      inPath = true;
    };

    const clipBBox = (b) => (currentClip ? intersectBBox(b, currentClip) : b);
    const addPaintedBBox = (b) => {
      const visible = clipBBox(b);
      if (!isEmptyBBox(visible)) {
        unionBBox(bbox, visible);
        hasPaintedContent = true;
        return true;
      }
      return false;
    };
    const resetPath = () => {
      pathBBox.minX = pathBBox.minY = Infinity;
      pathBBox.maxX = pathBBox.maxY = -Infinity;
      inPath = false;
    };
    const applyPendingClip = () => {
      if (pendingClip && !isEmptyBBox(pendingClip)) {
        currentClip = currentClip ? intersectBBox(currentClip, pendingClip) : { ...pendingClip };
      }
      pendingClip = null;
    };
    const expandBBox = (b, pad) => ({
      minX: b.minX - pad,
      minY: b.minY - pad,
      maxX: b.maxX + pad,
      maxY: b.maxY + pad,
    });

    const isWhite = (kind, comps) => {
      if (kind === 'gray') return comps.length === 1 && comps[0] >= 0.999;
      if (kind === 'rgb') return comps.length === 3 && comps.every((v) => v >= 0.999);
      if (kind === 'cmyk') return comps.length === 4 && comps.every((v) => v <= 0.001);
      return false;
    };

    const colorKindFromName = (spaceName) => {
      const n = String(spaceName || '');
      if (n === 'DeviceGray' || n === 'G' || n === 'CalGray' || n === 'ICCBased(Gray)') return 'gray';
      if (n === 'DeviceRGB' || n === 'RGB' || n === 'CalRGB' || n === 'ICCBased(RGB)') return 'rgb';
      if (n === 'DeviceCMYK' || n === 'CMYK' || n === 'ICCBased(CMYK)') return 'cmyk';
      return 'special';
    };
    const descriptorKind = (items) => {
      if (!Array.isArray(items) || !items.length) return 'unknown';
      const d = items[0];
      if (d.space === 'Indexed') return 'indexed';
      if (d.space === 'Separation' || d.space === 'DeviceN' || d.space === 'Pattern') return 'special';
      return colorKindFromName(d.space);
    };
    const resolveResourceColorKind = (spaceName, isStroke) => {
      const direct = colorKindFromName(spaceName);
      if (direct !== 'special') return direct;
      try {
        const csDict = getSubDict(currentResources, 'ColorSpace');
        if (csDict) {
          const raw = csDict.get(PDFName.of(spaceName));
          if (raw) return descriptorKind(describeCs(raw));
        }
      } catch {}
      return 'special';
    };

    const paintPath = (mode) => {
      if (!isEmptyBBox(pathBBox)) {
        applyPendingClip();
        const fills = mode !== 'stroke';
        const strokes = mode !== 'fill';
        const paintFill = fills && fillAlpha > 0 && !fillWhite;
        const paintStroke = strokes && strokeAlpha > 0 && !strokeWhite;
        if (paintFill || paintStroke) {
          if (paintFill) recordRgbUse('fill', fillKind, fillComps);
          if (paintStroke) recordRgbUse('stroke', strokeKind, strokeComps);
          let painted = pathBBox;
          if (paintStroke) {
            // A stroke extends half its line width on both sides of the path.
            const scale = Math.max(
              Math.hypot(currentCtm[0], currentCtm[1]),
              Math.hypot(currentCtm[2], currentCtm[3])
            );
            painted = expandBBox(painted, (Math.max(0, lineWidth) * scale) / 2);
          }
          addPaintedBBox(painted);
        }
      } else {
        applyPendingClip();
      }
      resetPath();
    };

    const fontWidth = (code) => {
      const font = textState.font;
      if (!font) return 500;
      if (font.twoByte) return font.widths.get(code) ?? font.defaultWidth;
      const index = code - font.firstChar;
      if (font.widthsArray && index >= 0 && index < font.widthsArray.length) {
        return font.widthsArray[index];
      }
      return font.defaultWidth;
    };

    const textAdvance = (bytes) => {
      let advance = 0;
      const twoByte = !!textState.font?.twoByte;
      for (let i = 0; i < bytes.length; ) {
        let code;
        if (twoByte) {
          code = (bytes[i] << 8) | (bytes[i + 1] || 0);
          i += 2;
        } else {
          code = bytes[i];
          i += 1;
        }
        advance += (fontWidth(code) / 1000) * textState.fontSize + textState.tc;
        if (!twoByte && code === 32) advance += textState.tw;
      }
      return advance * (textState.tz / 100);
    };

    const advanceText = (tx) => {
      // Displace the text matrix by tx in text-space units, so any scale or
      // rotation carried in Tm is applied to the advance as well.
      if (tx) textState.tm = multiplyMatrices(textState.tm, [1, 0, 0, 1, tx, 0]);
    };

    const showText = (bytes) => {
      if (!bytes || !bytes.length || !(textState.fontSize > 0)) return;
      const advance = textAdvance(bytes);
      const font = textState.font;
      const usage = font ? fontUsageMap.get(font.objectId) : null;
      let hasGlyphInk = false;
      if (font?.twoByte) {
        for (let i = 0; i + 1 < bytes.length; i += 2) {
          const code = (bytes[i] << 8) | bytes[i + 1];
          // Common subset-font space codes are 3 (used by several Arabic
          // producers) and 32 (Identity-H Unicode). Other control codes do
          // not occur in visible text runs we rely on here.
          if (![3, 32, 9, 10, 13, 160].includes(code)) { hasGlyphInk = true; break; }
        }
      } else {
        for (const b of bytes) if (![32, 9, 10, 13].includes(b)) { hasGlyphInk = true; break; }
      }
      if (usage) {
        usage.shows++;
        if (!hasGlyphInk) usage.whitespaceRuns++;
        else usage.nonWhitespaceRuns++;
      }
      if (textState.tr !== 3) {
        const ascent = ((font?.ascent ?? 800) / 1000) * textState.fontSize;
        const descent = ((font?.descent ?? -200) / 1000) * textState.fontSize;
        const trm = multiplyMatrices(currentCtm, textState.tm);
        const textBBox = transformBBox(trm, {
          minX: 0,
          minY: descent + textState.ts,
          maxX: advance,
          maxY: ascent + textState.ts,
        });
        // Text rendering modes: 0 fill, 1 stroke, 2 fill+stroke, 3 invisible,
        // 4-6 fill/stroke plus clip, 7 clip only.
        if (textState.tr >= 4) {
          currentClip = currentClip ? intersectBBox(currentClip, textBBox) : { ...textBBox };
          if (usage && hasGlyphInk) usage.usedForClipping = true;
        }
        const fills = textState.tr === 0 || textState.tr === 2 || textState.tr === 4 || textState.tr === 6;
        const strokes = textState.tr === 1 || textState.tr === 2 || textState.tr === 5 || textState.tr === 6;
        const paintsFill = fills && fillAlpha > 0 && !fillWhite;
        const paintsStroke = strokes && strokeAlpha > 0 && !strokeWhite;
        if (paintsFill || paintsStroke) {
          const painted = addPaintedBBox(textBBox);
          if (painted) {
            if (paintsFill) recordRgbUse('fill', fillKind, fillComps);
            if (paintsStroke) recordRgbUse('stroke', strokeKind, strokeComps);
            if (usage && hasGlyphInk) usage.visiblyUsed = true;
          } else if (usage && hasGlyphInk) {
            usage.clippedRuns++;
          }
        } else if (usage && hasGlyphInk) {
          usage.nonPaintingRuns++;
        }
      } else if (usage && hasGlyphInk) {
        usage.invisibleRuns++;
      }
      advanceText(advance);
    };

    for (const tok of tokenize(text)) {
      if (tok.t !== 'op') {
        if (inlineMode) {
          if (tok.t === 'inlineData') {
            inlineData = tok.v;
          } else if (tok.t === 'name') {
            // Collect BI dictionary key/value pairs until ID.
            if (pendingKey === null) {
              pendingKey = tok.v;
            } else {
              inlineDict[pendingKey] = tok.v;
              pendingKey = null;
            }
          } else if (pendingKey !== null) {
            if (tok.t === 'num') inlineDict[pendingKey] = tok.v;
            else if (tok.t === 'str') inlineDict[pendingKey] = tok.v;
            else if (tok.t === '[') {
              inlineDict[pendingKey] = [];
            } else if (tok.t === ']') {
              pendingKey = null;
            }
          } else if (Array.isArray(inlineDict[pendingKey])) {
            inlineDict[pendingKey].push(tok.v);
          }
        } else {
          stack.push(tok);
        }
        continue;
      }

      const op = tok.v;

      if (op === 'BI') {
        inlineMode = true;
        inlineDict = {};
        pendingKey = null;
        inlineData = '';
        stack.length = 0;
        continue;
      }

      if (op === 'EI') {
        // Finalize inline image.
        const w = Number(inlineDict.W) || 0;
        const h = Number(inlineDict.H) || 0;
        const im = inlineDict.IM === true || inlineDict.IM === 'true';
        if (w > 0 && h > 0) {
          const [a, b, c, d] = currentCtm;
          if (Math.hypot(a, b) > 0 && Math.hypot(c, d) > 0) {
            images.push({
              inline: true,
              name: `inline-${images.length + 1}`,
              ref: null,
              fingerprint: fingerprintString(inlineData),
              pixelWidth: w,
              pixelHeight: h,
              isMask: im,
              colorSpaces:
                inlineDict.CS && typeof inlineDict.CS === 'string'
                  ? [{ space: inlineDict.CS, detail: inlineDict.CS }]
                  : [],
              ctm: currentCtm.slice(),
              page: pageNumber,
            });
            hasPaintedContent = true;
          }
        }
        inlineMode = false;
        inlineDict = {};
        pendingKey = null;
        inlineData = '';
        continue;
      }

      if (inlineMode) continue; // ignore dictionary tokens as operators until ID

      // ---- Graphics state ----
      if (op === 'q') {
        gstack.push({
          ctm: currentCtm.slice(),
          resources: currentResources,
          clip: currentClip ? { ...currentClip } : null,
          pendingClip: pendingClip ? { ...pendingClip } : null,
          fillAlpha,
          strokeAlpha,
          lineWidth,
          fillSpace,
          strokeSpace,
          fillWhite,
          strokeWhite,
          fillKind,
          strokeKind,
          fillComps: fillComps.slice(),
          strokeComps: strokeComps.slice(),
          font: textState.font,
          fontSize: textState.fontSize,
          leading: textState.leading,
          twoByte: textState.twoByte,
          tc: textState.tc,
          tw: textState.tw,
          tz: textState.tz,
          ts: textState.ts,
          tr: textState.tr,
        });
        stack.length = 0;
        continue;
      }
      if (op === 'Q') {
        const prev = gstack.pop();
        if (prev) {
          currentCtm = prev.ctm;
          currentResources = prev.resources;
          currentClip = prev.clip;
          pendingClip = prev.pendingClip;
          fillAlpha = prev.fillAlpha;
          strokeAlpha = prev.strokeAlpha;
          lineWidth = prev.lineWidth;
          fillSpace = prev.fillSpace;
          strokeSpace = prev.strokeSpace;
          fillWhite = prev.fillWhite;
          strokeWhite = prev.strokeWhite;
          fillKind = prev.fillKind;
          strokeKind = prev.strokeKind;
          fillComps = prev.fillComps.slice();
          strokeComps = prev.strokeComps.slice();
          textState.font = prev.font;
          textState.fontSize = prev.fontSize;
          textState.leading = prev.leading;
          textState.twoByte = prev.twoByte;
          textState.tc = prev.tc;
          textState.tw = prev.tw;
          textState.tz = prev.tz;
          textState.ts = prev.ts;
          textState.tr = prev.tr;
        }
        stack.length = 0;
        continue;
      }
      if (op === 'cm') {
        if (stack.length >= 6) {
          const m = stack.slice(-6).map((t) => (t.t === 'num' ? t.v : NaN));
          if (m.every(Number.isFinite)) currentCtm = multiplyMatrices(currentCtm, m);
        }
        stack.length = 0;
        continue;
      }
      if (op === 'w') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) lineWidth = Math.max(0, nums[nums.length - 1].v);
        stack.length = 0;
        continue;
      }
      if (op === 'gs') {
        const nameTok = [...stack].reverse().find((t) => t.t === 'name');
        if (nameTok) {
          const gsDict = getSubDict(currentResources, 'ExtGState');
          if (gsDict) {
            const raw = gsDict.get(PDFName.of(nameTok.v));
            const gsObj = raw ? context.lookup(raw) : null;
            if (gsObj instanceof PDFDict) {
              fillAlpha = numeric(gsObj.lookup(PDFName.of('ca')), fillAlpha);
              strokeAlpha = numeric(gsObj.lookup(PDFName.of('CA')), strokeAlpha);
            }
          }
        }
        stack.length = 0;
        continue;
      }

      // ---- Colour (needed only to recognise ink-free pure white paint) ----
      if (op === 'g' || op === 'G') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        if (nums.length >= 1) {
          const white = nums[nums.length - 1] >= 0.999;
          if (op === 'g') {
            fillSpace = 'DeviceGray';
            fillKind = 'gray';
            fillComps = [nums[nums.length - 1]];
            fillWhite = white;
          } else {
            strokeSpace = 'DeviceGray';
            strokeKind = 'gray';
            strokeComps = [nums[nums.length - 1]];
            strokeWhite = white;
          }
        }
        stack.length = 0;
        continue;
      }
      if (op === 'rg' || op === 'RG') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        if (nums.length >= 3) {
          const comps = nums.slice(-3);
          if (op === 'rg') {
            fillSpace = 'DeviceRGB';
            fillKind = 'rgb';
            fillComps = comps.slice();
            fillWhite = isWhite('rgb', comps);
          } else {
            strokeSpace = 'DeviceRGB';
            strokeKind = 'rgb';
            strokeComps = comps.slice();
            strokeWhite = isWhite('rgb', comps);
          }
        }
        stack.length = 0;
        continue;
      }
      if (op === 'k' || op === 'K') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        if (nums.length >= 4) {
          const comps = nums.slice(-4);
          if (op === 'k') {
            fillSpace = 'DeviceCMYK';
            fillKind = 'cmyk';
            fillComps = comps.slice();
            fillWhite = isWhite('cmyk', comps);
          } else {
            strokeSpace = 'DeviceCMYK';
            strokeKind = 'cmyk';
            strokeComps = comps.slice();
            strokeWhite = isWhite('cmyk', comps);
          }
        }
        stack.length = 0;
        continue;
      }
      if (op === 'cs' || op === 'CS') {
        const nameTok = [...stack].reverse().find((t) => t.t === 'name');
        if (nameTok) {
          if (op === 'cs') {
            fillSpace = nameTok.v;
            fillKind = resolveResourceColorKind(nameTok.v, false);
            fillComps = [];
            fillWhite = false;
          } else {
            strokeSpace = nameTok.v;
            strokeKind = resolveResourceColorKind(nameTok.v, true);
            strokeComps = [];
            strokeWhite = false;
          }
        }
        stack.length = 0;
        continue;
      }
      if (op === 'sc' || op === 'scn' || op === 'SC' || op === 'SCN') {
        const hasPatternName = stack.some((t) => t.t === 'name');
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        const isFill = op === 'sc' || op === 'scn';
        const kind = isFill ? fillKind : strokeKind;
        const white = !hasPatternName && isWhite(kind, nums);
        // Multi-component operands may be split over several sc/scn calls;
        // only a complete pure-white operand set is considered ink-free.
        if (isFill) {
          fillWhite = white;
          fillComps = hasPatternName ? [] : nums.slice();
        } else {
          strokeWhite = white;
          strokeComps = hasPatternName ? [] : nums.slice();
        }
        stack.length = 0;
        continue;
      }

      // ---- Paths ----
      if (op === 'm' || op === 'l') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        if (nums.length >= 2) markPathPoint(nums[nums.length - 2], nums[nums.length - 1]);
        stack.length = 0;
        continue;
      }
      if (op === 'c') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        for (let k = 0; k + 1 < nums.length; k += 2) markPathPoint(nums[k], nums[k + 1]);
        stack.length = 0;
        continue;
      }
      if (op === 'v' || op === 'y') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        for (let k = 0; k + 1 < nums.length; k += 2) markPathPoint(nums[k], nums[k + 1]);
        stack.length = 0;
        continue;
      }
      if (op === 're') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        if (nums.length >= 4) {
          const [x, y, w, h] = nums.slice(-4);
          markPathPoint(x, y);
          markPathPoint(x + w, y);
          markPathPoint(x, y + h);
          markPathPoint(x + w, y + h);
        }
        stack.length = 0;
        continue;
      }
      if (op === 'S' || op === 's') {
        paintPath('stroke');
        stack.length = 0;
        continue;
      }
      if (op === 'f' || op === 'F' || op === 'f*') {
        paintPath('fill');
        stack.length = 0;
        continue;
      }
      if (op === 'B' || op === 'B*' || op === 'b' || op === 'b*') {
        paintPath('both');
        stack.length = 0;
        continue;
      }
      if (op === 'n') {
        // End path without painting; if a W/W* operator preceded it, the path
        // becomes the current clipping region for subsequent content.
        applyPendingClip();
        resetPath();
        stack.length = 0;
        continue;
      }
      if (op === 'W' || op === 'W*') {
        pendingClip = isEmptyBBox(pathBBox) ? null : { ...pathBBox };
        stack.length = 0;
        continue;
      }

      // ---- Text ----
      if (op === 'BT') {
        textState.tm = IDENTITY;
        textState.tlm = IDENTITY;
        stack.length = 0;
        continue;
      }
      if (op === 'ET') {
        stack.length = 0;
        continue;
      }
      if (op === 'Tf') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.fontSize = Math.abs(nums[nums.length - 1].v);
        const fontNameTok = stack.find((t) => t.t === 'name');
        textState.font = null;
        textState.twoByte = false;
        if (fontNameTok) {
          const fontDict = getSubDict(currentResources, 'Font');
          if (fontDict) {
            const fRaw = fontDict.get(PDFName.of(fontNameTok.v));
            const fObj = fRaw ? context.lookup(fRaw) : null;
            if (fObj instanceof PDFDict) {
              const metrics = getFontMetrics(fObj, fRaw);
              textState.font = metrics;
              textState.twoByte = !!metrics?.twoByte;
              if (metrics) {
                let usage = fontUsageMap.get(metrics.objectId);
                if (!usage) {
                  usage = {
                    objectId: metrics.objectId,
                    baseFont: metrics.baseFont,
                    subtype: metrics.subtype,
                    resourceNames: [],
                    selected: true,
                    selectionCount: 0,
                    shows: 0,
                    nonWhitespaceRuns: 0,
                    whitespaceRuns: 0,
                    invisibleRuns: 0,
                    clippedRuns: 0,
                    nonPaintingRuns: 0,
                    usedForClipping: false,
                    visiblyUsed: false,
                  };
                  fontUsageMap.set(metrics.objectId, usage);
                }
                usage.selectionCount++;
                if (!usage.resourceNames.includes(fontNameTok.v)) usage.resourceNames.push(fontNameTok.v);
              }
            }
          }
        }
        stack.length = 0;
        continue;
      }
      if (op === 'TL') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.leading = nums[nums.length - 1].v;
        stack.length = 0;
        continue;
      }
      if (op === 'Tc') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.tc = nums[nums.length - 1].v;
        stack.length = 0;
        continue;
      }
      if (op === 'Tw') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.tw = nums[nums.length - 1].v;
        stack.length = 0;
        continue;
      }
      if (op === 'Tz') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.tz = nums[nums.length - 1].v;
        stack.length = 0;
        continue;
      }
      if (op === 'Ts') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.ts = nums[nums.length - 1].v;
        stack.length = 0;
        continue;
      }
      if (op === 'Tr') {
        const nums = stack.filter((t) => t.t === 'num');
        if (nums.length >= 1) textState.tr = Math.trunc(nums[nums.length - 1].v);
        stack.length = 0;
        continue;
      }
      if (op === 'Tm') {
        const nums = stack.slice(-6).map((t) => (t.t === 'num' ? t.v : NaN));
        if (nums.length === 6 && nums.every(Number.isFinite)) {
          textState.tm = nums;
          textState.tlm = nums.slice();
        }
        stack.length = 0;
        continue;
      }
      if (op === 'Td' || op === 'TD') {
        const nums = stack.filter((t) => t.t === 'num').map((t) => t.v);
        if (nums.length >= 2) {
          const tx = nums[nums.length - 2];
          const ty = nums[nums.length - 1];
          // Td translates in unscaled text space and then applies Tlm.
          const t = multiplyMatrices(textState.tlm, [1, 0, 0, 1, tx, ty]);
          textState.tlm = t;
          textState.tm = t.slice();
          if (op === 'TD') textState.leading = -ty;
        }
        stack.length = 0;
        continue;
      }
      if (op === 'T*') {
        const t = multiplyMatrices(textState.tlm, [1, 0, 0, 1, 0, -textState.leading]);
        textState.tlm = t;
        textState.tm = t.slice();
        stack.length = 0;
        continue;
      }
      if (op === 'Tj' || op === "'" || op === '"') {
        const strs = stack.filter((t) => t.t === 'str');
        if (op === '"') {
          const nums = stack.filter((t) => t.t === 'num');
          if (nums.length >= 2) {
            textState.tw = nums[nums.length - 2].v;
            textState.tc = nums[nums.length - 1].v;
          }
        }
        if (op !== 'Tj') {
          const t = multiplyMatrices(textState.tlm, [1, 0, 0, 1, 0, -textState.leading]);
          textState.tlm = t;
          textState.tm = t.slice();
        }
        if (strs.length >= 1) showText(strs[strs.length - 1].bytes);
        stack.length = 0;
        continue;
      }
      if (op === 'TJ') {
        for (const t of stack) {
          if (t.t === 'str') {
            showText(t.bytes);
          } else if (t.t === 'num') {
            // Positive TJ numbers move glyphs left by N/1000 em (scaled by Tz).
            advanceText(((-t.v / 1000) * textState.fontSize * textState.tz) / 100);
          }
        }
        stack.length = 0;
        continue;
      }

      // ---- XObjects ----
      if (op === 'Do') {
        const nameTok = [...stack].reverse().find((t) => t.t === 'name');
        if (nameTok) {
          const xobjDict = getSubDict(currentResources, 'XObject');
          if (xobjDict) {
            const keyName = PDFName.of(nameTok.v);
            const rawRef = xobjDict.get(keyName);
            const xobj = rawRef ? context.lookup(rawRef) : null;
            const dict = streamDictOf(xobj);
            if (dict) {
              const subtype = decodeNameObj(dict.lookup(PDFName.of('Subtype')));
              if (subtype === 'Image') {
                if (
                  fillAlpha > 0 &&
                  Math.hypot(currentCtm[0], currentCtm[1]) > 0 &&
                  Math.hypot(currentCtm[2], currentCtm[3]) > 0
                ) {
                  // Only visible, non-white ink counts for bleed. White paper
                  // and transparent SMask/ImageMask areas inside the raster are
                  // excluded; an undecodable raster falls back conservatively
                  // to its full unit square.
                  const analysis = imageAnalyzer ? imageAnalyzer.analyze(xobj, dict) : null;
                  let inkRect = { minX: 0, minY: 0, maxX: 1, maxY: 1 };
                  let hasPotentialInk = true;
                  if (analysis) {
                    if (analysis.inkBounds) {
                      inkRect = {
                        minX: analysis.inkBounds.minU,
                        minY: analysis.inkBounds.minV,
                        maxX: analysis.inkBounds.maxU,
                        maxY: analysis.inkBounds.maxV,
                      };
                    } else if (analysis.boundsVerified) {
                      hasPotentialInk = false;
                    }
                  }
                  if (hasPotentialInk) {
                    const b = transformBBox(currentCtm, inkRect);
                    if (addPaintedBBox(b)) {
                      recordImage({ streamObj: xobj, refVal: rawRef, name: nameTok.v, ctm: currentCtm });
                    }
                  }
                }
              } else if (subtype === 'Form' && depth < MAX_FORM_DEPTH) {
                const refKey = rawRef instanceof PDFRef ? rawRef.toString() : `form@${depth}:${nameTok.v}:${images.length}`;
                if (!activeForms.has(refKey)) {
                  const formMatrix = toNumberArray(pdfLib, context, dict.lookup(PDFName.of('Matrix')), 6) || IDENTITY;
                  // The form matrix is applied first, then the caller's CTM.
                  const formCtm = multiplyMatrices(currentCtm, formMatrix);
                  const formResRaw = dict.lookup(PDFName.of('Resources'));
                  const formRes = formResRaw ? context.lookup(formResRaw) : null;
                  const formResources = formRes instanceof PDFDict ? formRes : currentResources;
                  const formBytes = decodeStreamBytes(pdfLib, xobj);
                  if (formBytes) {
                    const bboxConstraint = toNumberArray(pdfLib, context, dict.lookup(PDFName.of('BBox')), 4);
                    let formBBox = null;
                    if (bboxConstraint) {
                      formBBox = transformBBox(formCtm, {
                        minX: Math.min(bboxConstraint[0], bboxConstraint[2]),
                        minY: Math.min(bboxConstraint[1], bboxConstraint[3]),
                        maxX: Math.max(bboxConstraint[0], bboxConstraint[2]),
                        maxY: Math.max(bboxConstraint[1], bboxConstraint[3]),
                      });
                    }
                    let childClip = currentClip;
                    if (formBBox) {
                      childClip = childClip ? intersectBBox(childClip, formBBox) : formBBox;
                    }
                    const child = emptyBBox();
                    activeForms.add(refKey);
                    try {
                      scanStreamText(decodeText(formBytes), formResources, formCtm, child, depth + 1, activeForms, {
                        clip: childClip,
                        fillAlpha,
                        strokeAlpha,
                        lineWidth,
                        fillSpace,
                        strokeSpace,
                        fillWhite,
                        strokeWhite,
                        fillKind,
                        strokeKind,
                        fillComps: fillComps.slice(),
                        strokeComps: strokeComps.slice(),
                        textState: { ...textState, tm: IDENTITY.slice(), tlm: IDENTITY.slice() },
                      });
                    } finally {
                      activeForms.delete(refKey);
                    }
                    const clipped = formBBox ? intersectBBox(child, formBBox) : child;
                    if (!isEmptyBBox(clipped)) addPaintedBBox(clipped);
                  }
                }
              }
            }
          }
        }
        stack.length = 0;
        continue;
      }

      // Any other operator: clear operand stack.
      stack.length = 0;
    }
  }

  const pageResourcesRaw = pageNode.lookup(PDFName.of('Resources'));
  const pageResources = pageResourcesRaw ? context.lookup(pageResourcesRaw) : null;
  const resources = pageResources instanceof PDFDict ? pageResources : null;

  try {
    scanStreamText(pageText, resources, IDENTITY, rootBBox, 0, new Set());
  } catch {
    // Malformed streams should not break the whole analysis.
  }

  return {
    images,
    contentBBox: isEmptyBBox(rootBBox) ? null : rootBBox,
    hasPaintedContent,
    fontUsage: Array.from(fontUsageMap.values()).map((u) => ({
      ...u,
      used: u.shows > 0,
      resourceNames: u.resourceNames.slice(),
    })),
    rgbUsage: Array.from(rgbUsageMap.values()).map((u) => ({ ...u, values: u.values.slice() })),
  };
}

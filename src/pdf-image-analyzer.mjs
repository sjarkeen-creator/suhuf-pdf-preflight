/**
 * SUHUF-PDF-PREFLIGHT-001 — local raster inspection.
 *
 * Decodes the image types handled by pdf-lib (Flate/LZW/RunLength/... and
 * Indexed palettes) and measures what is actually painted:
 *   - the bounding box of visible, non-white ink inside the image (alpha and
 *     SMask/ImageMask transparency included), in PDF image-unit coordinates;
 *   - whether the base raster is a single flat colour (a fill, not a picture);
 *   - whether RGB pixels are black-only, neutral grey or chromatic.
 *
 * Deliberately conservative: whenever pixels or transparency cannot be
 * decoded (for example DCT/JPEG or JPX), `verified` is false and callers must
 * neither claim the area is ink-free nor claim the image is colour-neutral.
 */

const WHITE_CUT = 254; // 250..255 noise is treated as near-white; 254/255 is ink-conservative.
const CHROMA_CUT = 10; // RGB channel spread in 0..255 above which a visible pixel is chromatic.

function hashBytes(bytes) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b + ((i & 0xff) << 1);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/**
 * @param {object} pdfLib pdf-lib module namespace
 */
export function createPdfImageAnalyzer(pdfLib) {
  const { PDFName, PDFDict, PDFArray, PDFRawStream, decodePDFRawStream } = pdfLib;
  const cache = new Map();

  const numeric = (obj, fallback = 0) => {
    if (obj === null || obj === undefined) return fallback;
    if (typeof obj.asNumber === 'function') {
      const n = obj.asNumber();
      return Number.isFinite(n) ? n : fallback;
    }
    if (typeof obj === 'number') return Number.isFinite(obj) ? obj : fallback;
    return fallback;
  };
  const nameOf = (obj) => {
    if (!obj) return '';
    if (typeof obj.decodeText === 'function') return obj.decodeText();
    const s = String(obj.encodedName || obj.toString() || '');
    return s.startsWith('/') ? s.slice(1) : s;
  };

  function dictOf(obj) {
    if (!obj) return null;
    if (obj.dict instanceof PDFDict) return obj.dict;
    if (obj instanceof PDFDict) return obj;
    return null;
  }
  function decodeStream(stream) {
    if (!stream) return { ok: false, reason: 'IMAGE_STREAM_MISSING' };
    try {
      const out = decodePDFRawStream(stream).decode();
      if (out instanceof Uint8Array) return { ok: true, bytes: out };
      return { ok: false, reason: 'IMAGE_DECODER_UNSUPPORTED' };
    } catch (err) {
      return { ok: false, reason: 'IMAGE_DECODER_UNSUPPORTED', message: String(err?.message || err) };
    }
  }

  function inspectColorSpace(csObj, context) {
    const resolved = csObj ? context.lookup(csObj) : null;
    if (resolved instanceof PDFName) {
      const k = nameOf(resolved);
      if (k === 'DeviceGray' || k === 'G') return { kind: 'gray', components: 1, space: 'DeviceGray' };
      if (k === 'DeviceRGB' || k === 'RGB') return { kind: 'rgb', components: 3, space: 'DeviceRGB' };
      if (k === 'DeviceCMYK' || k === 'CMYK') return { kind: 'cmyk', components: 4, space: 'DeviceCMYK' };
      return { kind: 'unknown', components: 0, space: k };
    }
    if (!(resolved instanceof PDFArray) || resolved.size() === 0) return { kind: 'unknown', components: 0, space: 'Unknown' };
    const head = nameOf(context.lookup(resolved.get(0)));
    if (head === 'Indexed' || head === 'I') {
      if (resolved.size() < 4) return { kind: 'unknown', components: 0, space: 'Indexed' };
      const base = inspectColorSpace(resolved.get(1), context);
      return {
        kind: 'indexed',
        components: 1,
        base,
        hival: Math.max(0, Math.trunc(numeric(context.lookup(resolved.get(2)), 0))),
        lookup: context.lookup(resolved.get(3)),
      };
    }
    if (head === 'ICCBased') {
      const stream = resolved.size() > 1 ? context.lookup(resolved.get(1)) : null;
      const d = dictOf(stream);
      const n = d ? numeric(d.lookup(PDFName.of('N')), 0) : 0;
      if (n === 1) return { kind: 'gray', components: 1, space: 'ICCBased(Gray)' };
      if (n === 3) return { kind: 'rgb', components: 3, space: 'ICCBased(RGB)' };
      if (n === 4) return { kind: 'cmyk', components: 4, space: 'ICCBased(CMYK)' };
      return { kind: 'unknown', components: 0, space: `ICCBased(${n})` };
    }
    if (head === 'CalGray') return { kind: 'gray', components: 1, space: 'CalGray' };
    if (head === 'CalRGB') return { kind: 'rgb', components: 3, space: 'CalRGB' };
    if (head === 'Separation' || head === 'DeviceN' || head === 'Pattern') return { kind: 'special', components: 0, space: head };
    return { kind: 'unknown', components: 0, space: head || 'Unknown' };
  }

  function decodeLookupBytes(obj) {
    if (!obj) return null;
    if (obj instanceof Uint8Array) return obj;
    if (typeof obj.asBytes === 'function') {
      try { return obj.asBytes(); } catch {}
    }
    const dec = decodeStream(obj);
    return dec.ok ? dec.bytes : null;
  }

  function getDecode(dict) {
    const raw = dict.lookup(PDFName.of('Decode'));
    const arr = raw ? dict.context.lookup(raw) : null;
    if (!(arr instanceof PDFArray)) return null;
    const out = [];
    for (let i = 0; i < arr.size(); i++) out.push(numeric(dict.context.lookup(arr.get(i)), 0));
    return out;
  }

  function readSample(bytes, index, bpc) {
    if (bpc === 8) return bytes[index] ?? 0;
    if (bpc === 16) return bytes[index * 2] ?? 0; // high byte: sufficient for colour/ink bounds
    // Packed samples: index is the sample index in the row-major sample stream.
    const bit = index * bpc;
    const byte = bytes[bit >> 3] ?? 0;
    const shift = 8 - bpc - (bit & 7);
    const raw = (byte >> shift) & ((1 << bpc) - 1);
    return Math.round((raw * 255) / ((1 << bpc) - 1));
  }

  function sampleMaskByte(bytes, mw, mh, bpc, x, y, decode) {
    if (!bytes || !(bytes.length > 0)) return -1;
    let raw;
    if (bpc === 8) raw = bytes[y * mw + x] ?? 0;
    else if (bpc === 16) raw = bytes[(y * mw + x) * 2] ?? 0;
    else {
      const rowBytes = Math.ceil((mw * bpc) / 8);
      const bit = x * bpc;
      const byte = bytes[y * rowBytes + (bit >> 3)] ?? 0;
      raw = (byte >> (8 - bpc - (bit & 7))) & ((1 << bpc) - 1);
      raw = Math.round((raw * 255) / ((1 << bpc) - 1));
    }
    // /Decode [1 0] reverses the stencil/alpha sense.
    if (decode && decode.length >= 2 && decode[0] > decode[1]) raw = 255 - raw;
    return raw;
  }

  function emptyResult() {
    return {
      verified: false,
      baseDecoded: false,
      alphaVerified: false,
      reason: null,
      width: 0,
      height: 0,
      bitsPerComponent: 0,
      colorModel: 'unknown',
      colorSpace: 'Unknown',
      isMask: false,
      isUniform: false,
      uniformColor: null,
      hasTransparency: false,
      maskKind: null,
      maskWidth: null,
      maskHeight: null,
      rgbNature: 'notRGB',
      inkCoverageRatio: 0,
      inkPixels: 0,
      inkBounds: null, // PDF image-unit square: u 0..1 left→right, v 0..1 bottom→top
      boundsVerified: false,
      decodedBaseBytes: 0,
    };
  }

  function analyze(streamObj, dict) {
    if (!streamObj || !dict) return { ...emptyResult(), reason: 'IMAGE_STREAM_MISSING' };
    const rawBytes = streamObj.contents instanceof Uint8Array ? streamObj.contents : new Uint8Array(0);
    const w = Math.trunc(numeric(dict.lookup(PDFName.of('Width')), 0));
    const h = Math.trunc(numeric(dict.lookup(PDFName.of('Height')), 0));
    const bpc = Math.trunc(numeric(dict.lookup(PDFName.of('BitsPerComponent')), 1));
    const maskFlag = dict.lookup(PDFName.of('ImageMask'));
    const isMask = maskFlag === true || (maskFlag && typeof maskFlag.asBoolean === 'function' && maskFlag.asBoolean());
    const maskObj = dict.lookup(PDFName.of('SMask'));
    const maskDict = dictOf(maskObj);
    const explicitMask = dict.lookup(PDFName.of('Mask'));
    const rawHash = rawBytes.length ? hashBytes(rawBytes) : 'none';
    const maskHash = maskObj && maskObj.contents instanceof Uint8Array ? hashBytes(maskObj.contents) : 'nomask';
    const key = `${rawHash}:${rawBytes.length}:${maskHash}:${w}x${h}:${bpc}:${isMask ? 'm' : 'i'}:${dict.lookup(PDFName.of('ColorSpace'))?.toString?.() || ''}`;
    if (cache.has(key)) return cache.get(key);

    const res = emptyResult();
    res.width = w;
    res.height = h;
    res.bitsPerComponent = bpc;
    res.isMask = isMask;
    res.decodedBaseBytes = rawBytes.length;
    if (!(w > 0) || !(h > 0)) {
      res.reason = 'IMAGE_DIMENSIONS_INVALID';
      cache.set(key, res);
      return res;
    }
    if (![1, 2, 4, 8, 16].includes(bpc)) {
      res.reason = 'IMAGE_BITS_PER_COMPONENT_UNSUPPORTED';
      cache.set(key, res);
      return res;
    }
    if (isMask) res.hasTransparency = true;
    if (maskDict) {
      res.hasTransparency = true;
      res.maskKind = 'smask';
      res.maskWidth = Math.trunc(numeric(maskDict.lookup(PDFName.of('Width')), w));
      res.maskHeight = Math.trunc(numeric(maskDict.lookup(PDFName.of('Height')), h));
    } else if (explicitMask instanceof PDFArray) {
      res.hasTransparency = true;
      res.maskKind = 'color-key';
    } else if (explicitMask && (explicitMask.dict || explicitMask.contents)) {
      res.hasTransparency = true;
      res.maskKind = 'explicit-mask';
    }

    const base = decodeStream(streamObj);
    if (!base.ok) {
      res.reason = base.reason || 'IMAGE_DECODER_UNSUPPORTED';
      res.alphaVerified = !res.hasTransparency;
      cache.set(key, res);
      return res;
    }
    res.baseDecoded = true;

    let cs;
    if (isMask) cs = { kind: 'gray', components: 1, space: 'ImageMask' };
    else cs = inspectColorSpace(dict.lookup(PDFName.of('ColorSpace')), dict.context);
    res.colorModel = cs.kind === 'indexed' ? `indexed-${cs.base.kind}` : cs.kind;
    if (cs.kind === 'rgb' || (cs.kind === 'indexed' && cs.base.kind === 'rgb')) res.rgbNature = 'unknown';
    else res.rgbNature = 'notRGB';

    // ---- Alpha / SMask -----------------------------------------------------
    let mask = null;
    if (maskDict) {
      const mw = res.maskWidth;
      const mh = res.maskHeight;
      const mbpc = Math.trunc(numeric(maskDict.lookup(PDFName.of('BitsPerComponent')), 8));
      const md = decodeStream(maskObj);
      if (md.ok && mw > 0 && mh > 0 && [1, 2, 4, 8, 16].includes(mbpc)) {
        mask = { bytes: md.bytes, w: mw, h: mh, bpc: mbpc, decode: getDecode(maskDict), alphaVerified: true };
      } else {
        res.alphaVerified = false;
        res.reason = md.reason || 'SMASK_DECODE_FAILED';
      }
    } else if (res.maskKind === 'explicit-mask' || res.maskKind === 'color-key') {
      // Explicit masks/color keys are rarer; remain conservative rather than
      // pretending transparent pixels were evaluated.
      res.alphaVerified = false;
      res.reason = res.maskKind === 'color-key' ? 'COLOR_KEY_MASK_UNSUPPORTED' : 'EXPLICIT_MASK_UNSUPPORTED';
    } else {
      res.alphaVerified = true;
    }
    if (mask) res.alphaVerified = true;

    const n = cs.kind === 'indexed' ? 1 : cs.components || 0;
    if (cs.kind === 'unknown' || cs.kind === 'special' || n === 0) {
      res.alphaVerified = !res.hasTransparency || !!mask;
      res.reason = 'IMAGE_COLORSPACE_UNSUPPORTED';
      cache.set(key, res);
      return res;
    }

    // ---- Indexed palette ---------------------------------------------------
    let pal = null;
    if (cs.kind === 'indexed') {
      const baseN = cs.base.components || 0;
      if (!baseN || cs.base.kind === 'special' || cs.base.kind === 'unknown') {
        res.reason = 'IMAGE_COLORSPACE_UNSUPPORTED';
        cache.set(key, res);
        return res;
      }
      const bytes = decodeLookupBytes(cs.lookup);
      if (!bytes || bytes.length < (cs.hival + 1) * baseN) {
        res.reason = 'INDEXED_PALETTE_UNREADABLE';
        cache.set(key, res);
        return res;
      }
      const count = cs.hival + 1;
      const pr = new Uint8Array(count), pg = new Uint8Array(count), pb = new Uint8Array(count);
      for (let i = 0; i < count; i++) {
        const off = i * baseN;
        if (cs.base.kind === 'gray') {
          pr[i] = pg[i] = pb[i] = bytes[off] ?? 0;
        } else if (cs.base.kind === 'rgb') {
          pr[i] = bytes[off] ?? 0; pg[i] = bytes[off + 1] ?? 0; pb[i] = bytes[off + 2] ?? 0;
        } else {
          const c = (bytes[off] ?? 0) / 255, m = (bytes[off + 1] ?? 0) / 255, y = (bytes[off + 2] ?? 0) / 255, k = (bytes[off + 3] ?? 0) / 255;
          pr[i] = Math.round((1 - c) * (1 - k) * 255); pg[i] = Math.round((1 - m) * (1 - k) * 255); pb[i] = Math.round((1 - y) * (1 - k) * 255);
        }
      }
      pal = { pr, pg, pb, count };
    }
    const isRgbModel = cs.kind === 'rgb' || (cs.kind === 'indexed' && cs.base.kind === 'rgb');

    const getBaseRgb = (index, x, y, out) => {
      if (cs.kind === 'indexed') {
        let idx;
        if (bpc === 8) idx = base.bytes[y * w + x] ?? 0;
        else idx = Math.round((readSample(base.bytes, y * w + x, bpc) * ((1 << bpc) - 1)) / 255);
        idx = Math.max(0, Math.min(pal.count - 1, idx));
        out[0] = pal.pr[idx]; out[1] = pal.pg[idx]; out[2] = pal.pb[idx];
        return false;
      }
      const p = (y * w + x) * n;
      if (cs.kind === 'gray') {
        const v = readSample(base.bytes, p, bpc);
        out[0] = out[1] = out[2] = v;
      } else if (cs.kind === 'rgb') {
        out[0] = readSample(base.bytes, p, bpc);
        out[1] = readSample(base.bytes, p + 1, bpc);
        out[2] = readSample(base.bytes, p + 2, bpc);
      } else {
        const c = readSample(base.bytes, p, bpc) / 255;
        const m = readSample(base.bytes, p + 1, bpc) / 255;
        const yv = readSample(base.bytes, p + 2, bpc) / 255;
        const k = readSample(base.bytes, p + 3, bpc) / 255;
        out[0] = Math.round((1 - c) * (1 - k) * 255);
        out[1] = Math.round((1 - m) * (1 - k) * 255);
        out[2] = Math.round((1 - yv) * (1 - k) * 255);
      }
      return true;
    };

    const first = [0, 0, 0];
    const cur = [0, 0, 0];
    getBaseRgb(0, 0, 0, first);
    let uniform = true;

    // ---- Base image / explicit ImageMask ----------------------------------
    if (isMask) {
      // Stencil mask: a set sample paints the current fill colour. Its pattern
      // is a 1-component mask, not a resolution-limited colour picture.
      const m = { w, h, bpc, bytes: base.bytes, decode: getDecode(dict), alphaVerified: true };
      const bounds = maskInkBBox(m);
      res.isUniform = false;
      res.inkBounds = bounds.bounds;
      res.boundsVerified = true;
      res.alphaVerified = true;
      res.verified = true;
      res.inkPixels = bounds.count;
      res.inkCoverageRatio = bounds.count / (w * h);
      res.colorModel = 'mask';
      res.rgbNature = 'notRGB';
      cache.set(key, res);
      return res;
    }

    // Detect a flat base colour. Real pictures normally stop this scan on the
    // first few pixels; only truly uniform colour fills scan the whole raster.
    scanUniform: for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (x === 0 && y === 0) continue;
        getBaseRgb(0, x, y, cur);
        if (cur[0] !== first[0] || cur[1] !== first[1] || cur[2] !== first[2]) {
          uniform = false;
          break scanUniform;
        }
      }
    }
    res.isUniform = uniform;
    res.uniformColor = uniform ? first.slice() : null;

    const maskDefined =
      !!mask &&
      (uniform || (w <= 4 && h <= 4 && (mask.w > w || mask.h > h)));

    if (maskDefined) {
      // The RGB/Gray base is only a flat colour carrier; the visible artwork is
      // the stencil/SMask. Quality must therefore not be judged from base DPI.
      let bounds = null;
      let count = 0;
      if (uniform) {
        const white = first[0] >= WHITE_CUT && first[1] >= WHITE_CUT && first[2] >= WHITE_CUT;
        if (!white) {
          bounds = maskInkBBox(mask);
          count = bounds.count;
        }
      } else {
        // Tiny colour palette + independent higher-resolution soft mask.
        let minX = mask.w, minY = mask.h, maxX = -1, maxY = -1;
        const tiny = new Uint8Array(w * h * 3);
        getBaseRgb(0, 0, 0, first);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { getBaseRgb(0, x, y, cur); const off = (y * w + x) * 3; tiny[off] = cur[0]; tiny[off + 1] = cur[1]; tiny[off + 2] = cur[2]; }
        for (let my = 0; my < mask.h; my++) for (let mx = 0; mx < mask.w; mx++) {
          if (sampleMaskByte(mask.bytes, mask.w, mask.h, mask.bpc, mx, my, mask.decode) <= 0) continue;
          const bx = Math.min(w - 1, Math.floor((mx * w) / mask.w));
          const by = Math.min(h - 1, Math.floor((my * h) / mask.h));
          const off = (by * w + bx) * 3;
          if (tiny[off] >= WHITE_CUT && tiny[off + 1] >= WHITE_CUT && tiny[off + 2] >= WHITE_CUT) continue;
          count++;
          if (mx < minX) minX = mx; if (my < minY) minY = my; if (mx > maxX) maxX = mx; if (my > maxY) maxY = my;
        }
        if (count > 0) bounds = { bounds: maskPdfBounds(minX, minY, maxX, maxY, mask.w, mask.h), count };
      }
      res.boundsVerified = true;
      res.verified = true;
      res.alphaVerified = true;
      res.inkBounds = bounds ? bounds.bounds : null;
      res.inkPixels = count;
      res.inkCoverageRatio = count / (mask.w * mask.h);
      res.rgbNature = !isRgbModel ? 'notRGB' : uniform ? classifyUniformRgb(first) : detectMaskedTinyNature(tiny, mask, w, h);
      res.maskDefined = true;
      cache.set(key, res);
      return res;
    }

    // ---- Visible ink bounds + colour nature of an ordinary raster ---------
    const sameMask = mask && mask.w === w && mask.h === h;
    const useMask = mask && res.alphaVerified;
    let minX = w, minY = h, maxX = -1, maxY = -1;
    let inkPixels = 0, transparentPixels = 0, visibleInkChrom = 0, chromaticInkPixels = 0;
    let maxInkChannel = 0, blackOnly = true;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        getBaseRgb(0, x, y, cur);
        let alpha = 255;
        if (useMask) {
          const mx = sameMask ? x : Math.min(mask.w - 1, Math.floor((x * mask.w) / w));
          const my = sameMask ? y : Math.min(mask.h - 1, Math.floor((y * mask.h) / h));
          alpha = sampleMaskByte(mask.bytes, mask.w, mask.h, mask.bpc, mx, my, mask.decode);
        } else if (res.maskKind === 'explicit-mask') {
          alpha = 255; // conservative: unreadable explicit mask treated as opaque
        }
        if (alpha <= 0) { transparentPixels++; continue; }
        const ink = cur[0] < WHITE_CUT || cur[1] < WHITE_CUT || cur[2] < WHITE_CUT;
        if (!ink) continue;
        inkPixels++;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (isRgbModel) {
          const mx = Math.max(cur[0], cur[1], cur[2]);
          const mn = Math.min(cur[0], cur[1], cur[2]);
          const c = mx - mn;
          visibleInkChrom += c;
          if (c > CHROMA_CUT) chromaticInkPixels++;
          if (mx > maxInkChannel) maxInkChannel = mx;
          if (mx > 16) blackOnly = false;
        }
      }
    }
    res.boundsVerified = res.alphaVerified;
    res.verified = res.alphaVerified;
    res.inkPixels = inkPixels;
    res.inkCoverageRatio = inkPixels / (w * h);
    if (inkPixels > 0) res.inkBounds = boundsFromExtents(minX, minY, maxX, maxY, w, h);
    res.transparentPixels = transparentPixels;
    if (isRgbModel) {
      const chromaticRatio = inkPixels > 0 ? chromaticInkPixels / inkPixels : 0;
      const avgChroma = inkPixels > 0 ? visibleInkChrom / inkPixels : 0;
      if (inkPixels === 0) res.rgbNature = 'neutralGray';
      else if (chromaticRatio >= 0.01 || avgChroma > 3.2) res.rgbNature = 'colored';
      else if (blackOnly) res.rgbNature = 'black';
      else res.rgbNature = 'neutralGray';
      res.chromaticInkPixels = chromaticInkPixels;
      res.chromaticRatio = Math.round(chromaticRatio * 10000) / 10000;
      res.avgChroma = Math.round(avgChroma * 100) / 100;
    } else {
      res.rgbNature = 'notRGB';
    }
    if (res.alphaVerified && res.baseDecoded) res.reason = null;
    else if (!res.reason) res.reason = 'IMAGE_VERIFICATION_INCOMPLETE';
    cache.set(key, res);
    return res;
  }

  function classifyUniformRgb(rgb) {
    const [r, g, b] = rgb;
    if (r >= WHITE_CUT && g >= WHITE_CUT && b >= WHITE_CUT) return 'neutralGray';
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx - mn > CHROMA_CUT) return 'colored';
    return mx <= 16 ? 'black' : 'neutralGray';
  }

  function detectMaskedTinyNature(tiny, mask, w, h) {
    let ink = 0, chrom = 0, mxInk = 0, black = true;
    for (let my = 0; my < mask.h; my += Math.max(1, Math.floor(mask.h / 256))) {
      for (let mx = 0; mx < mask.w; mx += Math.max(1, Math.floor(mask.w / 256))) {
        if (sampleMaskByte(mask.bytes, mask.w, mask.h, mask.bpc, mx, my, mask.decode) <= 0) continue;
        const bx = Math.min(w - 1, Math.floor((mx * w) / mask.w));
        const by = Math.min(h - 1, Math.floor((my * h) / mask.h));
        const off = (by * w + bx) * 3;
        const r = tiny[off], g = tiny[off + 1], b = tiny[off + 2];
        if (r >= WHITE_CUT && g >= WHITE_CUT && b >= WHITE_CUT) continue;
        ink++;
        const mx2 = Math.max(r, g, b), mn2 = Math.min(r, g, b);
        if (mx2 - mn2 > CHROMA_CUT) chrom++;
        if (mx2 > mxInk) mxInk = mx2;
        if (mx2 > 16) black = false;
      }
    }
    if (!ink) return 'neutralGray';
    if (chrom / ink >= 0.01) return 'colored';
    return black ? 'black' : 'neutralGray';
  }

  function maskPdfBounds(minX, minY, maxX, maxY, w, h) {
    return {
      minU: Math.max(0, minX / w),
      minV: Math.max(0, 1 - (maxY + 1) / h),
      maxU: Math.min(1, (maxX + 1) / w),
      maxV: Math.min(1, 1 - minY / h),
    };
  }
  function boundsFromExtents(minX, minY, maxX, maxY, w, h) {
    return maskPdfBounds(minX, minY, maxX, maxY, w, h);
  }
  function maskInkBBox(mask) {
    let minX = mask.w, minY = mask.h, maxX = -1, maxY = -1, count = 0;
    for (let y = 0; y < mask.h; y++) {
      for (let x = 0; x < mask.w; x++) {
        const a = sampleMaskByte(mask.bytes, mask.w, mask.h, mask.bpc, x, y, mask.decode);
        if (a <= 0) continue;
        count++;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
    return { count, bounds: count > 0 ? maskPdfBounds(minX, minY, maxX, maxY, mask.w, mask.h) : null };
  }

  return { analyze };
}

export const IMAGE_ANALYZER_LIMITS = Object.freeze({
  decodableFilters: ['FlateDecode', 'LZWDecode', 'RunLengthDecode', 'ASCIIHexDecode', 'ASCII85Decode'],
  opaqueFallbackFilters: ['DCTDecode', 'JPXDecode', 'CCITTFaxDecode'],
  note: 'DCT/JPEG, JPX, CCITT and external-font-free browser canvas decoding are not implemented; such images are reported as unverified and treated conservatively.',
});

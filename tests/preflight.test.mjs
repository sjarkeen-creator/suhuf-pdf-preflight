import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfLib from 'pdf-lib';
import {
  analyzePdf,
  formatPageRanges,
  PRINT_PROFILES,
  resolveOptions,
  DEFAULT_OPTIONS,
} from '../src/preflight-engine.mjs';
import { TRANSLATIONS } from '../src/i18n.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

async function runFixture(fileName, options = {}) {
  const filePath = path.join(FIXTURES_DIR, fileName);
  const rawBefore = await fs.readFile(filePath);
  const hashBefore = crypto.createHash('sha256').update(rawBefore).digest('hex');

  const report = await analyzePdf({
    bytes: new Uint8Array(rawBefore),
    fileName,
    fileSize: rawBefore.byteLength,
    options,
    pdfjsLib,
    pdfLib,
  });

  const rawAfter = await fs.readFile(filePath);
  const hashAfter = crypto.createHash('sha256').update(rawAfter).digest('hex');
  assert.equal(hashAfter, hashBefore, `Original file ${fileName} must not be modified`);

  // Every issue must expose compact page ranges consistent with its page list.
  for (const issue of report.issues) {
    assert.equal(issue.pageRanges, formatPageRanges(issue.pages), `pageRanges mismatch for ${issue.code}`);
  }
  return report;
}

const issuesOf = (report, code) => report.issues.filter((i) => i.code === code);

test('01 - Clean print-ready PDF passes all supported checks; repeated image = 1 unique image / 2 occurrences', async () => {
  const report = await runFixture('01-clean-print-ready.pdf');
  assert.equal(report.overallStatus, 'pass');
  assert.equal(report.checks.integrityAndSecurity.status, 'pass');
  assert.equal(report.checks.pageCountAndSizes.numPages, 2);
  assert.equal(report.checks.pageCountAndSizes.sizesConsistent, true);
  assert.equal(report.checks.fonts.status, 'pass');
  assert.equal(report.checks.fonts.unembeddedCount, 0);
  assert.ok(report.checks.fonts.embeddedCount >= 1);
  assert.equal(report.checks.images.status, 'pass');
  // The same CMYK image XObject is painted on both pages.
  assert.equal(report.checks.images.uniqueImages, 1);
  assert.equal(report.checks.images.totalImages, 1);
  assert.equal(report.checks.images.totalPlacements, 2);
  assert.equal(report.images.length, 1);
  assert.equal(report.images[0].occurrenceCount, 2);
  assert.deepEqual(report.images[0].pages, [1, 2]);
  assert.equal(report.images[0].role, 'essential');
  assert.equal(report.checks.images.minDpiFound, 300);
  assert.equal(report.checks.colorSpaces.status, 'pass');
  assert.equal(report.checks.colorSpaces.hasCMYK, true);
  assert.equal(report.checks.colorSpaces.hasRGB, false);
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.equal(report.checks.advancedUnsupported.status, 'unsupported');
  assert.ok(report.issues.some((i) => i.code === 'ADVANCED_PREPRESS_UNSUPPORTED' && i.severity === 'unsupported'));
  assert.equal(report.issues.some((i) => i.severity === 'error' || i.severity === 'warning'), false);
});

test('02 - Page size and orientation mismatch detected accurately; missing bleed without edge content is informational', async () => {
  const report = await runFixture('02-page-size-mismatch.pdf');
  assert.equal(report.checks.pageCountAndSizes.numPages, 3);
  assert.equal(report.checks.pageCountAndSizes.sizesConsistent, false);
  assert.equal(report.checks.pageCountAndSizes.status, 'warning');
  assert.equal(report.pages[0].orientation, 'portrait');
  assert.equal(report.pages[0].standardSize, 'A4');
  assert.equal(report.pages[1].orientation, 'landscape');
  assert.equal(report.pages[2].standardSize, 'A3');
  const mismatchIssue = issuesOf(report, 'PAGE_SIZE_MISMATCH');
  assert.equal(mismatchIssue.length, 1);
  assert.deepEqual(mismatchIssue[0].pages, [2, 3]);
  assert.equal(mismatchIssue[0].pageRanges, '2-3');
  // Empty pages, unknown never touching the trim edge -> informational only.
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  const bleedInfo = issuesOf(report, 'BLEED_NOT_REQUIRED');
  assert.equal(bleedInfo.length, 1);
  assert.equal(bleedInfo[0].severity, 'info');
  assert.equal(bleedInfo[0].pageRanges, '1-3');
  assert.equal(issuesOf(report, 'MISSING_TRIMBOX').length, 0);
  assert.equal(issuesOf(report, 'MISSING_BLEEDBOX').length, 0);
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  assert.equal(report.overallStatus, 'warning');
});

test('03 - Unembedded Standard14 font triggers FONT_NOT_EMBEDDED error', async () => {
  const report = await runFixture('03-unembedded-font.pdf');
  assert.equal(report.overallStatus, 'error');
  assert.equal(report.checks.fonts.status, 'error');
  assert.ok(report.checks.fonts.unembeddedCount >= 1);
  const issues = issuesOf(report, 'FONT_NOT_EMBEDDED');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, 'error');
  assert.deepEqual(issues[0].pages, [1]);
  assert.equal(issues[0].details.fontName, 'Helvetica');
});

test('04 - Low DPI (<150), Medium DPI (150-299) per unique image, and non-proportional scaling detected', async () => {
  const report = await runFixture('04-low-and-medium-dpi.pdf');
  assert.equal(report.overallStatus, 'error');
  assert.equal(report.checks.images.status, 'error');
  assert.equal(report.checks.images.uniqueImages, 3);
  assert.equal(report.checks.images.totalPlacements, 3);
  assert.equal(report.checks.images.lowDpiCount, 1);
  assert.equal(report.checks.images.mediumDpiCount, 2);
  assert.equal(report.checks.images.okDpiCount, 0);
  assert.equal(report.checks.images.minDpiFound, 100);

  const lowIssues = issuesOf(report, 'IMAGE_LOW_DPI');
  assert.equal(lowIssues.length, 1);
  assert.equal(lowIssues[0].severity, 'error');
  assert.deepEqual(lowIssues[0].pages, [1]);
  assert.equal(lowIssues[0].details.minEffectiveDpi, 100);
  assert.equal(lowIssues[0].details.pixelWidth, 100);

  // One aggregated issue per unique image (image 2 on page 2, image 3 on page 3).
  const medIssues = issuesOf(report, 'IMAGE_MEDIUM_DPI');
  assert.equal(medIssues.length, 2);
  assert.deepEqual(medIssues.map((i) => i.pages).flat().sort((a, b) => a - b), [2, 3]);
  assert.deepEqual(medIssues.map((i) => i.pageRanges), ['2', '3']);
  assert.ok(medIssues.every((i) => i.severity === 'warning'));

  const distIssues = issuesOf(report, 'IMAGE_NON_PROPORTIONAL_SCALING');
  assert.equal(distIssues.length, 1);
  assert.deepEqual(distIssues[0].pages, [3]);
  assert.equal(distIssues[0].details.example.dpiX, 150);
  assert.equal(distIssues[0].details.example.dpiY, 600);
});

test('05 - RGB and Spot (Separation) color spaces detected with page numbers', async () => {
  const report = await runFixture('05-rgb-and-spot-colors.pdf');
  assert.equal(report.checks.colorSpaces.status, 'warning');
  assert.equal(report.checks.colorSpaces.hasRGB, true);
  assert.equal(report.checks.colorSpaces.hasSpot, true);
  assert.ok(report.checks.colorSpaces.spotColors.includes('PantoneRed'));

  const rgbIssues = issuesOf(report, 'COLOR_RGB_DETECTED');
  assert.equal(rgbIssues.length, 1);
  assert.deepEqual(rgbIssues[0].pages, [1]);
  assert.equal(rgbIssues[0].severity, 'warning');

  const spotIssues = issuesOf(report, 'COLOR_SPOT_DETECTED');
  assert.equal(spotIssues.length, 1);
  assert.deepEqual(spotIssues[0].pages, [2]);
  assert.equal(spotIssues[0].severity, 'warning');
});

test('06 - Bleed: error only when content reaches the trim edge; informational when content stays inside', async () => {
  const report = await runFixture('06-missing-and-insufficient-bleed.pdf');
  assert.equal(report.checks.trimAndBleed.status, 'error');
  assert.deepEqual(report.checks.trimAndBleed.missingTrimBoxPages, [2]);
  assert.deepEqual(report.checks.trimAndBleed.missingBleedBoxPages, [2]);
  assert.deepEqual(report.checks.trimAndBleed.insufficientBleedPages, [1, 2]);
  assert.deepEqual(report.checks.trimAndBleed.reachesTrimEdgePages, [1]);
  assert.deepEqual(report.checks.trimAndBleed.bleedNotRequiredPages, [2]);

  // Page 1: explicit TrimBox with 1 mm bleed and full-bleed artwork -> real error.
  const bleedErr = report.issues.find((i) => i.code === 'INSUFFICIENT_BLEED' && i.severity === 'error');
  assert.ok(bleedErr);
  assert.deepEqual(bleedErr.pages, [1]);
  assert.equal(bleedErr.details.reason, 'CONTENT_REACHES_TRIM_EDGE');

  // Page 2: no boxes and no painted content -> informational note, NOT error/warning.
  const bleedInfo = issuesOf(report, 'BLEED_NOT_REQUIRED');
  assert.equal(bleedInfo.length, 1);
  assert.equal(bleedInfo[0].severity, 'info');
  assert.deepEqual(bleedInfo[0].pages, [2]);
  assert.equal(issuesOf(report, 'MISSING_TRIMBOX').length, 0);
  assert.equal(issuesOf(report, 'MISSING_BLEEDBOX').length, 0);
});

test('06b - Legacy bleedPolicy "always" keeps strict bleed-box checking when requested', async () => {
  const report = await runFixture('06-missing-and-insufficient-bleed.pdf', { bleedPolicy: 'always' });
  assert.equal(report.checks.trimAndBleed.status, 'error');
  const bleedErr = report.issues.find((i) => i.code === 'INSUFFICIENT_BLEED' && i.severity === 'error');
  assert.ok(bleedErr);
  assert.deepEqual(bleedErr.pages, [1, 2]);
  assert.equal(bleedErr.details.reason, 'POLICY_ALWAYS');
  const mt = issuesOf(report, 'MISSING_TRIMBOX');
  const mb = issuesOf(report, 'MISSING_BLEEDBOX');
  assert.equal(mt.length, 1);
  assert.equal(mb.length, 1);
  assert.deepEqual(mt[0].pages, [2]);
  assert.deepEqual(mb[0].pages, [2]);
  assert.equal(mt[0].severity, 'warning');
  assert.equal(issuesOf(report, 'BLEED_NOT_REQUIRED').length, 0);
});

test('07 - Corrupt PDF reports FILE_CORRUPT and marks content checks unsupported (not pass)', async () => {
  const report = await runFixture('07-corrupt.pdf');
  assert.equal(report.overallStatus, 'error');
  assert.equal(report.checks.integrityAndSecurity.status, 'error');
  assert.ok(report.issues.some((i) => i.code === 'FILE_CORRUPT'));
  assert.equal(report.checks.fonts.status, 'unsupported');
  assert.equal(report.checks.images.status, 'unsupported');
  assert.equal(report.checks.colorSpaces.status, 'unsupported');
  assert.equal(report.checks.trimAndBleed.status, 'unsupported');
});

test('08 - Non-PDF file reports FILE_INVALID_HEADER and unsupported content checks', async () => {
  const report = await runFixture('08-not-a-pdf.pdf');
  assert.equal(report.overallStatus, 'error');
  assert.ok(report.issues.some((i) => i.code === 'FILE_INVALID_HEADER'));
  assert.equal(report.checks.fonts.status, 'unsupported');
});

test('09 - Empty 0-byte file reports FILE_EMPTY and unsupported content checks', async () => {
  const report = await runFixture('09-empty.pdf');
  assert.equal(report.overallStatus, 'error');
  assert.ok(report.issues.some((i) => i.code === 'FILE_EMPTY'));
  assert.equal(report.checks.pageCountAndSizes.status, 'unsupported');
});

test('10 - Password-protected PDF reports ENCRYPTED_PASSWORD_REQUIRED and unsupported content checks', async () => {
  const report = await runFixture('10-encrypted-password.pdf');
  assert.equal(report.overallStatus, 'error');
  assert.equal(report.checks.integrityAndSecurity.encrypted, true);
  assert.equal(report.checks.integrityAndSecurity.passwordRequired, true);
  assert.ok(report.issues.some((i) => i.code === 'ENCRYPTED_PASSWORD_REQUIRED'));
  assert.equal(report.checks.fonts.status, 'unsupported');
  assert.equal(report.checks.images.status, 'unsupported');
});

test('11 - Trilingual i18n dictionary (ar, tr, en) has complete issue, feature, label, status and profile keys', () => {
  const langs = ['ar', 'tr', 'en'];
  const baseIssues = Object.keys(TRANSLATIONS.en.issues).sort();
  const baseFeatures = Object.keys(TRANSLATIONS.en.unsupportedFeatures).sort();
  const baseLabels = Object.keys(TRANSLATIONS.en.labels).sort();
  for (const l of langs) {
    assert.deepEqual(Object.keys(TRANSLATIONS[l].issues).sort(), baseIssues, `Missing issue keys in ${l}`);
    assert.deepEqual(
      Object.keys(TRANSLATIONS[l].unsupportedFeatures).sort(),
      baseFeatures,
      `Missing unsupportedFeatures keys in ${l}`
    );
    assert.deepEqual(Object.keys(TRANSLATIONS[l].labels).sort(), baseLabels, `Missing label keys in ${l}`);
    for (const s of ['pass', 'warning', 'error', 'info', 'unsupported']) {
      assert.ok(TRANSLATIONS[l].status[s], `Missing status ${s} in ${l}`);
    }
    for (const key of [
      'profileTextBook',
      'profilePictureBook',
      'profileStandard',
      'profileLargeFormat',
      'profileStrict',
    ]) {
      assert.ok(TRANSLATIONS[l][key], `Missing ${key} in ${l}`);
    }
    for (const r of ['essential', 'decorative', 'mask']) {
      assert.ok(TRANSLATIONS[l].roles[r], `Missing role ${r} in ${l}`);
    }
  }
  assert.deepEqual(baseIssues, [
    'ADVANCED_PREPRESS_UNSUPPORTED',
    'BLEED_NOT_REQUIRED',
    'COLOR_RGB_DETECTED',
    'COLOR_SPOT_DETECTED',
    'CONTENT_CHECKS_SKIPPED',
    'ENCRYPTED_PASSWORD_REQUIRED',
    'ENCRYPTED_RESTRICTIONS',
    'FILE_CORRUPT',
    'FILE_EMPTY',
    'FILE_INVALID_HEADER',
    'FONT_INSPECTION_UNAVAILABLE',
    'FONT_NOT_EMBEDDED',
    'IMAGE_DECORATIVE_QUALITY',
    'IMAGE_LOW_DPI',
    'IMAGE_MEDIUM_DPI',
    'IMAGE_NON_PROPORTIONAL_SCALING',
    'INSUFFICIENT_BLEED',
    'MISSING_BLEEDBOX',
    'MISSING_TRIMBOX',
    'NO_PAGES',
    'PAGE_SIZE_MISMATCH',
    'TRIM_BLEED_INSPECTION_UNAVAILABLE',
  ].sort());
});

test('12 - 616-page B&W text book: shared 100 DPI image = 1 unique image, 7 occurrences, ONE aggregated issue with compact page ranges', async () => {
  const report = await runFixture('11-text-book-616-pages.pdf', { profileName: 'text' });
  assert.equal(report.checks.pageCountAndSizes.numPages, 616);
  assert.equal(report.checks.pageCountAndSizes.status, 'pass');
  assert.equal(report.checks.fonts.status, 'pass');
  assert.equal(report.checks.colorSpaces.status, 'pass');
  assert.equal(report.checks.colorSpaces.hasGray, true);

  // Unique vs occurrences
  assert.equal(report.checks.images.uniqueImages, 1);
  assert.equal(report.checks.images.totalPlacements, 7);
  assert.equal(report.checks.images.lowDpiCount, 1);
  assert.equal(report.checks.images.mediumDpiCount, 0);
  assert.equal(report.images.length, 1);
  const img = report.images[0];
  assert.equal(img.pixelWidth, 236);
  assert.equal(img.pixelHeight, 236);
  assert.equal(img.occurrenceCount, 7);
  assert.deepEqual(img.pages, [5, 6, 7, 12, 100, 101, 102]);
  assert.equal(img.minEffectiveDpi, 99.91);
  assert.equal(img.role, 'essential');
  assert.equal(img.status, 'error');
  assert.equal(img.occurrences.length, 7);

  // Aggregated repeated error: exactly one issue for the repeated image.
  const lowIssues = issuesOf(report, 'IMAGE_LOW_DPI');
  assert.equal(lowIssues.length, 1);
  assert.equal(lowIssues[0].severity, 'error');
  assert.deepEqual(lowIssues[0].pages, [5, 6, 7, 12, 100, 101, 102]);
  assert.equal(lowIssues[0].pageRanges, '5-7, 12, 100-102');
  assert.equal(lowIssues[0].details.imageId, img.id);
  assert.equal(lowIssues[0].details.occurrences, 7);
  assert.equal(lowIssues[0].details.threshold, 200); // text profile threshold
  assert.equal(lowIssues[0].details.minEffectiveDpi, 99.91);

  // Text book with content inside margins: no bleed errors/warnings, only one info note.
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.equal(issuesOf(report, 'MISSING_TRIMBOX').length, 0);
  assert.equal(issuesOf(report, 'MISSING_BLEEDBOX').length, 0);
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  const info = issuesOf(report, 'BLEED_NOT_REQUIRED');
  assert.equal(info.length, 1);
  assert.equal(info[0].severity, 'info');
  assert.equal(info[0].pages.length, 616);
  assert.equal(info[0].pageRanges, '1-616');

  assert.equal(report.overallStatus, 'error'); // only because of the low-DPI image
  assert.equal(report.meta.profileName, 'text');
});

test('13 - Illustrated book: decorative icons separated from essential images without hiding real low-DPI issues', async () => {
  const report = await runFixture('12-illustrated-mixed-images.pdf', { profileName: 'picture' });
  assert.equal(report.checks.images.uniqueImages, 3);
  assert.equal(report.checks.images.totalPlacements, 6);
  assert.equal(report.checks.images.lowDpiCount, 1);
  assert.equal(report.checks.images.mediumDpiCount, 0);
  assert.equal(report.checks.images.okDpiCount, 1);
  assert.equal(report.checks.images.decorativeFlaggedCount, 1);
  assert.equal(report.checks.images.minDpiFound, 64.58); // essential images only
  assert.equal(report.checks.images.minDpiAllImages, 64.58);
  assert.equal(report.checks.images.status, 'error');

  const [good, low, icon] = report.images;
  assert.equal(good.role, 'essential');
  assert.equal(good.status, 'pass');
  assert.equal(good.occurrenceCount, 2);
  assert.deepEqual(good.pages, [1, 2]);
  assert.equal(good.minEffectiveDpi, 300.06);

  assert.equal(low.role, 'essential');
  assert.equal(low.status, 'error');
  assert.equal(low.minEffectiveDpi, 64.58);

  assert.equal(icon.role, 'decorative');
  assert.equal(icon.status, 'info');
  assert.equal(icon.occurrenceCount, 3);
  assert.deepEqual(icon.pages, [4, 5, 6]);
  assert.equal(icon.minEffectiveDpi, 121.92);

  // The essential low-DPI illustration is a real error (not downgraded).
  const lowIssues = issuesOf(report, 'IMAGE_LOW_DPI');
  assert.equal(lowIssues.length, 1);
  assert.equal(lowIssues[0].severity, 'error');
  assert.deepEqual(lowIssues[0].pages, [3]);
  assert.equal(lowIssues[0].details.decorative, false);
  assert.equal(lowIssues[0].details.threshold, 200);

  // The repeated decorative icon is recorded once as information (not ignored, not an error).
  const decIssues = issuesOf(report, 'IMAGE_DECORATIVE_QUALITY');
  assert.equal(decIssues.length, 1);
  assert.equal(decIssues[0].severity, 'info');
  assert.deepEqual(decIssues[0].pages, [4, 5, 6]);
  assert.equal(decIssues[0].pageRanges, '4-6');
  assert.equal(decIssues[0].details.decorative, true);
  assert.equal(decIssues[0].details.imageId, icon.id);
  assert.equal(issuesOf(report, 'IMAGE_MEDIUM_DPI').length, 0);
  assert.equal(issuesOf(report, 'IMAGE_NON_PROPORTIONAL_SCALING').length, 0);

  // No content at trim edge -> bleed only informational.
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  assert.equal(issuesOf(report, 'BLEED_NOT_REQUIRED')[0].pageRanges, '1-8');
  assert.equal(report.overallStatus, 'error');
});

test('14 - B&W text book profile treats RGB as informational (pass) while colour profile warns', async () => {
  const mono = await runFixture('13-text-book-bw-mono.pdf', { profileName: 'text' });
  assert.equal(mono.checks.colorSpaces.hasRGB, true);
  assert.equal(mono.checks.colorSpaces.status, 'pass');
  const monoRgb = issuesOf(mono, 'COLOR_RGB_DETECTED');
  assert.equal(monoRgb.length, 1);
  assert.equal(monoRgb[0].severity, 'info');
  assert.equal(monoRgb[0].details.colorMode, 'mono');
  assert.deepEqual(monoRgb[0].pages, [1]);
  assert.equal(mono.checks.images.status, 'pass');
  assert.equal(mono.checks.images.minDpiFound, 300);
  assert.equal(mono.checks.trimAndBleed.status, 'pass');
  assert.equal(issuesOf(mono, 'BLEED_NOT_REQUIRED')[0].severity, 'info');
  assert.equal(issuesOf(mono, 'BLEED_NOT_REQUIRED')[0].pageRanges, '1-12');
  assert.equal(mono.overallStatus, 'pass');
  assert.equal(mono.issues.some((i) => i.severity === 'error' || i.severity === 'warning'), false);

  const colour = await runFixture('13-text-book-bw-mono.pdf', { profileName: 'standard' });
  assert.equal(colour.checks.colorSpaces.status, 'warning');
  const colourRgb = issuesOf(colour, 'COLOR_RGB_DETECTED');
  assert.equal(colourRgb.length, 1);
  assert.equal(colourRgb[0].severity, 'warning');
  assert.equal(colourRgb[0].details.colorMode, 'cmyk');
  assert.equal(colour.overallStatus, 'warning');
});

test('15 - Effective DPI is computed from real print size (CTM chain incl. nested Form XObject), not original pixels', async () => {
  const report = await runFixture('14-effective-dpi-scaled-and-form.pdf', { profileName: 'standard' });
  assert.equal(report.checks.images.uniqueImages, 5);
  assert.equal(report.checks.images.totalPlacements, 6);
  assert.equal(report.checks.images.lowDpiCount, 1);
  assert.equal(report.checks.images.mediumDpiCount, 3);
  assert.equal(report.checks.images.okDpiCount, 1);
  assert.equal(report.checks.images.minDpiFound, 148.97);

  const [imgA, imgB, imgC, imgD, imgE] = report.images;
  // Image A: same 600x300 image placed at two different sizes.
  assert.equal(imgA.occurrenceCount, 2);
  assert.deepEqual(imgA.pages, [1, 2]);
  const occA1 = imgA.occurrences.find((o) => o.page === 1);
  const occA2 = imgA.occurrences.find((o) => o.page === 2);
  assert.equal(occA1.effectiveDpi, 300); // 600px / 2in
  assert.equal(occA1.printWidthMm, 50.8);
  assert.equal(occA1.printHeightMm, 25.4);
  assert.equal(occA1.status, 'ok');
  assert.equal(occA2.effectiveDpi, 200); // 600px / 3in
  assert.equal(occA2.printWidthMm, 76.2);
  assert.equal(occA2.status, 'medium');
  assert.equal(imgA.status, 'warning');

  // Image B: 600x600 px @ 72pt = 600 DPI.
  assert.equal(imgB.minEffectiveDpi, 600);
  assert.equal(imgB.status, 'pass');

  // Image C: painted inside a Form XObject which itself is scaled 2x -> 144pt = 2in -> 150 DPI.
  assert.equal(imgC.minEffectiveDpi, 150);
  assert.equal(imgC.occurrences[0].page, 4);
  assert.equal(imgC.occurrences[0].printWidthMm, 50.8);
  assert.equal(imgC.status, 'warning');

  // Image D: 145pt = 2.0139in -> 148.97 DPI -> below 150 error threshold.
  assert.equal(imgD.minEffectiveDpi, 148.97);
  assert.equal(imgD.status, 'error');

  // Image E: exactly 150 DPI -> boundary belongs to the warning band, not error.
  assert.equal(imgE.minEffectiveDpi, 150);
  assert.equal(imgE.status, 'warning');

  const lowIssues = issuesOf(report, 'IMAGE_LOW_DPI');
  assert.equal(lowIssues.length, 1);
  assert.deepEqual(lowIssues[0].pages, [5]);

  const medIssues = issuesOf(report, 'IMAGE_MEDIUM_DPI');
  assert.equal(medIssues.length, 3);
  assert.deepEqual(medIssues.map((i) => i.pageRanges), ['2', '4', '6']);
  assert.equal(medIssues[0].details.occurrences, 2);
  assert.equal(medIssues[0].details.affectedOccurrences, 1);

  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  assert.equal(report.overallStatus, 'error');
});

test('16 - Identical image bytes in two different XObjects count as ONE unique image across pages 1-4', async () => {
  const report = await runFixture('15-duplicate-xobjects-same-content.pdf', { profileName: 'standard' });
  assert.equal(report.checks.images.uniqueImages, 1);
  assert.equal(report.checks.images.totalPlacements, 4);
  assert.equal(report.images.length, 1);
  assert.deepEqual(report.images[0].pages, [1, 2, 3, 4]);
  assert.equal(report.images[0].occurrenceCount, 4);
  assert.equal(report.images[0].minEffectiveDpi, 300);
  assert.equal(report.issues.some((i) => i.code.startsWith('IMAGE_')), false);
  assert.equal(report.overallStatus, 'pass');
});

test('17 - formatPageRanges compacts long page lists', () => {
  assert.equal(formatPageRanges([]), '');
  assert.equal(formatPageRanges([3]), '3');
  assert.equal(formatPageRanges([1, 2]), '1-2');
  assert.equal(formatPageRanges([1, 2, 3, 5, 7, 8, 10]), '1-3, 5, 7-8, 10');
  assert.equal(formatPageRanges([5, 6, 7, 12, 100, 101, 102, 5]), '5-7, 12, 100-102');
  assert.equal(formatPageRanges([7, 6, 5, 1]), '1, 5-7');
  const many = Array.from({ length: 616 }, (_, i) => i + 1);
  assert.equal(formatPageRanges(many), '1-616');
});

test('18 - Print profiles tune DPI thresholds (text 200/300, large 100/150, standard 150/300)', async () => {
  assert.equal(PRINT_PROFILES.text.colorMode, 'mono');
  assert.equal(PRINT_PROFILES.picture.colorMode, 'cmyk');
  assert.equal(resolveOptions({ profileName: 'text' }).minDpiError, 200);
  assert.equal(resolveOptions({ profileName: 'large' }).minDpiError, 100);
  assert.equal(resolveOptions({}).minDpiError, DEFAULT_OPTIONS.minDpiError);

  // Fixture 04 images: 100 DPI, 200 DPI, 150 DPI.
  const text = await runFixture('04-low-and-medium-dpi.pdf', { profileName: 'text' });
  assert.equal(text.checks.images.lowDpiCount, 2); // 100 and 150 are < 200
  assert.equal(text.checks.images.mediumDpiCount, 1); // 200 is in [200, 300)
  assert.deepEqual(issuesOf(text, 'IMAGE_LOW_DPI').map((i) => i.pageRanges).sort(), ['1', '3']);
  assert.equal(issuesOf(text, 'IMAGE_MEDIUM_DPI')[0].details.threshold, 300);

  const large = await runFixture('04-low-and-medium-dpi.pdf', { profileName: 'large' });
  assert.equal(large.checks.images.lowDpiCount, 0);
  assert.equal(large.checks.images.mediumDpiCount, 1); // 100 is in [100, 150)
  assert.equal(large.checks.images.okDpiCount, 1); // 200 passes
  assert.equal(large.images[2].status, 'warning'); // 150 passes DPI but is non-proportionally stretched
  assert.equal(large.images[2].occurrences[0].distorted, true);
  assert.deepEqual(issuesOf(large, 'IMAGE_MEDIUM_DPI').map((i) => i.pageRanges), ['1']);
  assert.deepEqual(issuesOf(large, 'IMAGE_NON_PROPORTIONAL_SCALING').map((i) => i.pageRanges), ['3']);
  assert.equal(issuesOf(large, 'IMAGE_LOW_DPI').length, 0);
});

const approx = (actual, expected, tolerance, message) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message || 'approx'}: expected ${expected} +/- ${tolerance}, got ${actual}`);

test('19 - Real glyph widths and text-matrix placement prevent false bleed detection', async () => {
  const report = await runFixture('16-real-text-metrics-and-tj.pdf', { profileName: 'standard' });
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.deepEqual(report.checks.trimAndBleed.reachesTrimEdgePages, []);
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  assert.equal(issuesOf(report, 'MISSING_TRIMBOX').length, 0);
  assert.equal(issuesOf(report, 'MISSING_BLEEDBOX').length, 0);
  assert.equal(report.overallStatus, 'pass');

  // Page 1: 100 narrow "i" glyphs. Real advance is ~266.6pt (old 0.5em
  // estimate wrongly produced 600pt and crossed the right page edge).
  const p1 = report.pages[0];
  approx(p1.contentBBox.minX, 40, 0.5, 'p1 minX');
  approx(p1.contentBBox.maxX, 306.6, 1.5, 'p1 maxX');
  assert.equal(p1.bleed.status, 'pass');
  assert.equal(p1.bleed.trimEqualsBleed, true);
  assert.equal(p1.bleed.reachesTrimEdge, false);

  // Page 2: TJ chunks with scaled Tm. Two 100-glyph chunks must advance by the
  // chunk width (~266.6pt) plus the -120 TJ kerning (+1.44pt), ending ~564.6pt.
  const p2 = report.pages[1];
  approx(p2.contentBBox.maxX, 564.6, 2.5, 'p2 maxX (TJ advance)');
  assert.equal(p2.bleed.status, 'pass');

  // Page 3: Td must be applied through the scaled text line matrix: the second
  // 50-glyph chunk starts at 20 + 20*12 = 260pt and ends at ~393pt.
  const p3 = report.pages[2];
  approx(p3.contentBBox.maxX, 393.2, 2.5, 'p3 maxX (scaled Td)');
  assert.equal(p3.bleed.status, 'pass');
});

test('20 - Invisible, clipped and off-page elements do not require bleed', async () => {
  const report = await runFixture('17-invisible-clipped-offpage.pdf', { profileName: 'standard' });
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.deepEqual(report.checks.trimAndBleed.reachesTrimEdgePages, []);
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  assert.equal(report.issues.some((i) => i.severity === 'error' || i.severity === 'warning'), false);
  assert.equal(report.overallStatus, 'pass');
  for (const p of report.pages) {
    assert.equal(p.bleed.status, 'pass', `page ${p.page} bleed status`);
    assert.equal(p.bleed.note, 'OK');
    assert.equal(p.bleed.reachesTrimEdge, false);
    assert.equal(p.bleed.trimEqualsBleed, true);
  }

  // p1: opacity 0 text at the right edge -> fully ignored.
  assert.equal(report.pages[0].contentBBox, null);
  // p2: Tr 3 (invisible) text at the right edge -> only the small marker counts.
  assert.ok(report.pages[1].contentBBox);
  assert.ok(report.pages[1].contentBBox.maxX < 100);
  // p3: ca=0 rectangle covering the page -> ignored.
  assert.equal(report.pages[2].contentBBox, null);
  // p4: oversized rect clipped to [20..70] x [20..70].
  const b4 = report.pages[3].contentBBox;
  approx(b4.minX, 20, 0.01, 'p4 minX');
  approx(b4.minY, 20, 0.01, 'p4 minY');
  approx(b4.maxX, 70, 0.01, 'p4 maxX');
  approx(b4.maxY, 70, 0.01, 'p4 maxY');
  // p5: rectangle entirely outside the page -> ignored.
  assert.equal(report.pages[4].contentBBox, null);
  // p6: stroked full-page rect clipped to [20..30] x [20..30].
  const b6 = report.pages[5].contentBBox;
  approx(b6.minX, 20, 0.01, 'p6 minX');
  approx(b6.minY, 20, 0.01, 'p6 minY');
  approx(b6.maxX, 30, 0.01, 'p6 maxX');
  approx(b6.maxY, 30, 0.01, 'p6 maxY');
  // p7: ink-free white fill covering the page -> ignored.
  assert.equal(report.pages[6].contentBBox, null);
  // p8: ink-free white stroke around the page edge -> ignored.
  assert.equal(report.pages[7].contentBBox, null);
});

test('21 - Real edge artwork still triggers INSUFFICIENT_BLEED through clips and Form transforms', async () => {
  const report = await runFixture('18-edge-artwork-clipped-and-form.pdf', { profileName: 'standard' });
  assert.equal(report.checks.trimAndBleed.status, 'error');
  assert.deepEqual(report.checks.trimAndBleed.reachesTrimEdgePages, [1, 2]);
  assert.deepEqual(report.checks.trimAndBleed.insufficientBleedPages, [1, 2]);
  assert.deepEqual(report.checks.trimAndBleed.missingTrimBoxPages, []);
  assert.deepEqual(report.checks.trimAndBleed.missingBleedBoxPages, []);
  const bleedErr = issuesOf(report, 'INSUFFICIENT_BLEED');
  assert.equal(bleedErr.length, 1);
  assert.equal(bleedErr[0].severity, 'error');
  assert.deepEqual(bleedErr[0].pages, [1, 2]);
  assert.equal(bleedErr[0].details.reason, 'CONTENT_REACHES_TRIM_EDGE');
  assert.equal(issuesOf(report, 'MISSING_TRIMBOX').length, 0);
  assert.equal(issuesOf(report, 'MISSING_BLEEDBOX').length, 0);
  assert.equal(report.overallStatus, 'error');

  const mediaW = report.pages[0].boxes.mediaBox.width;
  const mediaH = report.pages[0].boxes.mediaBox.height;
  // p1: clip to the full page keeps the oversized rect bounded by the page.
  assert.equal(report.pages[0].bleed.status, 'error');
  approx(report.pages[0].contentBBox.minX, 0, 0.01, 'p1 minX');
  approx(report.pages[0].contentBBox.maxX, mediaW, 0.01, 'p1 maxX');
  approx(report.pages[0].contentBBox.maxY, mediaH, 0.01, 'p1 maxY');
  // p2: translated CTM x Form Matrix (scale) -> rect from (5,7) to (mediaW+5, mediaH+7),
  // clipped to the page. Wrong matrix order would move it far off the page.
  assert.equal(report.pages[1].bleed.status, 'error');
  approx(report.pages[1].contentBBox.minX, 5, 0.01, 'p2 minX');
  approx(report.pages[1].contentBBox.minY, 7, 0.01, 'p2 minY');
  approx(report.pages[1].contentBBox.maxX, mediaW, 0.01, 'p2 maxX');
  approx(report.pages[1].contentBBox.maxY, mediaH, 0.01, 'p2 maxY');
});

test('22 - Reference book "كيف تكون بخير 13.pdf" (120 pages): content stays inside trim despite identical TrimBox/BleedBox', async () => {
  const refPath = path.join(__dirname, 'reference', 'kayfa-takun-bikhayr-13.pdf');
  const rawBefore = await fs.readFile(refPath);
  const hashBefore = crypto.createHash('sha256').update(rawBefore).digest('hex');
  const report = await analyzePdf({
    bytes: new Uint8Array(rawBefore),
    fileName: 'kayfa-takun-bikhayr-13.pdf',
    fileSize: rawBefore.byteLength,
    options: { profileName: 'standard' },
    pdfjsLib,
    pdfLib,
  });
  const rawAfter = await fs.readFile(refPath);
  assert.equal(crypto.createHash('sha256').update(rawAfter).digest('hex'), hashBefore, 'Reference PDF must not be modified');

  assert.equal(report.checks.pageCountAndSizes.numPages, 120);
  assert.equal(report.checks.pageCountAndSizes.sizesConsistent, true);
  assert.equal(report.checks.trimAndBleed.status, 'pass');
  assert.deepEqual(report.checks.trimAndBleed.missingTrimBoxPages, []);
  assert.deepEqual(report.checks.trimAndBleed.missingBleedBoxPages, []);
  assert.deepEqual(report.checks.trimAndBleed.reachesTrimEdgePages, []);
  assert.deepEqual(report.checks.trimAndBleed.bleedNotRequiredPages, []);
  assert.equal(issuesOf(report, 'INSUFFICIENT_BLEED').length, 0);
  assert.equal(issuesOf(report, 'MISSING_TRIMBOX').length, 0);
  assert.equal(issuesOf(report, 'MISSING_BLEEDBOX').length, 0);
  assert.equal(issuesOf(report, 'BLEED_NOT_REQUIRED').length, 0);
  assert.equal(report.issues.some((i) => i.severity === 'error'), false);
  assert.notEqual(report.overallStatus, 'error');

  const mmToPt = 72 / 25.4;
  const blankPages = [2, 4, 10, 14, 20, 32, 48, 60, 78, 90, 102, 118];
  for (const p of report.pages) {
    // TrimBox == BleedBox everywhere in this InDesign export: not an error by itself.
    assert.equal(p.boxes.explicitTrimBox, true, `page ${p.page} TrimBox`);
    assert.equal(p.boxes.explicitBleedBox, true, `page ${p.page} BleedBox`);
    assert.equal(p.bleed.trimEqualsBleed, true, `page ${p.page} trim==bleed`);
    assert.equal(p.bleed.reachesTrimEdge, false, `page ${p.page} reachesTrimEdge`);
    assert.equal(p.bleed.bleedRequired, false, `page ${p.page} bleedRequired`);
    assert.equal(p.bleed.status, 'pass', `page ${p.page} bleed status`);
    assert.equal(p.bleed.note, 'OK', `page ${p.page} note`);

    if (blankPages.includes(p.page)) {
      assert.equal(p.contentBBox, null, `page ${p.page} should be blank`);
      continue;
    }
    const c = p.contentBBox;
    const t = p.boxes.trimBox;
    assert.ok(c, `page ${p.page} has painted content`);
    // Painted content (with real glyph widths, conservative font ascent/descent,
    // clipping and CTM handling) stays inside the trim area with margin to spare.
    const margins = [
      (c.minX - t.x) / mmToPt,
      (c.minY - t.y) / mmToPt,
      (t.x + t.width - c.maxX) / mmToPt,
      (t.y + t.height - c.maxY) / mmToPt,
    ];
    assert.ok(Math.min(...margins) >= 5, `page ${p.page} min content margin ${Math.min(...margins).toFixed(2)}mm`);
  }

  // Specific regression pages: page 80 previously got maxX ~641pt (outside the
  // 368.5pt-wide page) from the 0.5em width estimate; now it ends ~332-335pt.
  const p80 = report.pages[79];
  assert.ok(p80.contentBBox.maxX > 300 && p80.contentBBox.maxX < 348.5, `page 80 maxX ${p80.contentBBox.maxX}`);
  const p5 = report.pages[4];
  assert.ok(p5.contentBBox.maxX < 348.5, `page 5 maxX ${p5.contentBBox.maxX}`);
});

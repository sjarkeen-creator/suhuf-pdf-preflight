# Suhuf PDF Preflight v1.1.0

**[Open the tool online | تشغيل الأداة مباشرة | Aracı çevrimiçi aç](https://sjarkeen-creator.github.io/suhuf-pdf-preflight/)**

An experimental, local PDF print-readiness checker from **Suhuf Free Tools**, developed by Suhuf Printing & Publishing. Designed to inspect PDFs without uploading or modifying the original documents.

## Getting started

Install Node.js and run these commands from the repository root:

```sh
npm install
npm start
```

Open http://127.0.0.1:4173. The development server is intended for local use only.

### Standalone offline build

```sh
npm run build:standalone
```

Open `dist/SUHUF-PDF-Preflight.html` in Chrome or Edge. The generated HTML bundles the interface, analysis engine, PDF libraries and PDF.js worker. Once built, it is designed to run offline without Node.js or a local server.

## Supported checks

- PDF header, empty or damaged files, encryption and permission restrictions.
- Page count, dimensions in millimeters and points, rotation, orientation and inconsistent page sizes.
- Embedded and subset fonts, with page references for missing fonts.
- Effective image resolution (DPI), including nested Form XObjects and transformations.
- Color spaces: DeviceCMYK, DeviceRGB, DeviceGray, ICCBased, Separation and DeviceN.
- TrimBox, BleedBox and bleed requirements based on visible printed content.
- Arabic, Turkish and English interface; printable and JSON reports.

## Analysis improvements in v1.1.0

- Unique images are identified using content fingerprints, including SHA-256 of pixel data, dimensions, color space and decoding parameters. Repeated occurrences retain page, printed size, resolution and scaling information.
- Effective DPI uses the full transformation chain, including nested forms, and detects disproportionate scaling.
- Repeated findings are grouped by image with compact page ranges (`pages` and `pageRanges`).
- Small decorative images and image masks are reported as informational findings (`IMAGE_DECORATIVE_QUALITY`).
- Smart bleed analysis (`bleedPolicy: 'auto' | 'always'`) considers visible content near the trim edge. Identical TrimBox and BleedBox values are not inherently an error. When bleed is unnecessary, the engine reports `BLEED_NOT_REQUIRED`; insufficient required bleed is an error.
- Text bounds use actual font widths and text positioning operators, including Tm, Tlm, Td, TJ, Tz, Tc, Tw and Ts. The engine also considers geometric transformations, clipping, invisible text, zero opacity and pure white content.
- Polygonal clipping is approximated by its bounding rectangle. Soft masks and optional content groups are not fully analyzed.
- Informational findings remain visible without changing the overall result to warning or error.

### Print profiles

| Profile | Error / warning DPI | Other settings |
| --- | --- | --- |
| text | 200 / 300 | Monochrome text books; RGB/color informational |
| picture | 300 DPI target | 3 mm bleed, CMYK |
| standard | 150 / 300 | 3 mm bleed, CMYK |
| large | 100 / 150 | 3 mm bleed |
| strict | 200 / 300 | 5 mm bleed |

## Known limitations

Total ink coverage, overprint/knockout simulation, very fine hairlines below 0.25 pt and transparency flattening are not supported. Contents of damaged or opening-password-protected PDFs may be unsupported rather than marked as passing.

This is an experimental community release, not a substitute for professional prepress approval. Do not expose the development server publicly.

## Tests

```sh
npm test
npm run build:standalone
npm run test:standalone
```

The fixture generator creates synthetic test PDFs. Private reference PDFs are deliberately excluded from this public repository, so some regression tests and diagnostic scripts may require unavailable fixtures. Browser tests support Chrome and options such as `--browser=edge` and `--headed`. The combined `npm run test:all` script currently uses Windows-specific npm.cmd commands.

## Dependencies

| Library | Declared version | License |
| --- | --- | --- |
| pdfjs-dist | 6.5.438 | Apache-2.0 |
| pdf-lib | 1.17.1 | MIT |
| @pdf-lib/fontkit | 1.1.1 | MIT |
| esbuild | 0.28.2 | MIT |

Fontkit is used for synthetic fixtures; esbuild is a development/build dependency.

## Contributing

Bug reports, reproducible synthetic test cases, translations and pull requests are welcome. Do not submit confidential manuscripts, customer files or copyrighted reference PDFs without permission.

## License

Apache-2.0. See [LICENSE](LICENSE). Third-party libraries retain their respective licenses; see [dependency inventory](THIRD_PARTY_NOTICES.txt). Full bundled notices remain pending. Suhuf branding is not licensed for endorsement.

## العربية

أداة لفحص ملفات PDF قبل الطباعة والتنبيه إلى المشكلات المحتملة. لا تغني عن الفحص المهني النهائي.

## Türkçe

Baskı öncesi PDF dosyalarını kontrol eden ve olası sorunları bildiren araç. Nihai profesyonel kontrolün yerini tutmaz.

## Screenshot

![suhuf-pdf-preflight interface](ChatGPT%20Image%20Dec%2022%2C%202026%2C%2008_11_13%20PM.png)

## Standalone download

[Standalone HTML source](https://raw.githubusercontent.com/sjarkeen-creator/suhuf-pdf-preflight/main/index.html) (save as `index.html` and open locally). No Node.js server is required for this build. The published standalone build is experimental; browser regression verification remains pending.

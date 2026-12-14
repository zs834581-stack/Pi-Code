---
name: pdf-io
description: "Work with PDF files: read/extract text and structure from a PDF, generate a new PDF, or convert between PDF and other formats. Use whenever a .pdf file is involved (input or output), or the user mentions 查看/读取 PDF、生成/导出 PDF、PDF 转文字、转 Word。"
---

# PDF Read / Write

Operate on `.pdf` files. This skill is command-based and assumes the tools actually present on this machine; check availability before running.

## 0. Probe the toolchain first

```bash
command -v pdftotext        # PDF -> text (poppler)  [confirmed available]
command -v pdfinfo          # metadata
command -v pdftoppm         # PDF -> image
command -v gs              # ghostscript (render/convert)
node -v && command -v npx   # for on-demand JS libs
```

Availability on this box (verified): `pdftotext` = yes; `pdftoppm`/`pdfinfo`/`gs` = no; no global node pdf libs (install on demand via npx/npm).

## 1. READ a PDF (extract text / inspect)

Prefer `pdftotext` (already installed):

```bash
# Whole doc, one text file:
pdftotext -layout "report.pdf" "report.txt"     # -layout keeps columns/spaces
pdftotext "report.pdf" "report.txt"             # simple, flowing text

# Just metadata:
pdfinfo "report.pdf" 2>/dev/null || pdftotext -f 1 -l 1 "report.pdf" -   # page 1 to stdout

# Page range:
pdftotext -f 2 -l 5 "report.pdf" -             # print pages 2-5 to stdout
```

If `pdftotext` is missing or the PDF is image-only (scanned, no text layer), fall back to:
```bash
# Scanned/image PDFs need OCR (not installed by default):
npx -y pdf2json "scan.pdf" "scan.json"   # extracts words; still needs a text layer
# True OCR of images requires an OCR engine (Tesseract) - see note in image-ocr skill.
```

Then `read` the resulting `.txt` to answer the user's question about the PDF.

## 2. GENERATE a PDF

Pick the method that matches the content source. None of these libs are preinstalled; install on demand.

### 2a. From HTML/Markdown (best for reports, pretty output)
Headless Chrome is not installed here, so use the lightest that works:

```bash
# Option A: weasyprint (HTML/CSS -> PDF, pure-python) if python available:
#   pip install weasyprint
# Option B: npx-based (needs a browser). Since no chromium here, prefer:

# Option C (most reliable here): build the PDF programmatically with pdf-lib,
#   no browser needed, works offline:
npm i pdf-lib      # or: npx -y pdf-lib
```

pdf-lib example (JS, run with node):
```js
// make-pdf.js
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
const doc = await PDFDocument.create();
const page = doc.addPage([595, 842]);               // A4 portrait (pt)
page.drawText("Hello 报告", { x: 50, y: 770, size: 20, font: (await doc.embedFont(StandardFonts.Helvetica)) });
// NOTE: built-in fonts do not cover CJK. For Chinese text, embed a CJK TTF:
// const font = await doc.embedFont(await doc.embedFont(StandardFonts.Helvetica)); // ascii only
// For CJK: download a .ttf (e.g. NotoSansSC) and:
// const ttf = fs.readFileSync("NotoSansSC-Regular.ttf");
// const font = await doc.embedFont(ttf);
const bytes = await doc.save();
await Bun?fs?; // (in plain node:) fs.writeFileSync("out.pdf", Buffer.from(bytes));
```

If you need CJK (Chinese) and want the least hassle, prefer **Markdown/HTML -> PDF via a headless browser** by installing Chromium once:
```bash
npx -y puppeteer install chromium   # one-time
# then: new (puppeteer).Browser; page.setContent(html); page.pdf({path:"out.pdf", format:"A4"})
```

### 2b. Raw programmatic PDF (no fonts needed, layout you control)
`pdf-lib` (above) — best for invoices, data sheets, generated reports where you control every character.

## 3. CONVERT

| From -> To | Command |
|------------|---------|
| PDF -> text | `pdftotext -layout in.pdf out.txt` |
| PDF -> image | `pdftoppm -png -r 150 in.pdf page` (needs install) |
| PDF -> docx/word | No lossless CLI here. Best path: extract text with `pdftotext`, then build a `.docx` with the **officecli-docx** skill. Layout will not be pixel-perfect. |
| docx/pptx/xlsx -> PDF | Use the matching officecli skill to build/verify, then render via a headless browser or `gs` (not installed) |

## 4. Editing a PDF in place

True in-place editing of a rendered PDF is not well supported by these tools. Recommended pattern:
1. Extract content (`pdftotext` / render to image)
2. Modify the source (HTML/Markdown/docx) that produced it
3. Regenerate the PDF
If only text replacement is needed on a simple PDF, `pdf-lib` can load + modify text nodes and save a new file.

## Decision quick-reference

- **Just need the words?** -> `pdftotext` (works now)
- **Need to make a clean report PDF?** -> HTML/MD + puppeteer(chromium) or weasyprint
- **Need a data-heavy/controlled PDF, offline?** -> `pdf-lib`
- **PDF -> Word?** -> `pdftotext` + officecli-docx (layout approximated)
- **Scanned image PDF?** -> needs OCR engine (Tesseract); not installed by default

import test from "node:test";
import assert from "node:assert/strict";
import { extractDocumentContent, extractDocumentGlimpse, getDocumentFormat, isSupportedDocumentFile } from "./documentExtraction.js";

function storedZip(entries) {
  const encoder = new TextEncoder();
  const files = Object.entries(entries).map(([name, value]) => ({ name: encoder.encode(name), data: encoder.encode(value) }));
  const locals = [];
  const centrals = [];
  let offset = 0;
  files.forEach(({ name, data }) => {
    const local = new Uint8Array(30 + name.length + data.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(8, 0, true);
    view.setUint16(26, name.length, true);
    view.setUint32(18, data.length, true);
    view.setUint32(22, data.length, true);
    local.set(name, 30);
    local.set(data, 30 + name.length);
    locals.push(local);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);
    centrals.push(central);
    offset += local.length;
  });
  const directory = concat(centrals);
  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, files.length, true);
  endView.setUint16(10, files.length, true);
  endView.setUint32(12, directory.length, true);
  endView.setUint32(16, offset, true);
  return concat([...locals, directory, end]);
}

function concat(chunks) {
  const result = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  chunks.forEach((chunk) => { result.set(chunk, offset); offset += chunk.length; });
  return result;
}

function file(name, data, type = "") {
  return new File([data], name, { type });
}

test("accepts practical academic formats and rejects legacy binary Office files", () => {
  assert.equal(isSupportedDocumentFile(file("notes.docx", "")), true);
  assert.equal(isSupportedDocumentFile(file("notes.md", "# Notes")), true);
  assert.equal(isSupportedDocumentFile(file("notes.doc", "")), false);
  assert.equal(isSupportedDocumentFile(file("handwritten-note.jpg", "image bytes", "image/jpeg")), true);
  assert.throws(() => getDocumentFormat(file("notes.doc")), /not supported yet/i);
});

test("routes standalone images into the shared OCR input shape", async () => {
  const result = await extractDocumentContent(file("page.png", "image bytes", "image/png"));
  assert.equal(result.text, "");
  assert.equal(result.extractionStatus, "insufficient-text");
  assert.equal(result.embeddedImages.length, 1);
  assert.equal(result.embeddedImages[0].mimeType, "image/png");
});

test("accepts common BMP, GIF and TIFF scan images", async () => {
  for (const [name, mimeType] of [
    ["scan.bmp", "image/bmp"],
    ["scan.gif", "image/gif"],
    ["scan.tif", "image/tiff"],
    ["scan.tiff", "image/tiff"],
  ]) {
    const image = file(name, "image bytes", mimeType);
    assert.equal(isSupportedDocumentFile(image), true, name);
    assert.equal(getDocumentFormat(image).key.startsWith("tif") || getDocumentFormat(image).key === name.split(".").pop(), true, name);
    const glimpse = await extractDocumentGlimpse(image);
    assert.equal(glimpse.kind, "scanned", name);
  }
});

test("extracts plain text and RTF without OCR", async () => {
  const text = await extractDocumentContent(file("lecture.txt", "Heading\n\nA paragraph about pharmacognosy."));
  assert.match(text.text, /Heading/);
  const rtf = await extractDocumentContent(file("lecture.rtf", "{\\rtf1\\b Pharmacognosy\\b0\\par Crude drugs and microscopy}"));
  assert.match(rtf.text, /Pharmacognosy/);
  assert.match(rtf.text, /Crude drugs/);
});

test("preserves DOCX paragraphs, PPTX slides, and XLSX sheet rows", async () => {
  const docx = await extractDocumentContent(file("notes.docx", storedZip({
    "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Introduction to Histology</w:t></w:r></w:p><w:p><w:r><w:t>Cells and tissues</w:t></w:r></w:p></w:body></w:document>",
  })));
  assert.match(docx.text, /Introduction to Histology/);
  assert.match(docx.text, /Cells and tissues/);

  const pptx = await extractDocumentContent(file("lecture.pptx", storedZip({
    "ppt/slides/slide1.xml": "<p:sld><a:t>Pharmacology overview</a:t></p:sld>",
    "ppt/slides/slide2.xml": "<p:sld><a:t>Adverse drug reactions</a:t></p:sld>",
  })));
  assert.match(pptx.text, /\[SLIDE 1\]/);
  assert.match(pptx.text, /Adverse drug reactions/);

  const xlsx = await extractDocumentContent(file("marks.xlsx", storedZip({
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData><row><c><v>Course</v></c><c><v>Score</v></c></row><row><c><v>PCG 201</v></c><c><v>85</v></c></row></sheetData></worksheet>",
  })));
  assert.match(xlsx.text, /SHEET 1/);
  assert.match(xlsx.text, /PCG 201/);
});


test("extracts a bounded first-paragraph DOCX glimpse and estimated page count", async () => {
  const result = await extractDocumentGlimpse(file("histology.docx", storedZip({
    "docProps/app.xml": "<Properties><Pages>8</Pages><Words>2800</Words></Properties>",
    "word/document.xml": "<w:document><w:body><w:p><w:r><w:t>Introduction to Histology and the structure of epithelial tissue.</w:t></w:r></w:p><w:p><w:r><w:t>This later paragraph must not appear in the glimpse.</w:t></w:r></w:p></w:body></w:document>",
  })));
  assert.match(result.text, /Introduction to Histology/);
  assert.doesNotMatch(result.text, /later paragraph/);
  assert.equal(result.pageCount, 8);
  assert.equal(result.pageCountEstimate, true);
  assert.equal(result.kind, "text");
});

test("extracts only the first PPTX slide and reads its slide count", async () => {
  const result = await extractDocumentGlimpse(file("pharmaceutics.pptx", storedZip({
    "docProps/app.xml": "<Properties><Slides>24</Slides></Properties>",
    "ppt/slides/slide1.xml": "<p:sld><a:t>Tablet formulation, granulation and powder compression.</a:t></p:sld>",
    "ppt/slides/slide2.xml": "<p:sld><a:t>This second slide must not appear.</a:t></p:sld>",
  })));
  assert.match(result.text, /Tablet formulation/);
  assert.doesNotMatch(result.text, /second slide/);
  assert.equal(result.pageCount, 24);
  assert.equal(result.pageCountEstimate, false);
});

test("returns image metadata without decoding image bytes", async () => {
  const result = await extractDocumentGlimpse(file("scan.png", "not-decoded-image-data", "image/png"));
  assert.equal(result.kind, "scanned");
  assert.equal(result.pageCount, 1);
  assert.equal(result.text, "");
});

test("extracts OpenDocument XML and fails malformed archives clearly", async () => {
  const odt = await extractDocumentContent(file("notes.odt", storedZip({
    "content.xml": "<office:document-content><text:h>Basic Anatomy</text:h><text:p>Introduction to tissues and organs.</text:p></office:document-content>",
  })));
  assert.match(odt.text, /Basic Anatomy/);
  await assert.rejects(() => extractDocumentContent(file("broken.docx", "not a zip")), /not a readable ZIP/i);
});

test("extracts embedded images from OpenDocument and spreadsheet archives", async () => {
  const odt = await extractDocumentContent(file("notes.odt", storedZip({
    "content.xml": "<office:document-content><text:p>Histology notes</text:p></office:document-content>",
    "Pictures/scan.png": "embedded image bytes",
  })));
  assert.equal(odt.embeddedImages.length, 1);
  assert.equal(odt.embeddedImages[0].mimeType, "image/png");

  const xlsx = await extractDocumentContent(file("notes.xlsx", storedZip({
    "xl/worksheets/sheet1.xml": "<worksheet><sheetData><row><c><v>Histology</v></c></row></sheetData></worksheet>",
    "xl/media/image1.png": "embedded image bytes",
  })));
  assert.equal(xlsx.embeddedImages.length, 1);
  assert.equal(xlsx.embeddedImages[0].mimeType, "image/png");
});

test("short or image-only-compatible files remain insufficient for recognition", async () => {
  const result = await extractDocumentContent(file("scan.txt", "image placeholder"));
  assert.equal(result.extractionStatus, "insufficient-text");
});

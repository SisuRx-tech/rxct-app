import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { getDocumentFormat, readDocumentBytes } from "./documentExtraction.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export const INTAKE_TAGS = Object.freeze({
  TEXT_EXTRACTABLE: "text-extractable",
  OCR_SCANNED: "ocr-scanned",
  UNKNOWN_NON_TEXT: "unknown-non-text-extractable",
  EXTRACTION_FAILED: "extraction-failed",
});

const TEXT_OPS = new Set([
  pdfjsLib.OPS?.showText,
  pdfjsLib.OPS?.showSpacedText,
  pdfjsLib.OPS?.nextLineShowText,
  pdfjsLib.OPS?.nextLineSetSpacingShowText,
].filter((value) => Number.isInteger(value)));
const ZIP_FORMATS = new Set(["docx", "pptx", "xlsx", "odt", "odp", "ods"]);

function u16(bytes, offset) { return bytes[offset] | (bytes[offset + 1] << 8); }
function u32(bytes, offset) { return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0; }
function decode(bytes) { return new TextDecoder("utf-8", { fatal: false }).decode(bytes); }
function findEndOfCentralDirectory(bytes) {
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index -= 1) {
    if (u32(bytes, index) === 0x06054b50) return index;
  }
  return -1;
}
function zipEntryNames(bytes) {
  const eocd = findEndOfCentralDirectory(bytes);
  if (eocd < 0) throw new Error("The document archive is malformed.");
  const count = u16(bytes, eocd + 10);
  let cursor = u32(bytes, eocd + 16);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (u32(bytes, cursor) !== 0x02014b50) throw new Error("The document archive is malformed.");
    const nameLength = u16(bytes, cursor + 28);
    const extraLength = u16(bytes, cursor + 30);
    const commentLength = u16(bytes, cursor + 32);
    entries.push(decode(bytes.slice(cursor + 46, cursor + 46 + nameLength)));
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries.filter((name) => name && !name.endsWith("/"));
}
function readZipEntry(bytes, wantedName) {
  const eocd = findEndOfCentralDirectory(bytes);
  const count = u16(bytes, eocd + 10);
  let cursor = u32(bytes, eocd + 16);
  for (let index = 0; index < count; index += 1) {
    if (u32(bytes, cursor) !== 0x02014b50) throw new Error("The document archive is malformed.");
    const method = u16(bytes, cursor + 10);
    const compressedSize = u32(bytes, cursor + 20);
    const nameLength = u16(bytes, cursor + 28);
    const extraLength = u16(bytes, cursor + 30);
    const commentLength = u16(bytes, cursor + 32);
    const localOffset = u32(bytes, cursor + 42);
    const name = decode(bytes.slice(cursor + 46, cursor + 46 + nameLength));
    if (name === wantedName) {
      if (method !== 0) return null;
      if (u32(bytes, localOffset) !== 0x04034b50) throw new Error("The document archive is malformed.");
      const localNameLength = u16(bytes, localOffset + 26);
      const localExtraLength = u16(bytes, localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      return bytes.slice(start, start + compressedSize);
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}
function numberFromXml(bytes, pattern) { return Number(decode(bytes || new Uint8Array()).match(pattern)?.[1]) || 0; }

function officeProfile(formatKey, bytes) {
  const names = zipEntryNames(bytes);
  let pageCount;
  let pageCountEstimate = true;
  let textPages = 0;
  if (formatKey === "pptx") {
    const slides = names.filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
    pageCount = Math.max(1, slides.length);
    pageCountEstimate = false;
    for (const slide of slides) {
      const content = readZipEntry(bytes, slide);
      if (content && /<(?:a:t|a:fld)\b/i.test(decode(content))) textPages += 1;
    }
  } else if (formatKey === "docx") {
    const app = readZipEntry(bytes, "docProps/app.xml");
    const pages = numberFromXml(app, /<Pages>(\d+)<\/Pages>/i);
    pageCount = pages || 1;
    pageCountEstimate = !pages;
    const content = readZipEntry(bytes, "word/document.xml");
    if (content && /<w:t\b/i.test(decode(content))) textPages = pageCount;
  } else if (formatKey === "xlsx") {
    const sheets = names.filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name));
    pageCount = Math.max(1, sheets.length);
    for (const sheet of sheets) {
      const content = readZipEntry(bytes, sheet);
      if (content && /<(?:v|t)\b/i.test(decode(content))) textPages += 1;
    }
  } else {
    const meta = readZipEntry(bytes, "meta.xml");
    pageCount = numberFromXml(meta, /page-count[^>]*>(\d+)/i) || 1;
    const content = readZipEntry(bytes, "content.xml");
    if (content && /<text:(?:p|h|span)\b/i.test(decode(content))) textPages = pageCount;
  }
  return { pageCount, pageCountEstimate, textPages };
}

async function profilePdf(bytes) {
  const loadingTask = pdfjsLib.getDocument({ data: bytes.slice() });
  let document;
  try {
    document = await loadingTask.promise;
    const pageCount = Number(document.numPages) || 0;
    if (!pageCount) throw new Error("The PDF contains no pages.");
    let textPages = 0;
    const samplePages = [...new Set([
      1,
      2,
      3,
      Math.ceil(pageCount / 2),
      pageCount,
    ].filter((pageNumber) => pageNumber >= 1 && pageNumber <= pageCount))];
    const inspectPage = async (pageNumber) => {
      const page = await document.getPage(pageNumber);
      try {
        const operators = await page.getOperatorList();
        return (operators.fnArray || []).some((operator) => TEXT_OPS.has(operator)) ? 1 : 0;
      } finally { page.cleanup?.(); }
    };
    textPages = (await Promise.all(samplePages.map(inspectPage)))
      .reduce((sum, value) => sum + value, 0);
    // Intake uses a small representative sample for speed. The count and
    // ratio are explicitly estimates; organization can perform the deeper
    // extraction later when it needs a definitive result.
    const sampleRatio = samplePages.length ? textPages / samplePages.length : 0;
    return {
      pageCount,
      pageCountEstimate: true,
      textPages: Math.round(sampleRatio * pageCount),
      textPageRatioEstimate: sampleRatio,
    };
  } finally {
    try { document?.cleanup?.(); } finally {
      try { await document?.destroy?.(); } finally { await loadingTask.destroy?.(); }
    }
  }
}

function classify({ pageCount, textPages, formatKey }) {
  const ratio = pageCount ? textPages / pageCount : 0;
  const tag = ratio >= 0.5
    ? INTAKE_TAGS.TEXT_EXTRACTABLE
    : formatKey === "pdf" || ["png", "jpg", "jpeg", "webp"].includes(formatKey)
      ? INTAKE_TAGS.OCR_SCANNED
      : INTAKE_TAGS.UNKNOWN_NON_TEXT;
  return { tag, ratio };
}

export async function preflightDocument(file, { bytes: suppliedBytes, contentHash: suppliedHash } = {}) {
  const format = getDocumentFormat(file);
  const bytes = suppliedBytes || await readDocumentBytes(file);
  if (!bytes.length) throw new Error(`${file.name || "The document"} is empty.`);
  let profile;
  if (format.key === "pdf") profile = await profilePdf(bytes);
  else if (ZIP_FORMATS.has(format.key)) profile = officeProfile(format.key, bytes);
  else if (["txt", "md", "rtf"].includes(format.key)) profile = { pageCount: 1, pageCountEstimate: false, textPages: 1 };
  else profile = { pageCount: 1, pageCountEstimate: false, textPages: 0 };
  const { tag, ratio } = classify({ ...profile, formatKey: format.key });
  return {
    contentHash: suppliedHash,
    mimeType: format.mimeType,
    format: format.key,
    fileSize: Number(file.size) || bytes.byteLength,
    pageCount: profile.pageCount,
    pageCountEstimate: profile.pageCountEstimate,
    textPageCount: profile.textPages,
    textPageRatio: profile.textPageRatioEstimate ?? ratio,
    intakeTag: tag,
    handwritten: "unknown",
  };
}

export async function preflightDocuments(items, { concurrency, signal, onProgress, loadItem } = {}) {
  const list = Array.isArray(items) ? items : [];
  const cores = Math.max(2, Number(globalThis.navigator?.hardwareConcurrency) || 4);
  const workerCount = Math.min(list.length || 1, Math.max(2, Math.min(4, Math.floor(cores / 2)), Number(concurrency) || 4));
  const results = new Array(list.length);
  let next = 0;
  let completed = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= list.length) return;
      const item = list[index];
      let loaded;
      try {
        if (signal?.aborted) throw new DOMException("The operation was cancelled.", "AbortError");
        loaded = await (loadItem ? loadItem(item, signal) : item);
        const bytes = await readDocumentBytes(loaded.file);
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        const contentHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
        results[index] = { item: loaded, bytes, contentHash, intake: await preflightDocument(loaded.file, { bytes, contentHash }) };
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        let bytes;
        try {
          loaded = loaded || await (loadItem ? loadItem(item, signal) : item);
          bytes = await readDocumentBytes(loaded.file);
          const digest = await crypto.subtle.digest("SHA-256", bytes);
          const contentHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
          results[index] = { item: loaded, bytes, contentHash, error };
        } catch {
          results[index] = { item, error };
        }
      } finally {
        completed += 1;
        onProgress?.({ stage: "intake", completed, total: list.length, name: item?.name || item?.file?.name });
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

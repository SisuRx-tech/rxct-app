const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 64_000;

const FORMATS = {
  pdf: { extension: ".pdf", mimeType: "application/pdf", label: "PDF" },
  docx: { extension: ".docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", label: "DOCX" },
  pptx: { extension: ".pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", label: "PPTX" },
  xlsx: { extension: ".xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", label: "XLSX" },
  odt: { extension: ".odt", mimeType: "application/vnd.oasis.opendocument.text", label: "ODT" },
  odp: { extension: ".odp", mimeType: "application/vnd.oasis.opendocument.presentation", label: "ODP" },
  ods: { extension: ".ods", mimeType: "application/vnd.oasis.opendocument.spreadsheet", label: "ODS" },
  rtf: { extension: ".rtf", mimeType: "application/rtf", label: "RTF" },
  txt: { extension: ".txt", mimeType: "text/plain", label: "TXT" },
  md: { extension: ".md", mimeType: "text/markdown", label: "MD" },
  png: { extension: ".png", mimeType: "image/png", label: "PNG" },
  jpg: { extension: ".jpg", mimeType: "image/jpeg", label: "JPG" },
  jpeg: { extension: ".jpeg", mimeType: "image/jpeg", label: "JPEG" },
  webp: { extension: ".webp", mimeType: "image/webp", label: "WebP" },
  bmp: { extension: ".bmp", mimeType: "image/bmp", label: "BMP" },
  gif: { extension: ".gif", mimeType: "image/gif", label: "GIF" },
  tif: { extension: ".tif", mimeType: "image/tiff", label: "TIFF" },
  tiff: { extension: ".tiff", mimeType: "image/tiff", label: "TIFF" },
};

const LEGACY_BINARY = new Set([".doc", ".ppt", ".xls"]);

function extensionOf(name = "") {
  const match = String(name).toLowerCase().match(/\.[a-z0-9]+$/);
  return match?.[0] || "";
}

export function getDocumentFormat(fileOrName) {
  const name = typeof fileOrName === "string" ? fileOrName : fileOrName?.name;
  const mimeType = typeof fileOrName === "string" && fileOrName.includes("/")
    ? fileOrName
    : fileOrName?.type || fileOrName?.mimeType;
  const extension = extensionOf(name);
  const format = Object.values(FORMATS).find((item) =>
    item.extension === extension || item.mimeType === mimeType);
  if (format) return { ...format, key: Object.keys(FORMATS).find((key) => FORMATS[key] === format) };
  if (LEGACY_BINARY.has(extension)) {
    throw new Error(`${extension.slice(1).toUpperCase()} files are not supported yet. Please save this document as a modern Office format.`);
  }
  throw new Error("This file type is not supported. Choose PDF, DOCX, PPTX, XLSX, ODT, ODP, ODS, RTF, TXT, Markdown, PNG, JPG, WebP, BMP, GIF or TIFF.");
}

export function isSupportedDocumentFile(file) {
  try {
    getDocumentFormat(file);
    return true;
  } catch {
    return false;
  }
}

export function getDocumentMimeType(fileOrName) {
  try { return getDocumentFormat(fileOrName).mimeType; } catch { return "application/octet-stream"; }
}

export async function readDocumentBytes(file) {
  if (!file || typeof file.arrayBuffer !== "function") throw new Error("A readable document file is required.");
  if (Number(file.size || 0) > MAX_DOCUMENT_BYTES) throw new Error(`${file.name || "This document"} is too large (maximum 50 MB).`);
  return new Uint8Array(await file.arrayBuffer());
}

function decode(bytes) {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function cleanText(text) {
  const normalized = String(text || "")
    .split(String.fromCharCode(0)).join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= MAX_EXTRACTED_CHARS) return normalized;
  // Preserve evidence from the beginning, middle and end of long native-text
  // documents instead of silently discarding every later section.
  const segment = Math.floor((MAX_EXTRACTED_CHARS - 80) / 3);
  const middleStart = Math.floor((normalized.length - segment) / 2);
  return [
    normalized.slice(0, segment),
    "[... middle sections sampled ...]",
    normalized.slice(middleStart, middleStart + segment),
    "[... later sections sampled ...]",
    normalized.slice(-segment),
  ].join("\n\n");
}

function stripXml(xml) {
  return cleanText(String(xml || "")
    .replace(/<w:tab\s*\/?>|<tab\s*\/?>/gi, "\t")
    .replace(/<\/?(?:w|a|text|table|draw|office|style|meta|dc|svg|xlink|cp|r|x|main|p|t|c|v|row|sheetData|body|document|presentation|content|font-face|number-columns-repeated)[^>]*>/gi, (tag) => {
      if (/^<\/?(?:w:p|a:p|text:p|text:h|table:table-row|row|sheetData|body|slide)/i.test(tag)) return "\n";
      if (/^<(?:w:br|a:br|text:line-break)\b/i.test(tag)) return "\n";
      if (/^<(?:table:table-cell|c)\b/i.test(tag)) return "\t";
      return "";
    })
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'"));
}

function rtfToText(value) {
  return cleanText(String(value || "")
    .replace(/\\'[0-9a-f]{2}/gi, (match) => String.fromCharCode(parseInt(match.slice(2), 16)))
    .replace(/\\par[d]?\b/g, "\n")
    .replace(/\\line\b/g, "\n")
    .replace(/\\tab\b/g, "\t")
    .replace(/\\[a-z]+-?\d*\s?/gi, "")
    .replace(/[{}]/g, ""));
}

function u16(bytes, offset) { return bytes[offset] | (bytes[offset + 1] << 8); }
function u32(bytes, offset) { return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0; }

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") throw new Error("This browser cannot unpack Office documents locally.");
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function readZipEntries(bytes, formatKey, { glimpseOnly = false } = {}) {
  const descriptors = [];
  let eocd = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index -= 1) {
    if (u32(bytes, index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) throw new Error("This document is not a readable ZIP-based Office file.");
  const count = u16(bytes, eocd + 10);
  const directoryOffset = u32(bytes, eocd + 16);
  let cursor = directoryOffset;
  for (let index = 0; index < count; index += 1) {
    if (u32(bytes, cursor) !== 0x02014b50) throw new Error("The document archive is malformed.");
    const method = u16(bytes, cursor + 10);
    const compressedSize = u32(bytes, cursor + 20);
    const nameLength = u16(bytes, cursor + 28);
    const extraLength = u16(bytes, cursor + 30);
    const commentLength = u16(bytes, cursor + 32);
    const localOffset = u32(bytes, cursor + 42);
    const name = decode(bytes.slice(cursor + 46, cursor + 46 + nameLength));
    if (name && !name.endsWith("/")) descriptors.push({ name, method, compressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  // Only inflate content needed for recognition. In particular, do not
  // decompress every embedded image or every slide in a large presentation.
  const names = descriptors.map((entry) => entry.name);
  const selected = new Set();
  const chooseFirstAndMiddle = (items) => {
    if (!items.length) return;
    selected.add(items[0]);
    selected.add(items[Math.floor(items.length / 2)]);
  };
  if (formatKey === "docx") {
    selected.add("word/document.xml");
    if (glimpseOnly) {
      selected.add("docProps/app.xml");
    } else {
      names.filter((name) => /^word\/(?:header|footer)\d+\.xml$/i.test(name)).slice(0, 2).forEach((name) => selected.add(name));
      chooseFirstAndMiddle(names.filter((name) => /^word\/media\/[^/]+\.(?:png|jpe?g|webp|bmp|gif|tif|tiff)$/i.test(name)));
    }
  } else if (formatKey === "pptx") {
    const slides = names.filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (glimpseOnly) {
      if (slides[0]) selected.add(slides[0]);
      selected.add("docProps/app.xml");
    } else {
      pickSpreadItems(slides, PPTX_ORGANIZE_MAX_SLIDES, PPTX_ORGANIZE_HEAD_SLIDES).forEach((name) => selected.add(name));
      chooseFirstAndMiddle(names.filter((name) => /^ppt\/media\/[^/]+\.(?:png|jpe?g|webp|bmp|gif|tif|tiff)$/i.test(name)));
    }
  } else if (formatKey === "xlsx") {
    selected.add("xl/sharedStrings.xml");
    const sheets = names.filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (glimpseOnly) {
      if (sheets[0]) selected.add(sheets[0]);
      selected.add("docProps/app.xml");
    } else {
      chooseFirstAndMiddle(sheets);
      chooseFirstAndMiddle(names.filter((name) => /^xl\/media\/[^/]+\.(?:png|jpe?g|webp|bmp|gif|tif|tiff)$/i.test(name)));
    }
  } else {
    selected.add("content.xml");
    if (glimpseOnly) selected.add("meta.xml");
    else chooseFirstAndMiddle(names.filter((name) => /^Pictures\/[^/]+\.(?:png|jpe?g|webp|bmp|gif|tif|tiff)$/i.test(name)));
  }

  const entries = new Map();
  for (const entry of descriptors) {
    if (!selected.has(entry.name)) continue;
    const { name, method, compressedSize, localOffset } = entry;
    if (u32(bytes, localOffset) !== 0x04034b50) throw new Error("The document archive contains an invalid entry.");
    const localNameLength = u16(bytes, localOffset + 26);
    const localExtraLength = u16(bytes, localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = bytes.slice(start, start + compressedSize);
    entries.set(name, method === 0 ? compressed : method === 8 ? await inflateRaw(compressed) : null);
  }
  return entries;
}
// Organize-time reading of a presentation: the first few slides plus an even
// spread through the rest (always including the last), instead of only the
// first and middle slide, so a long lecture deck is judged on its content.
const PPTX_ORGANIZE_MAX_SLIDES = 24;
const PPTX_ORGANIZE_HEAD_SLIDES = 4;

function pickSpreadItems(items, max, head) {
  if (items.length <= max) return items;
  const picked = new Set();
  for (let index = 0; index < head; index += 1) picked.add(index);
  const remaining = max - head;
  const span = items.length - head;
  for (let step = 1; step <= remaining; step += 1) {
    picked.add(head + Math.ceil((step * span) / remaining) - 1);
  }
  return [...picked].sort((a, b) => a - b).map((index) => items[index]);
}

function xmlText(xml, marker = "") {
  return `${marker}${stripXml(xml)}`.trim();
}

function extractDocx(entries) {
  const parts = [...entries.entries()]
    .filter(([name]) => /^word\/(document|header\d+|footer\d+)\.xml$/i.test(name))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  return parts.map(([name, value]) => xmlText(decode(value), name.includes("header") ? "[HEADER]\n" : "")).join("\n\n");
}

function extractPptx(entries) {
  const slides = [...entries.entries()]
    .filter(([name]) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  const notes = [...entries.entries()].filter((entry) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/i.test(entry[0]));
  const output = slides.map(([name, value], index) => `[SLIDE ${Number(name.match(/slide(\d+)\.xml$/i)?.[1]) || index + 1}]\n${xmlText(decode(value))}`);
  notes.forEach(([, value], index) => output.push(`[SPEAKER NOTES ${index + 1}]\n${xmlText(decode(value))}`));
  return output.join("\n\n");
}

function extractXlsx(entries) {
  const shared = entries.has("xl/sharedStrings.xml")
    ? [...decode(entries.get("xl/sharedStrings.xml")).matchAll(/<t[^>]*>([\s\S]*?)<\/t>/gi)].map((match) => stripXml(match[1]))
    : [];
  const sheets = [...entries.entries()].filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)).sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  return sheets.map(([, value], index) => {
    const rows = [...decode(value).matchAll(/<row\b[\s\S]*?<\/row>/gi)].map((row) => [...row[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)].map((cell) => {
      const type = cell[1].match(/\bt=["']([^"']+)/i)?.[1];
      const raw = cell[2].match(/<v[^>]*>([\s\S]*?)<\/v>/i)?.[1] || cell[2].match(/<t[^>]*>([\s\S]*?)<\/t>/i)?.[1] || "";
      return type === "s" ? shared[Number(raw)] || "" : stripXml(raw);
    }).filter(Boolean).join("\t")).filter(Boolean);
    return `[SHEET ${index + 1}]\n${rows.join("\n")}`;
  }).join("\n\n");
}

function extractOpenDocument(entries) {
  return entries.has("content.xml") ? xmlText(decode(entries.get("content.xml"))) : "";
}

export async function extractDocumentContent(file, existingBytes = null) {
  const format = getDocumentFormat(file);
  const bytes = existingBytes || await readDocumentBytes(file);
  let text;
  let embeddedImages = [];
  if (["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"].includes(format.key)) {
    embeddedImages = [{ name: file.name || `image.${format.key}`, data: bytes, mimeType: format.mimeType }];
    text = "";
  } else if (format.key === "txt" || format.key === "md") text = decode(bytes);
  else if (format.key === "rtf") text = rtfToText(decode(bytes));
  else if (format.key === "pdf") throw new Error("PDF extraction must use the existing PDF processor.");
  else {
    const entries = await readZipEntries(bytes, format.key);
    if (format.key === "docx") text = extractDocx(entries);
    else if (format.key === "pptx") text = extractPptx(entries);
    else if (format.key === "xlsx") text = extractXlsx(entries);
    else text = extractOpenDocument(entries);
    if (["docx", "pptx", "xlsx", "odt", "odp", "ods"].includes(format.key)) {
      const mediaPrefix = format.key === "docx" ? /^word\/media\//i
        : format.key === "pptx" ? /^ppt\/media\//i
        : format.key === "xlsx" ? /^xl\/media\//i
        : /^Pictures\//i;
      embeddedImages = [...entries.entries()]
        .filter(([name]) => mediaPrefix.test(name) && /\.(?:png|jpe?g|webp|bmp|gif|tif|tiff)$/i.test(name))
        .slice(0, 6)
        .map(([name, data]) => {
          const extension = name.split(".").pop().toLowerCase();
          const mimeType = ["jpg", "jpeg"].includes(extension) ? "image/jpeg"
            : ["tif", "tiff"].includes(extension) ? "image/tiff"
            : `image/${extension}`;
          return { name, data, mimeType };
        });
    }
  }
  const cleaned = cleanText(text);
  return {
    text: cleaned,
    pageCount: format.key === "pptx"
      ? Math.max(1, ...[...cleaned.matchAll(/\[SLIDE (\d+)\]/g)].map((match) => Number(match[1])))
      : format.key === "odp"
        ? Math.max(1, (cleaned.match(/\[(?:SLIDE|SPEAKER NOTES) /g) || []).length)
        : 1,
    sampledPages: [],
    truncated: String(text || "").length > MAX_EXTRACTED_CHARS,
    extractionStatus: cleaned.length >= 120 ? "text" : "insufficient-text",
    format: format.key,
    mimeType: format.mimeType,
    embeddedImages,
  };
}


/**
 * Small upload-time glimpse. It intentionally reads only the first paragraph
 * or slide for Office documents and never decodes embedded media.
 */
export async function extractDocumentGlimpse(file, existingBytes = null) {
  const format = getDocumentFormat(file);
  const bytes = existingBytes || await readDocumentBytes(file);
  const imageFormats = ["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"];
  if (imageFormats.includes(format.key)) {
    return { kind: "scanned", text: "", pageCount: 1, pageCountEstimate: false, format: format.key };
  }
  if (format.key === "pdf") {
    throw new Error("PDF glimpses must be extracted in the document worker.");
  }

  let text;
  let pageCount = 1;
  let pageCountEstimate = false;
  if (format.key === "txt" || format.key === "md") {
    text = decode(bytes);
  } else if (format.key === "rtf") {
    text = rtfToText(decode(bytes));
  } else {
    const entries = await readZipEntries(bytes, format.key, { glimpseOnly: true });
    const app = entries.has("docProps/app.xml") ? decode(entries.get("docProps/app.xml")) : "";
    if (format.key === "docx") {
      const documentXml = decode(entries.get("word/document.xml") || new Uint8Array());
      const firstParagraph = documentXml.match(/<w:p\b[\s\S]*?<\/w:p>/i)?.[0] || documentXml;
      text = stripXml(firstParagraph);
      const pages = Number(app.match(/<Pages>(\d+)<\/Pages>/i)?.[1]) || 0;
      const words = Number(app.match(/<Words>(\d+)<\/Words>/i)?.[1]) || 0;
      pageCount = pages || Math.max(1, Math.ceil(words / 350));
      pageCountEstimate = true;
    } else if (format.key === "pptx") {
      const firstSlide = [...entries.entries()].find(([name]) => /^ppt\/slides\/slide\d+\.xml$/i.test(name));
      text = firstSlide ? stripXml(decode(firstSlide[1])) : "";
      pageCount = Number(app.match(/<Slides>(\d+)<\/Slides>/i)?.[1]) || 1;
    } else if (format.key === "xlsx") {
      text = extractXlsx(entries);
      pageCount = Number(app.match(/<Worksheets>(\d+)<\/Worksheets>/i)?.[1]) || 1;
      pageCountEstimate = true;
    } else {
      text = extractOpenDocument(entries);
      pageCount = Number(decode(entries.get("meta.xml") || new Uint8Array()).match(/page-count[^>]*>(\d+)/i)?.[1]) || 1;
      pageCountEstimate = true;
    }
  }

  const snippet = cleanText(text).slice(0, 1_500);
  return {
    kind: snippet.length ? "text" : "scanned",
    text: snippet,
    pageCount: Math.max(1, Number(pageCount) || 1),
    pageCountEstimate,
    format: format.key,
  };
}

export const SUPPORTED_DOCUMENT_EXTENSIONS = Object.values(FORMATS).map(({ extension }) => extension);

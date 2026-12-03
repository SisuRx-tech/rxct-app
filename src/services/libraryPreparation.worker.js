import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { extractDocumentContent, getDocumentFormat } from "./documentExtraction.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
const MAX_IMAGE_PIXELS = 1_500_000;
const MAX_TEXT_CHARS = 12_000;

function encodeBase64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function imageBlobToPage(blob, pageNumber) {
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas === "undefined") {
    throw new Error("This browser cannot prepare visual pages inside a worker.");
  }
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, Math.sqrt(MAX_IMAGE_PIXELS / Math.max(1, bitmap.width * bitmap.height)));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
  const context = canvas.getContext("2d");
  if (!context) { bitmap.close?.(); throw new Error("Could not prepare a document page."); }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const output = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.78 });
  canvas.width = 0;
  canvas.height = 0;
  const bytes = new Uint8Array(await output.arrayBuffer());
  const imageData = `data:image/jpeg;base64,${encodeBase64(bytes)}`;
  bytes.fill(0);
  return { pageNumber, imageData };
}

async function renderPdfPage(document, pageNumber) {
  const page = await document.getPage(pageNumber);
  let canvas;
  try {
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(1.5, Math.sqrt(MAX_IMAGE_PIXELS / Math.max(1, base.width * base.height)));
    const viewport = page.getViewport({ scale });
    canvas = new OffscreenCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not render a scanned PDF page.");
    await page.render({ canvasContext: context, viewport }).promise;
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.78 });
    return await imageBlobToPage(blob, pageNumber);
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; }
    page.cleanup?.();
  }
}

async function preparePdf(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  const document = await loadingTask.promise;
  try {
    const count = Number(document.numPages) || 0;
    const samplePages = count <= 6
      ? Array.from({ length: count }, (_, index) => index + 1)
      : [...new Set([1, 2, Math.ceil(count * 0.25), Math.ceil(count * 0.5), Math.ceil(count * 0.75), count])];
    const textParts = [];
    const pageTextLengths = [];
    for (const pageNumber of samplePages) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const text = (content.items || []).map((item) => item.str || "").join(" ").trim();
        pageTextLengths.push({ pageNumber, length: text.length });
        if (text) textParts.push(`[Page ${pageNumber}] ${text}`);
      } finally { page.cleanup?.(); }
    }
    const textSample = textParts.join("\n").slice(0, MAX_TEXT_CHARS);
    const pages = [];
    if (textSample.trim().length < 180 && count > 0 && typeof OffscreenCanvas !== "undefined") {
      const renderPages = [...new Set([1, Math.max(1, Math.ceil(count / 2))])];
      for (const pageNumber of renderPages) pages.push(await renderPdfPage(document, pageNumber));
    }
    return {
      kind: pages.length ? "visual" : "text",
      textSample,
      pages,
      pageCount: count,
      sampledPages: samplePages,
      pageTextLengths,
      preparedAt: new Date().toISOString(),
    };
  } finally {
    await loadingTask.destroy?.();
    bytes.fill(0);
  }
}

async function prepareImage(blob) {
  const page = await imageBlobToPage(blob, 1);
  return { kind: "visual", textSample: "", pages: [page], pageCount: 1, preparedAt: new Date().toISOString() };
}

async function prepareOther(blob, name) {
  const extracted = await extractDocumentContent(blob, null);
  const textSample = String(extracted.text || "").slice(0, MAX_TEXT_CHARS);
  const embedded = extracted.embeddedImages || [];
  const pages = [];
  if (textSample.trim().length < 180 && embedded.length) {
    const selected = [...new Set([0, Math.max(0, Math.ceil(embedded.length / 2) - 1)])]
      .map((index) => embedded[index]).filter(Boolean).slice(0, 2);
    for (const image of selected) {
      pages.push(await imageBlobToPage(new Blob([image.data], { type: image.mimeType || "image/png" }), image.name || pages.length + 1));
    }
  }
  return {
    kind: pages.length ? "visual" : "text",
    textSample,
    pages,
    pageCount: Number(extracted.pageCount) || 0,
    preparedAt: new Date().toISOString(),
  };
}

self.onmessage = async (event) => {
  const { id, blob, name, mimeType } = event.data || {};
  try {
    const format = getDocumentFormat({ name, type: mimeType });
    const isImage = ["png", "jpg", "jpeg", "webp"].includes(format.key) || String(mimeType || "").startsWith("image/");
    const result = isImage
      ? await prepareImage(blob)
      : format.key === "pdf"
        ? await preparePdf(blob)
        : await prepareOther(blob, name);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: String(error?.message || "Document preparation failed.") });
  }
};

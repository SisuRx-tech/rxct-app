import { createWorker } from "tesseract.js";
import engModelUrl from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const MIN_RELIABLE_CONFIDENCE = 45;
const MIN_RELIABLE_CHARS = 12;
const MAX_IMAGE_PIXELS = 1_500_000;
const OCR_INIT_TIMEOUT_MS = 45_000;
const OCR_PAGE_TIMEOUT_MS = 15_000;
let workerPromise;

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("The OCR operation was cancelled.", "AbortError");
}

function withTimeout(promise, milliseconds, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), milliseconds);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function getWorker(onProgress, signal) {
  if (!workerPromise) {
    const initialization = (async () => {
      throwIfAborted(signal);
      const modelResponse = await fetch(engModelUrl, { cache: "force-cache" });
      if (!modelResponse.ok) throw new Error(`Local OCR language data could not be loaded (${modelResponse.status}).`);
      const model = new Uint8Array(await modelResponse.arrayBuffer());
      const worker = await createWorker(
        [{ code: "eng", data: model }],
        1,
        {
          workerPath: "/ocr/worker.min.js",
          corePath: "/ocr/core",
          cachePath: "rxct-ocr-v1",
          cacheMethod: "write",
          workerBlobURL: false,
          logger: (message) => onProgress?.({ stage: "ocr-loading", ...message }),
        },
      );
      // A fixed block layout is faster for lecture pages and screenshots than
      // Tesseract's general-purpose page segmentation pass.
      await worker.setParameters?.({ tessedit_pageseg_mode: "6" });
      return worker;
    })();
    let timedOut = false;
    const guardedInitialization = initialization.then(async (worker) => {
      if (timedOut) {
        try { await worker.terminate?.(); } catch { /* late worker is no longer needed */ }
        throw new Error("Local OCR took too long to start.");
      }
      return worker;
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error("Local OCR took too long to start."));
      }, OCR_INIT_TIMEOUT_MS);
    });
    workerPromise = Promise.race([guardedInitialization, timeout])
      .finally(() => clearTimeout(timer))
      .catch((error) => {
        workerPromise = null;
        throw error;
      });
  }
  throwIfAborted(signal);
  return workerPromise;
}

function createPageCanvas(page) {
  if (typeof document === "undefined") throw new Error("OCR requires a browser canvas.");
  const initialViewport = page.getViewport({ scale: 1.5 });
  const maxPixels = 1_500_000;
  const scale = Math.min(1.5, Math.sqrt(maxPixels / (initialViewport.width * initialViewport.height)));
  const viewport = page.getViewport({ scale: Math.max(0.8, scale) });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  return { canvas, viewport };
}

function isReliable(result) {
  const text = String(result?.text || "").trim();
  const confidence = Number(result?.confidence);
  return text.length >= MIN_RELIABLE_CHARS && Number.isFinite(confidence) && confidence >= MIN_RELIABLE_CONFIDENCE;
}

async function recognizeImage(worker, image, signal) {
  throwIfAborted(signal);
  let result;
  try {
    result = await withTimeout(
      worker.recognize(image, { rotateAuto: false }, { hocr: false, tsv: false }),
      OCR_PAGE_TIMEOUT_MS,
      "Local OCR took too long on this image.",
    );
  } catch (error) {
    if (error?.message === "Local OCR took too long on this image.") {
      try { await worker.terminate?.(); } catch { /* the timed-out worker is already unusable */ }
      workerPromise = null;
    }
    throw error;
  }
  throwIfAborted(signal);
  return {
    text: String(result?.data?.text || "").trim(),
    confidence: Number(result?.data?.confidence) || 0,
  };
}

async function prepareImageForOcr(image) {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return image;
  try {
    const bitmap = await createImageBitmap(image);
    const scale = Math.min(1, Math.sqrt(MAX_IMAGE_PIXELS / (bitmap.width * bitmap.height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d", { willReadFrequently: false }).drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return canvas;
  } catch {
    return image;
  }
}

async function imageBlobToGeminiPage(blob, pageNumber) {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") {
    throw new Error("This browser cannot prepare images for visual document analysis.");
  }
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, 1024 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { willReadFrequently: false });
    if (!context) throw new Error("Image preparation failed.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return {
      pageNumber,
      imageData: canvas.toDataURL("image/jpeg", 0.68),
    };
  } finally {
    bitmap.close?.();
  }
}

// Visual documents go directly to Gemini. This renderer only prepares page
// images; it deliberately does not run Tesseract or any other local OCR.
export async function prepareImageForGemini(image, { pageNumber = 1 } = {}) {
  const blob = image instanceof Blob
    ? image
    : new Blob([image?.data || image], { type: image?.mimeType || "image/jpeg" });
  return imageBlobToGeminiPage(blob, pageNumber);
}

async function renderPdfPagesOnMainThread(bytes, pageNumbers, { signal, onProgress } = {}) {
  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  const pdf = await loadingTask.promise;
  const pages = [];
  try {
    for (let index = 0; index < pageNumbers.length; index += 1) {
      throwIfAborted(signal);
      const pageNumber = pageNumbers[index];
      const page = await pdf.getPage(pageNumber);
      let canvas;
      try {
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(1.5, 1024 / Math.max(base.width, base.height));
        const viewport = page.getViewport({ scale });
        canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.ceil(viewport.width));
        canvas.height = Math.max(1, Math.ceil(viewport.height));
        const context = canvas.getContext("2d", { willReadFrequently: false });
        if (!context) throw new Error("PDF page rendering failed.");
        await page.render({ canvasContext: context, viewport }).promise;
        pages.push({ pageNumber, imageData: canvas.toDataURL("image/jpeg", 0.7) });
        onProgress?.({ stage: "visual-preparing", completed: index + 1, total: pageNumbers.length, pageNumber });
      } finally {
        page.cleanup?.();
        if (canvas) { canvas.width = 1; canvas.height = 1; }
      }
    }
  } finally {
    await loadingTask.destroy?.();
  }
  return pages;
}

async function renderPdfPagesInWorker(bytes, pageNumbers, { signal, onProgress } = {}) {
  if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return null;
  const worker = new Worker(new URL("./pdfPageRender.worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      worker.terminate();
      callback(value);
    };
    const abort = () => finish(reject, new DOMException("The PDF render was cancelled.", "AbortError"));
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = (event) => {
      const message = event.data || {};
      if (message.type === "progress") {
        onProgress?.({ stage: "visual-preparing", completed: message.completed, total: message.total, pageNumber: message.pageNumber });
      } else if (message.type === "done") {
        finish(resolve, message.pages.map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData })));
      } else if (message.type === "error") {
        finish(reject, new Error(message.message || "PDF page rendering failed in the background."));
      }
    };
    worker.onerror = (event) => finish(reject, new Error(event.message || "PDF page rendering worker failed."));
    const transferable = bytes.slice();
    worker.postMessage({ bytes: transferable.buffer, pageNumbers }, [transferable.buffer]);
  });
}

export async function renderPdfPagesForGemini(file, existingBytes, pageNumbers, { signal, onProgress } = {}) {
  if (!pageNumbers?.length) return [];
  throwIfAborted(signal);
  const bytes = existingBytes ? existingBytes.slice() : new Uint8Array(await file.arrayBuffer());
  try {
    const workerPages = await renderPdfPagesInWorker(bytes, pageNumbers, { signal, onProgress });
    if (workerPages) return workerPages;
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    // Some Android/WebView PDF.js combinations cannot initialize a module
    // worker. Preserve the existing reliable main-thread fallback.
  }
  throwIfAborted(signal);
  return renderPdfPagesOnMainThread(bytes, pageNumbers, { signal, onProgress });
}

export async function ocrPdfPages(file, existingBytes, pageNumbers, { signal, onProgress, shouldStop, includeImages = false } = {}) {
  if (!pageNumbers?.length) return { pages: [], text: "", uncertainText: "", status: "not-needed", complete: false };
  // Keep the caller's validation/extraction buffer reusable for later stages.
  const bytes = existingBytes
    ? existingBytes.slice()
    : new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  const pages = [];
  const uncertain = [];
  try {
    const document = await withTimeout(
      loadingTask.promise,
      20_000,
      "The PDF took too long to open for local OCR.",
    );
    const worker = await getWorker(onProgress, signal);
    for (let index = 0; index < pageNumbers.length; index += 1) {
      const pageNumber = pageNumbers[index];
      throwIfAborted(signal);
      if (await shouldStop?.({ pageNumber, index, total: pageNumbers.length, beforePage: true })) break;
      const page = await document.getPage(pageNumber);
      let canvas;
      try {
        ({ canvas } = createPageCanvas(page));
        const context = canvas.getContext("2d", { willReadFrequently: false });
        await page.render({ canvasContext: context, viewport: page.getViewport({ scale: canvas.width / page.getViewport({ scale: 1 }).width }) }).promise;
        const result = await recognizeImage(worker, canvas, signal);
        const entry = {
          pageNumber,
          text: result.text,
          confidence: result.confidence,
          ...(includeImages ? { imageData: canvas.toDataURL("image/jpeg", 0.72) } : {}),
        };
        pages.push(entry);
        if (isReliable(result)) uncertain.push(null);
        else uncertain.push(entry);
        onProgress?.({ stage: "ocr", completed: index + 1, total: pageNumbers.length, pageNumber, confidence: result.confidence });
        if (isReliable(result) && await shouldStop?.({ pageNumber, text: result.text, confidence: result.confidence })) break;
      } finally {
        page.cleanup?.();
        if (canvas) { canvas.width = 1; canvas.height = 1; }
      }
    }
  } finally {
    await loadingTask.destroy?.();
  }
  const reliablePages = pages.filter((page) => isReliable(page));
  return {
    pages,
    text: reliablePages.map((page) => `[OCR_PAGE ${page.pageNumber}]\n${page.text}`).join("\n\n"),
    uncertainText: uncertain.filter(Boolean).map((page) => `[OCR_UNCERTAIN_PAGE ${page.pageNumber}]\n${page.text}`).join("\n\n"),
    status: reliablePages.length ? "completed" : "low-confidence",
    complete: pages.length === pageNumbers.length,
  };
}

export async function ocrEmbeddedImages(images, { signal, onProgress, shouldStop } = {}) {
  if (!images?.length) return { text: "", uncertainText: "", pages: [], status: "not-needed", complete: false };
  const candidates = images
    .filter((image) => Number(image?.data?.byteLength || image?.data?.size || 0) >= 8_000)
    .slice(0, 6);
  if (!candidates.length) return { text: "", uncertainText: "", pages: [], status: "not-needed", complete: false };
  const worker = await getWorker(onProgress, signal);
  const pages = [];
  for (let index = 0; index < candidates.length; index += 1) {
    throwIfAborted(signal);
    if (await shouldStop?.({ pageNumber: index + 1, index, total: candidates.length, beforePage: true })) break;
    const image = candidates[index];
    const source = new Blob([image.data], { type: image.mimeType || "image/png" });
    const prepared = await prepareImageForOcr(source);
    const result = await recognizeImage(worker, prepared, signal);
    pages.push({
      pageNumber: image.name,
      ...result,
      ...(typeof prepared?.toDataURL === "function" ? { imageData: prepared.toDataURL("image/jpeg", 0.72) } : {}),
    });
    onProgress?.({ stage: "ocr", completed: index + 1, total: candidates.length, pageNumber: image.name, confidence: result.confidence });
  }
  const reliable = pages.filter((page) => isReliable(page));
  const uncertain = pages.filter((page) => !isReliable(page));
  return {
    pages,
    text: reliable.map((page) => `[OCR_IMAGE ${page.pageNumber}]\n${page.text}`).join("\n\n"),
    uncertainText: uncertain.map((page) => `[OCR_UNCERTAIN_IMAGE ${page.pageNumber}]\n${page.text}`).join("\n\n"),
    status: reliable.length ? "completed" : "low-confidence",
    complete: pages.length === candidates.length,
  };
}

export async function ocrImage(image, options = {}) {
  return ocrEmbeddedImages([{
    name: image.name || "image",
    data: new Uint8Array(await image.arrayBuffer()),
    mimeType: image.type || "image/png",
  }], options);
}

export {
  HANDWRITING_SUPPORT,
  getOcrConfidence,
  getOcrEvidencePolicy,
  mergeReliableOcrText,
  selectOcrPages,
} from "./ocrPolicy";

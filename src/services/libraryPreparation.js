import {
  extractPdfText,
  getResources,
  saveResource,
} from "./resourceLibrary";
import {
  extractDocumentContent,
  getDocumentFormat,
} from "./documentExtraction";
import {
  prepareImageForGemini,
  renderPdfPagesForGemini,
  selectOcrPages,
} from "./localOcr";
import {
  createBackgroundJob,
  updateBackgroundJob,
  completeBackgroundJob,
} from "./backgroundJobs";
import { ORGANIZE_MAX_AUTOPREP_BYTES, ORGANIZE_DOCUMENT_WATCHDOG_MS } from "./organizeRunPolicy.js";
import { logImportEvent, logImportFailure } from "./importDiagnostics";

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("Preparation was paused.", "AbortError");
}

function waitForVisibleIdle(signal) {
  throwIfAborted(signal);
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    return new Promise((resolve, reject) => {
      const onVisible = () => {
        if (document.visibilityState !== "visible") return;
        cleanup();
        resolve();
      };
      const onAbort = () => { cleanup(); reject(new DOMException("Preparation was paused.", "AbortError")); };
      const cleanup = () => {
        document.removeEventListener("visibilitychange", onVisible);
        signal?.removeEventListener("abort", onAbort);
      };
      document.addEventListener("visibilitychange", onVisible);
      signal?.addEventListener("abort", onAbort, { once: true });
    }).then(() => waitForVisibleIdle(signal));
  }
  const requestIdle = globalThis.requestIdleCallback;
  if (typeof requestIdle === "function") {
    return new Promise((resolve, reject) => {
      const handle = requestIdle(() => { cleanup(); resolve(); }, { timeout: 1500 });
      const onAbort = () => { globalThis.cancelIdleCallback?.(handle); cleanup(); reject(new DOMException("Preparation was paused.", "AbortError")); };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  return new Promise((resolve, reject) => {
    const handle = setTimeout(() => { cleanup(); resolve(); }, 100);
    const onAbort = () => { clearTimeout(handle); cleanup(); reject(new DOMException("Preparation was paused.", "AbortError")); };
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function getPreparationConcurrency() {
  const cores = Math.max(2, Number(globalThis.navigator?.hardwareConcurrency) || 4);
  const memory = Number(globalThis.navigator?.deviceMemory) || 4;
  if (memory <= 2) return 2;
  return Math.min(4, Math.max(2, Math.floor(cores / 2)));
}

async function prepareInWorker(resource, signal) {
  if (typeof Worker === "undefined") {
    return prepareOneFallback(resource, signal);
  }
  throwIfAborted(signal);
  const worker = new Worker(new URL("./libraryPreparation.worker.js", import.meta.url), { type: "module" });
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", onAbort);
      worker.terminate();
      callback(value);
    };
    const watchdog = setTimeout(() => finish(reject, new Error("Document preparation exceeded its safety window.")), ORGANIZE_DOCUMENT_WATCHDOG_MS);
    const onAbort = () => finish(reject, new DOMException("Preparation was paused.", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });
    worker.onmessage = (event) => {
      if (event.data?.id !== id) return;
      if (event.data.error) finish(reject, new Error(event.data.error));
      else finish(resolve, event.data.result);
    };
    worker.onerror = (event) => finish(reject, new Error(event.message || "The preparation worker stopped unexpectedly."));
    try {
      worker.postMessage({ id, blob: resource.blob, name: resource.name, mimeType: resource.mimeType });
    } catch (error) {
      finish(reject, error);
    }
  });
}

// Compatibility fallback for browsers without module Worker support.
async function prepareOneFallback(resource, signal) {
  const format = getDocumentFormat(resource.name);
  const mime = String(resource.mimeType || format.mimeType || "").toLowerCase();
  const isImage = mime.startsWith("image/") || ["png", "jpg", "jpeg", "webp"].includes(format.key);
  if (isImage) {
    const page = await prepareImageForGemini(resource.blob, { pageNumber: 1 });
    return { kind: "visual", textSample: "", pages: [page], pageCount: 1, preparedAt: new Date().toISOString() };
  }
  if (format.key === "pdf") {
    const extracted = await extractPdfText(resource.blob, null, { maxPages: 6, maxChars: 12_000 });
    const selection = selectOcrPages({ text: extracted.text, sampledPages: extracted.sampledPages, pageTextLengths: extracted.pageTextLengths, pageCount: extracted.pageCount });
    const hasUsableText = String(extracted.text || "").trim().length >= 180;
    const pages = !hasUsableText && selection.needsFallback
      ? await renderPdfPagesForGemini(resource.blob, null, (selection.pages?.length ? selection.pages : [1, Math.max(1, Math.ceil(extracted.pageCount / 2))]).slice(0, 2), { signal })
      : [];
    return { kind: pages.length ? "visual" : "text", textSample: String(extracted.text || "").slice(0, 12_000), pages: pages.slice(0, 2), pageCount: extracted.pageCount, sampledPages: extracted.sampledPages, preparedAt: new Date().toISOString() };
  }
  const extracted = await extractDocumentContent(resource.blob, null);
  return { kind: "text", textSample: String(extracted.text || "").slice(0, 12_000), pages: [], pageCount: Number(extracted.pageCount) || 0, preparedAt: new Date().toISOString() };
}

async function prepareLibraryDocumentsInternal({ accountId, resourceIds = [], jobId = null, signal, onProgress } = {}) {
  const all = await getResources(accountId);
  const selectedIds = new Set(resourceIds.length ? resourceIds : all.map((item) => item.id));
  const pending = all.filter((item) =>
    selectedIds.has(item.id) &&
    !item.subjectId &&
    item.assignmentStatus !== "skipped" &&
    !item.preparedIntelligence &&
    item.preparationStatus !== "too-large",
  );
  if (!pending.length) {
    if (jobId) await completeBackgroundJob(accountId, jobId, { processedItems: 0 });
    return { prepared: 0, waiting: 0, jobId };
  }

  const job = jobId
    ? { id: jobId }
    : await createBackgroundJob({
      accountId,
      type: "document-preparation",
      totalItems: pending.length,
      totalBytes: pending.reduce((sum, item) => sum + (Number(item.size) || 0), 0),
      checkpoint: { resourceIds: pending.map((item) => item.id), completedIds: [] },
    });
  const completedIds = new Set([]);
  let nextIndex = 0;
  let prepared = 0;
  let waiting = pending.length;
  let checkpointQueue = Promise.resolve();

  const persistResult = (resource, preparationStatus, preparedIntelligence = null, errorMessage = null) => {
    completedIds.add(resource.id);
    checkpointQueue = checkpointQueue.then(async () => {
      await updateBackgroundJob(accountId, job.id, {
        status: "running",
        stage: "preparing",
        processedItems: completedIds.size,
        checkpoint: { resourceIds: pending.map((item) => item.id), completedIds: [...completedIds] },
      });
    });
    return checkpointQueue;
  };

  const runWorker = async () => {
    while (nextIndex < pending.length) {
      throwIfAborted(signal);
      await waitForVisibleIdle(signal);
      const resource = pending[nextIndex++];
      if (Number(resource.size) > ORGANIZE_MAX_AUTOPREP_BYTES) {
        await saveResource({ ...resource, preparationStatus: "too-large", preparationError: "too large to read automatically.", updatedAt: new Date().toISOString() });
        waiting -= 1;
        await persistResult(resource, "too-large");
        onProgress?.({ completed: prepared, total: pending.length, waiting, resource });
        continue;
      }
      try {
        const preparedIntelligence = await prepareInWorker(resource, signal);
        throwIfAborted(signal);
        await saveResource({ ...resource, preparedIntelligence, preparationStatus: "prepared", preparationError: null, updatedAt: new Date().toISOString() });
        prepared += 1;
        waiting -= 1;
        await persistResult(resource, "prepared", preparedIntelligence);
        onProgress?.({ completed: prepared, total: pending.length, waiting, resource });
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        logImportFailure("document.preparation.failed", error, { documentId: resource.id });
        await saveResource({ ...resource, preparationStatus: "waiting", preparationError: String(error?.message || "Local preparation will resume."), updatedAt: new Date().toISOString() }).catch(() => {});
        waiting -= 1;
        await persistResult(resource, "waiting");
        onProgress?.({ completed: prepared, total: pending.length, waiting, resource });
      }
    }
  };

  try {
    const concurrency = Math.min(getPreparationConcurrency(), pending.length);
    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
    await completeBackgroundJob(accountId, job.id, {
      processedItems: completedIds.size,
      checkpoint: { resourceIds: pending.map((item) => item.id), completedIds: [...completedIds] },
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      await updateBackgroundJob(accountId, job.id, {
        status: "paused",
        stage: "paused",
        checkpoint: { resourceIds: pending.map((item) => item.id), completedIds: [...completedIds] },
      }).catch(() => {});
    }
    throw error;
  }
  logImportEvent("library.preparation.complete", { prepared, waiting, concurrency: getPreparationConcurrency(), jobId: job.id });
  return { prepared, waiting, jobId: job.id };
}

let preparationQueue = Promise.resolve();
export function prepareLibraryDocuments(options = {}) {
  const run = () => prepareLibraryDocumentsInternal(options);
  const task = preparationQueue.then(run, run);
  preparationQueue = task.catch(() => {});
  return task;
}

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
import { logImportEvent, logImportFailure } from "./importDiagnostics";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("Preparation was paused.", "AbortError");
}

async function prepareOne(resource, signal) {
  const format = getDocumentFormat(resource.name);
  const mime = String(resource.mimeType || format.mimeType || "").toLowerCase();
  const isImage = mime.startsWith("image/") || ["png", "jpg", "jpeg", "webp"].includes(format.key);

  if (isImage) {
    const page = await prepareImageForGemini(resource.blob, { pageNumber: 1 });
    return {
      kind: "visual",
      textSample: "",
      pages: [page],
      pageCount: 1,
      preparedAt: new Date().toISOString(),
    };
  }

  if (format.key === "pdf") {
    const extracted = await extractPdfText(resource.blob, null, { maxPages: 6, maxChars: 12_000 });
    const selection = selectOcrPages({
      text: extracted.text,
      sampledPages: extracted.sampledPages,
      pageTextLengths: extracted.pageTextLengths,
      pageCount: extracted.pageCount,
    });
    // A useful selectable-text sample stays on the local classifier path.
    // Only genuinely sparse/image-only PDFs prepare pages for Gemini.
    const hasUsableText = String(extracted.text || "").trim().length >= 180;
    const pages = !hasUsableText && selection.needsFallback
      ? await renderPdfPagesForGemini(
        resource.blob,
        null,
        (selection.pages?.length ? selection.pages : [1, Math.max(1, Math.ceil(extracted.pageCount / 2))]).slice(0, 2),
        { signal },
      )
      : [];
    return {
      kind: pages.length ? "visual" : "text",
      textSample: String(extracted.text || "").slice(0, 12_000),
      pages: pages.slice(0, 2),
      pageCount: extracted.pageCount,
      sampledPages: extracted.sampledPages,
      preparedAt: new Date().toISOString(),
    };
  }

  const extracted = await extractDocumentContent(resource.blob, null);
  const textSample = String(extracted.text || "").slice(0, 12_000);
  const embedded = extracted.embeddedImages || [];
  const needsVisual = textSample.trim().length < 180 && embedded.length > 0;
  const selected = needsVisual
    ? [...new Set([0, Math.max(0, Math.ceil(embedded.length / 2) - 1)])].map((index) => embedded[index]).filter(Boolean)
    : [];
  const pages = [];
  for (const image of selected.slice(0, 2)) {
    throwIfAborted(signal);
    pages.push(await prepareImageForGemini(
      new Blob([image.data], { type: image.mimeType || "image/png" }),
      { pageNumber: image.name || pages.length + 1 },
    ));
  }
  return {
    kind: pages.length ? "visual" : "text",
    textSample,
    pages,
    pageCount: Number(extracted.pageCount) || 0,
    preparedAt: new Date().toISOString(),
  };
}

/**
 * Prepare already-saved library documents for the explicit Organize action.
 * This function performs local extraction/rendering only; it never calls Gemini.
 * Job checkpoints are stored in IndexedDB and can be resumed after reopening.
 */
async function prepareLibraryDocumentsInternal({
  accountId,
  resourceIds = [],
  jobId = null,
  signal,
  onProgress,
} = {}) {
  const all = await getResources(accountId);
  const selectedIds = new Set(resourceIds.length ? resourceIds : all.map((item) => item.id));
  const pending = all.filter((item) =>
    selectedIds.has(item.id) &&
    !item.subjectId &&
    item.assignmentStatus !== "skipped" &&
    !item.preparedIntelligence,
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
      checkpoint: { resourceIds: pending.map((item) => item.id) },
    });
  let completed = 0;
  let waiting = pending.length;
  for (const resource of pending) {
    throwIfAborted(signal);
    try {
      const preparedIntelligence = await prepareOne(resource, signal);
      await saveResource({
        ...resource,
        preparedIntelligence,
        preparationStatus: "prepared",
        preparationError: null,
        updatedAt: new Date().toISOString(),
      });
      completed += 1;
      waiting -= 1;
      await updateBackgroundJob(accountId, job.id, {
        stage: "preparing",
        processedItems: completed,
        checkpoint: { resourceIds: pending.map((item) => item.id), completedIds: pending.slice(0, completed).map((item) => item.id) },
      });
      onProgress?.({ completed, total: pending.length, waiting, resource });
    } catch (error) {
      if (error?.name === "AbortError") {
        await updateBackgroundJob(accountId, job.id, { status: "paused", stage: "paused" }).catch(() => {});
        throw error;
      }
      logImportFailure("document.preparation.failed", error, { documentId: resource.id });
      await saveResource({
        ...resource,
        preparationStatus: "waiting",
        preparationError: String(error?.message || "Local preparation will resume."),
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
      waiting -= 1;
    }
    // Keep the device responsive between files; preparation is deliberately serial.
    await pause(120);
  }
  await completeBackgroundJob(accountId, job.id, {
    processedItems: completed,
    checkpoint: { resourceIds: pending.map((item) => item.id) },
  });
  logImportEvent("library.preparation.complete", { prepared: completed, waiting, jobId: job.id });
  return { prepared: completed, waiting, jobId: job.id };
}


// Serialize preparation requests across batches and account refreshes. This
// prevents overlapping PDF.js/canvas work from competing on low-memory phones.
let preparationQueue = Promise.resolve();

export function prepareLibraryDocuments(options = {}) {
  const run = () => prepareLibraryDocumentsInternal(options);
  const task = preparationQueue.then(run, run);
  preparationQueue = task.catch(() => {});
  return task;
}

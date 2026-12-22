import { findDuplicateResources, saveResource, saveResources } from "./resourceLibrary";
import { validateImportBatchSize } from "./importLimits";
import { logImportEvent, logImportFailure } from "./importDiagnostics";
import { INTAKE_TAGS, preflightDocument, preflightDocuments } from "./documentIntake.js";
import { DOCUMENT_PIPELINE_STAGES, setPipelineStage } from "./documentPipeline.js";
import { readDocumentBytes } from "./documentExtraction.js";

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("The operation was cancelled.", "AbortError");
}

async function fingerprintItems(items, { signal, loadItem, onProgress } = {}) {
  const list = Array.isArray(items) ? items : [];
  const cores = Math.max(2, Number(globalThis.navigator?.hardwareConcurrency) || 4);
  const workerCount = Math.min(list.length || 1, Math.max(2, Math.min(4, Math.floor(cores / 2))));
  const results = new Array(list.length);
  let next = 0;
  let completed = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= list.length) return;
      const item = list[index];
      try {
        if (signal?.aborted) throw new DOMException("The operation was cancelled.", "AbortError");
        const loaded = await (loadItem ? loadItem(item, signal) : item);
        const byteView = await readDocumentBytes(loaded.file || loaded);
        const digest = await crypto.subtle.digest("SHA-256", byteView);
        const contentHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
        // Do not retain the full byte buffer after hashing. The fast upload
        // path saves the original File and lets background intake reread it
        // only when page profiling begins.
        results[index] = { item: loaded, contentHash };
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        results[index] = { item, error };
      } finally {
        completed += 1;
        onProgress?.({ stage: "fingerprinting", completed, total: list.length, name: item?.name || item?.file?.name });
      }
    }
  }
  await Promise.all(Array.from({ length: workerCount }, worker));
  return results;
}

async function finishDeferredIntake({ entries, onProgress }) {
  let completed = 0;
  let next = 0;
  // Keep the UI responsive without making a large batch wait for one file at
  // a time. Two workers overlap file reads and PDF.js work while keeping CPU
  // and disk use bounded.
  const worker = async () => {
    while (true) {
      const entry = entries[next++];
      if (!entry) return;
      await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
      try {
        const intake = await preflightDocument(entry.item.file, {
          contentHash: entry.contentHash,
        });
        const resource = setPipelineStage({
          ...entry.resource,
          ...intake,
          intakeStatus: "complete",
          intakeError: null,
          updatedAt: new Date().toISOString(),
        }, DOCUMENT_PIPELINE_STAGES.SAVED);
        await saveResource(resource);
        completed += 1;
        onProgress?.({ stage: "intake-complete", completed, total: entries.length, resources: [resource] });
      } catch (error) {
        completed += 1;
        const failed = setPipelineStage({
          ...entry.resource,
          intakeStatus: "failed",
          intakeTag: INTAKE_TAGS.EXTRACTION_FAILED,
          intakeError: String(error?.message || "Document intake failed."),
          updatedAt: new Date().toISOString(),
        }, DOCUMENT_PIPELINE_STAGES.SAVED);
        await saveResource(failed).catch(() => {});
        onProgress?.({ stage: "intake-complete", completed, total: entries.length, resources: [failed] });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, entries.length) }, () => worker()));
}

export async function importDocuments({ accountId, items, buildResource, onProgress, onCheckpoint, onDuplicate, validateEntry, signal, loadItem, deferIntake = false }) {
  const startedAt = Date.now();
  validateImportBatchSize(items);
  throwIfAborted(signal);
  if (deferIntake) {
    const fingerprinted = await fingerprintItems(items, { signal, loadItem, onProgress });
    const failures = fingerprinted.filter((entry) => entry?.error).map(({ item, error }) => ({ item, error, contentHash: "" }));
    const valid = fingerprinted.filter((entry) => entry && !entry.error);
    const duplicateByHash = await findDuplicateResources(accountId, valid.map((entry) => entry.contentHash));
    const savedByHash = new Map();
    const resources = [];
    const duplicateNames = [];
    const deferred = [];
    let duplicates = 0;
    for (const entry of valid) {
      throwIfAborted(signal);
      const duplicate = duplicateByHash.get(entry.contentHash) || savedByHash.get(entry.contentHash);
      if (duplicate) {
        duplicates += 1;
        duplicateNames.push(String(entry.item?.name || entry.item?.file?.name || "document"));
        await onDuplicate?.({ item: entry.item, contentHash: entry.contentHash }, duplicate);
        continue;
      }
      const file = entry.item.file;
      const resource = setPipelineStage({
        ...buildResource(entry.item, entry.contentHash, "unassigned"),
        contentHash: entry.contentHash,
        fingerprint: `${accountId}-${entry.contentHash}`,
        mimeType: file.type || "application/octet-stream",
        size: Number(file.size) || 0,
        intakeStatus: "pending",
        intakeTag: INTAKE_TAGS.UNKNOWN_NON_TEXT,
        intakePageCount: 0,
        intakeTextPageCount: 0,
        intakeTextPageRatio: 0,
        intakeFormat: null,
        handwritten: "unknown",
        intakeError: null,
        assignmentStatus: "unassigned",
        recognitionStatus: "unorganized",
        publicationStatus: "published",
        subjectId: null,
        subject: null,
        courseId: null,
        course: null,
        text: "",
        glimpse: null,
        glimpseStatus: "not-run",
        processingError: null,
        updatedAt: new Date().toISOString(),
      }, DOCUMENT_PIPELINE_STAGES.SAVED);
      resources.push(resource);
      deferred.push({ item: entry.item, contentHash: entry.contentHash, resource });
      savedByHash.set(entry.contentHash, resource);
    }
    if (resources.length) await saveResources(resources, { fast: true });
    onProgress?.({ stage: "saved", completed: items.length, total: items.length, resources });
    // Do not hold the upload UI open for page inspection. The saved records are
    // updated one by one as the background intake profiler finishes.
    void finishDeferredIntake({ entries: deferred, onProgress });
    logImportEvent("batch.fast-intake.saved", { stored: resources.length, duplicates, failed: failures.length, durationMs: Date.now() - startedAt });
    return { stored: resources.length, imported: resources.length, duplicates, failed: failures.length, failures, duplicateNames, nearDuplicates: [], resources };
  }
  const prepared = await preflightDocuments(items, { signal, loadItem, onProgress });
  const failures = prepared.filter((entry) => entry?.error).map(({ item, error, contentHash }) => ({ item, error, contentHash }));
  const valid = prepared.filter((entry) => entry && !entry.error);

  for (const entry of valid) {
    try {
      await validateEntry?.({ item: entry.item, bytes: entry.bytes, contentHash: entry.contentHash, intake: entry.intake });
    } catch (error) {
      entry.error = error;
      failures.push({ item: entry.item, error, contentHash: entry.contentHash });
    }
  }

  const duplicateByHash = await findDuplicateResources(accountId, valid.filter((entry) => !entry.error).map((entry) => entry.contentHash));
  const savedByHash = new Map();
  const resources = [];
  const duplicateNames = [];
  const newResources = [];
  let duplicates = 0;

  for (const entry of valid) {
    throwIfAborted(signal);
    if (entry.error) continue;
    const duplicate = duplicateByHash.get(entry.contentHash) || savedByHash.get(entry.contentHash);
    if (duplicate) {
      duplicates += 1;
      duplicateNames.push(String(entry.item?.name || entry.item?.file?.name || "document"));
      try { await onDuplicate?.({ item: entry.item, contentHash: entry.contentHash }, duplicate); } catch (error) {
        logImportFailure("duplicate.notice.failed", error, { documentId: duplicate.id });
      }
      continue;
    }
    const intake = entry.intake;
    const resource = setPipelineStage({
      ...buildResource(entry.item, entry.contentHash, "unassigned"),
      contentHash: entry.contentHash,
      fingerprint: `${accountId}-${entry.contentHash}`,
      mimeType: intake.mimeType,
      size: intake.fileSize,
      pageCount: intake.pageCount,
      pageCountEstimate: intake.pageCountEstimate,
      intakeStatus: "complete",
      intakeTag: intake.intakeTag,
      intakePageCount: intake.pageCount,
      intakeTextPageCount: intake.textPageCount,
      intakeTextPageRatio: intake.textPageRatio,
      intakeFormat: intake.format,
      handwritten: intake.handwritten,
      intakeError: null,
      assignmentStatus: "unassigned",
      recognitionStatus: "unorganized",
      publicationStatus: "published",
      subjectId: null,
      subject: null,
      courseId: null,
      course: null,
      text: "",
      glimpse: null,
      glimpseStatus: "not-run",
      processingError: null,
      updatedAt: new Date().toISOString(),
    }, DOCUMENT_PIPELINE_STAGES.SAVED);
    newResources.push(resource);
    savedByHash.set(entry.contentHash, resource);
  }

  for (const { item, error, contentHash } of failures) {
    const name = item?.name || item?.file?.name || "document";
    logImportFailure("document.intake.failed", error, { name });
    try {
      const resource = setPipelineStage({
        ...buildResource(item, contentHash || `failed-${Date.now()}-${Math.random().toString(16).slice(2)}`, "unassigned"),
        intakeStatus: "failed",
        intakeTag: "extraction-failed",
        intakePageCount: 0,
        intakeTextPageCount: 0,
        intakeTextPageRatio: 0,
        handwritten: "unknown",
        intakeError: String(error?.message || "Document intake failed."),
        pageCount: 0,
        text: "",
        publicationStatus: "published",
        recognitionStatus: "unorganized",
        assignmentStatus: "unassigned",
        updatedAt: new Date().toISOString(),
      }, DOCUMENT_PIPELINE_STAGES.SAVED);
      if (item?.file) newResources.push(resource);
    } catch (resourceError) {
      logImportFailure("document.intake.failure-record.failed", resourceError, { name });
    }
  }

  if (newResources.length) {
    await saveResources(newResources);
    resources.push(...newResources);
  }
  await onCheckpoint?.({ stage: "intake-complete", processed: items.length, total: items.length, resourceIds: resources.map((resource) => resource.id) });
  onProgress?.({ stage: "saved", completed: items.length, total: items.length, resources });
  logImportEvent("batch.intake.complete", { stored: resources.length, duplicates, failed: failures.length, durationMs: Date.now() - startedAt });
  return { stored: resources.length, imported: resources.length, duplicates, failed: failures.length, failures, duplicateNames, nearDuplicates: [], resources };
}

export const importPdfDocuments = importDocuments;

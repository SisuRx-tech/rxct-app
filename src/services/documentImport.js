import {
  findDuplicateResources,
  hashDocumentContent,
  saveResources,
  validateDocumentFile,
} from "./resourceLibrary";
import { validateImportBatchSize } from "./importLimits";
import { logImportEvent, logImportFailure } from "./importDiagnostics";

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("The operation was cancelled.", "AbortError");
}

/**
 * V1 upload path: validate, hash, deduplicate, and persist originals as
 * Unorganized. Classification and provider calls are intentionally excluded.
 * Preparation and organization are explicit follow-up workflows.
 */
export async function importDocuments({
  accountId,
  items,
  buildResource,
  onProgress,
  onCheckpoint,
  onDuplicate,
  validateEntry,
  signal,
  loadItem = async (item) => item,
}) {
  const startedAt = Date.now();
  logImportEvent("batch.validate.start", { itemCount: items?.length || 0 });
  validateImportBatchSize(items);

  const prepared = Array(items.length);
  let nextIndex = 0;
  let completed = 0;
  const workerCount = Math.min(2, Math.max(1, Number(globalThis.navigator?.hardwareConcurrency) >= 6 ? 2 : 1), items.length || 1);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      try {
        throwIfAborted(signal);
        const loaded = await loadItem(item, signal);
        const bytes = await validateDocumentFile(loaded.file);
        const contentHash = await hashDocumentContent(loaded.file, bytes);
        await validateEntry?.({ item: loaded, bytes, contentHash });
        prepared[index] = { item: loaded, contentHash };
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        prepared[index] = { item, error };
        logImportFailure("file.validation.failed", error, { index, sizeBytes: Number(item?.file?.size) || 0 });
      }
      completed += 1;
      onProgress?.({ stage: "validating", completed, total: items.length, name: item?.name });
      await onCheckpoint?.({ stage: "validated", processed: completed, total: items.length, resourceIds: [] });
    }
  }));

  const failures = prepared.filter((entry) => entry?.error).map(({ item, error }) => ({ item, error }));
  const valid = prepared.filter((entry) => entry && !entry.error);
  const duplicateByHash = await findDuplicateResources(accountId, valid.map((entry) => entry.contentHash));
  const unique = [];
  const seen = new Set();
  let duplicates = 0;
  for (const entry of valid) {
    const existingDuplicate = duplicateByHash.get(entry.contentHash);
    if (existingDuplicate || seen.has(entry.contentHash)) {
      duplicates += 1;
      if (existingDuplicate && onDuplicate) {
        try {
          await onDuplicate({ item: entry.item, contentHash: entry.contentHash }, existingDuplicate);
        } catch (error) {
          logImportFailure("duplicate.rename.failed", error, { name: entry.item?.name });
        }
      }
      continue;
    }
    seen.add(entry.contentHash);
    unique.push(entry);
  }

  const resources = unique.map(({ item, contentHash }) => ({
    ...buildResource(item, contentHash, "unassigned"),
    assignmentStatus: "unassigned",
    recognitionStatus: "unorganized",
    publicationStatus: "published",
    subjectId: null,
    subject: null,
    courseId: null,
    course: null,
    documentType: null,
    text: "",
    preparedIntelligence: null,
    processingError: null,
    updatedAt: new Date().toISOString(),
  }));

  if (resources.length) await saveResources(resources);
  await onCheckpoint?.({
    stage: "saved-unorganized",
    processed: resources.length,
    total: items.length,
    resourceIds: resources.map((resource) => resource.id),
  });
  onProgress?.({ stage: "saved", completed: resources.length, total: items.length });

  logImportEvent("batch.upload-only.complete", {
    stored: resources.length,
    duplicates,
    failed: failures.length,
    durationMs: Date.now() - startedAt,
  });
  return {
    stored: resources.length,
    imported: resources.length,
    duplicates,
    failed: failures.length,
    failures,
    nearDuplicates: [],
    resources,
  };
}

export const importPdfDocuments = importDocuments;

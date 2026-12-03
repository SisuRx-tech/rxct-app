import {
  findDuplicateResourceByNormalizedHash,
  findDuplicateResources,
  findNearDuplicateResources,
  hashDocumentContent,
  removeResource,
  saveResources,
  validateDocumentFile,
} from "./resourceLibrary";
import { validateImportBatchSize } from "./importLimits";
import { logImportEvent, logImportFailure } from "./importDiagnostics";

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("The operation was cancelled.", "AbortError");
}

export async function importDocuments({
  accountId,
  items,
  buildResource,
  understand,
  understandBatch,
  onDuplicate,
  onNearDuplicate,
  onProgress,
  onCheckpoint,
  validateEntry,
  signal,
  loadItem = async (item) => item,
  concurrency = 2,
}) {
  const traceStartedAt = Date.now();
  logImportEvent("batch.validate.start", { itemCount: items?.length || 0, concurrency });
  validateImportBatchSize(items);
  logImportEvent("batch.validate.accepted", { itemCount: items.length });
  const prepared = Array(items.length);
  let validationIndex = 0;
  let validatedCount = 0;
  const validationWorkers = Array.from(
    { length: Math.min(3, items.length) },
    async () => {
      while (validationIndex < items.length) {
        const index = validationIndex++;
        const item = items[index];
        try {
          throwIfAborted(signal);
          const itemStartedAt = Date.now();
          logImportEvent("file.validation.start", { index, sizeBytes: Number(item?.file?.size) || 0, type: item?.file?.type || "unknown" });
          const loaded = await loadItem(item, signal);
          const bytes = await validateDocumentFile(loaded.file);
          const contentHash = await hashDocumentContent(loaded.file, bytes);
          await validateEntry?.({ item: loaded, bytes, contentHash });
          // Keep only the Blob and digest; large byte buffers are released.
          prepared[index] = { item: loaded, contentHash };
          logImportEvent("file.validation.success", { index, sizeBytes: Number(loaded?.file?.size) || 0, durationMs: Date.now() - itemStartedAt });
        } catch (error) {
          prepared[index] = { item, error };
          logImportFailure("file.validation.failed", error, { index, sizeBytes: Number(item?.file?.size) || 0 });
        }
        validatedCount += 1;
        onProgress?.({ stage: "processing", completed: validatedCount, total: items.length, name: item.name });
        await onCheckpoint?.({
          stage: "validated",
          processed: validatedCount,
          total: items.length,
          resourceIds: [],
        });
      }
    },
  );
  await Promise.all(validationWorkers);

  logImportEvent("batch.validation.complete", { valid: prepared.filter((entry) => !entry.error).length, failed: prepared.filter((entry) => entry.error).length, durationMs: Date.now() - traceStartedAt });
  logImportEvent("batch.validation.complete", { valid: prepared.filter((entry) => !entry.error).length, failed: prepared.filter((entry) => entry.error).length, durationMs: Date.now() - traceStartedAt });
  const valid = prepared.filter((entry) => !entry.error);
  const duplicateByHash = await findDuplicateResources(
    accountId,
    valid.map((entry) => entry.contentHash),
  );
  const unique = [];
  const duplicates = [];
  const seenHashes = new Set();
  const failures = prepared.filter((entry) => entry.error).map((entry) => ({ item: entry.item, error: entry.error }));
  for (const entry of valid) {
    const duplicate = duplicateByHash.get(entry.contentHash);
    if (duplicate || seenHashes.has(entry.contentHash)) {
      try {
        if (duplicate) await onDuplicate?.(entry, duplicate);
        duplicates.push({ entry, duplicate });
      } catch (error) {
        failures.push({ item: entry.item, error });
      }
    } else {
      seenHashes.add(entry.contentHash);
      unique.push(entry);
    }
  }

  // Keep the original file in a durable staging state while recognition runs.
  // The resource library can therefore recover an interrupted import without
  // exposing a half-organised document as a completed classification.
  logImportEvent("batch.dedup.complete", { unique: unique.length, duplicates: duplicates.length, validationFailures: failures.length });
  const staged = unique.map(({ item, contentHash }) => buildResource(item, contentHash, "staged"));
  if (staged.length) {
    logImportEvent("storage.stage.start", { documentCount: staged.length });
    await saveResources(staged);
    logImportEvent("storage.stage.success", { documentCount: staged.length });
  }
  await onCheckpoint?.({ stage: "persisted", resourceIds: staged.map((resource) => resource.id) });

  const published = [];
  const processed = [];
  let batchUnderstanding = new Map();
  const preprocessedResources = new Map();
  if (typeof understandBatch === "function" && unique.length) {
    try {
      logImportEvent("batch.preflight.start", { documentCount: unique.length });
      // PDF extraction and rendering read from the Blob directly; do not
      // allocate a second full-file buffer just to start batch preflight.
      const entries = unique.map((entry, index) => ({
        item: entry.item,
        resource: staged[index],
        // Read PDF bytes lazily inside the bounded preflight worker pool.
        // This avoids holding twenty large ArrayBuffers at once.
        bytes: null,
        getBytes: () => validateDocumentFile(entry.item.file),
      }));
      batchUnderstanding = await understandBatch(entries, signal, {
        onProgress: (progress) => onProgress?.(progress),
        onLocalReady: async (entry, context) => {
          // Publish text-extractable files while scanned files are still
          // being prepared for the single shared visual-analysis request.
          try {
            const result = await understand(
              entry.resource,
              null,
              entry.item,
              (progress) => onProgress?.({ ...progress, name: entry.item.name }),
              signal,
              context,
            );
            preprocessedResources.set(entry.resource.id, result);
            // Keep the recognition result in memory only. Nothing enters the
            // visible library until the complete import/analysis batch settles.
            // The durable staged original remains available for crash recovery.
            onProgress?.({
              stage: "local-ready",
              completed: preprocessedResources.size,
              total: unique.length,
              name: entry.item.name,
            });
          } catch (error) {
            if (error?.name === "AbortError") throw error;
            console.warn("Local document recognition failed during preflight.", {
              name: entry.item.name,
              message: error?.message || "Recognition failed.",
            });
          }
        },
      }) || new Map();
      logImportEvent("batch.preflight.success", { documentCount: unique.length, contexts: batchUnderstanding instanceof Map ? batchUnderstanding.size : Object.keys(batchUnderstanding || {}).length });
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      // A failed shared batch must not fan out into one provider request per
      // document. Keep originals durable and mark visual analysis for retry.
      // Readable text documents can still complete through local recognition.
      logImportFailure("batch.preflight.failed", error, { documentCount: unique.length });
      batchUnderstanding = new Map(staged.map((resource) => [
        resource.id,
        { batchError: error?.message || "Batch document analysis is temporarily unavailable." },
      ]));
      onProgress?.({
        stage: "batch-unavailable",
        completed: 0,
        total: unique.length,
        message: "Visual analysis is temporarily unavailable. Your documents are saved and can be retried.",
      });
    }
  }
  let successfulImports = 0;
  const nearDuplicateReports = [];
  let completedCount = 0;
  let nextIndex = 0;
  const normalizedBatch = new Map();

  const processOne = async (index) => {
    const entry = unique[index];
    throwIfAborted(signal);
    const stagedResource = staged[index];
    const documentStartedAt = Date.now();
    logImportEvent("document.analysis.start", { documentId: stagedResource.id, index, sizeBytes: Number(entry.item?.file?.size) || 0 });
    let processedResource = null;
    try {
      const preprocessed = preprocessedResources.get(stagedResource.id) || null;
      const batchResult = batchUnderstanding instanceof Map
        ? batchUnderstanding.get(stagedResource.id) || null
        : batchUnderstanding?.[stagedResource.id] || null;
      const preflightComplete = Boolean(
        batchResult?.localExtracted || batchResult?.visualResult || batchResult?.batchError,
      );
      // PDF/image preflight already consumed the file bytes. Do not read the
      // same large file again just to pass an unused buffer into recognition.
      const bytes = preflightComplete ? null : await validateDocumentFile(entry.item.file);
      onProgress?.({
        stage: "analysing",
        completed: completedCount,
        total: unique.length,
        name: entry.item.name,
      });
      const resource = preprocessed || await understand(
        stagedResource,
        bytes,
        entry.item,
        (progress) => onProgress?.({ ...progress, name: entry.item.name }),
        signal,
        batchResult,
      );
      logImportEvent("document.analysis.result", { documentId: resource.id, subjectAssigned: Boolean(resource.subjectId || resource.subject), documentType: resource.documentType || "unknown", durationMs: Date.now() - documentStartedAt });
      const normalizedDuplicate = resource.normalizedContentHash
        ? normalizedBatch.get(resource.normalizedContentHash) || await findDuplicateResourceByNormalizedHash(
          accountId,
          resource.normalizedContentHash,
          resource.id,
        )
        : null;
      if (normalizedDuplicate) {
        await onDuplicate?.(entry, normalizedDuplicate);
        await removeResource(accountId, resource.id);
        duplicates.push({ entry, duplicate: normalizedDuplicate, match: "normalized-content" });
        completedCount += 1;
        await onCheckpoint?.({
          stage: "duplicate",
          resourceIds: [resource.id],
          processed: completedCount,
          total: unique.length,
        });
        return;
      }
      if (resource.normalizedContentHash) normalizedBatch.set(resource.normalizedContentHash, resource);
      const nearDuplicateMatches = await findNearDuplicateResources(
        accountId,
        resource.contentSignature,
        resource.id,
      );
      if (nearDuplicateMatches.length) {
        const report = { entry, resource, matches: nearDuplicateMatches };
        nearDuplicateReports.push(report);
        await onNearDuplicate?.(report);
      }
      // `understand` may return an unresolved resource. It is intentionally
      // saved as awaiting-classification below; only assigned resources are
      // considered published by the organised-library UI.
      // Subject-first library records intentionally keep legacy courseId
      // empty. A recognized subject is a completed classification and must
      // be published just like the former course assignment.
      const hasSubjectAssignment = Boolean(resource.subjectId || resource.subject);
      const isClassified = resource.documentType === "past-question" || hasSubjectAssignment || Boolean(resource.courseId);
      const disposition = isClassified
        ? { ...resource, recognitionStatus: "classified", publicationStatus: "published" }
        : {
          ...resource,
          assignmentStatus: resource.assignmentStatus === "skipped"
            ? "skipped"
            : "unassigned",
          recognitionStatus: "awaiting-classification",
          publicationStatus: "staged",
        };
      published.push(disposition);
      successfulImports += 1;
      onProgress?.({ stage: "saving", completed: successfulImports, total: unique.length, name: entry.item.name });
      await onCheckpoint?.({
        stage: isClassified ? "published" : "awaiting-classification",
        resourceIds: [disposition.id],
        processed: successfulImports,
      });
      processed.push(disposition);
      processedResource = disposition;
    } catch (error) {
      logImportFailure("document.analysis.failed", error, { documentId: stagedResource.id, index, durationMs: Date.now() - documentStartedAt });
      // The original document is already durable. Analysis/OCR/Gemini failure
      // must not turn a valid local import into a lost file.
      const retained = {
        ...stagedResource,
        assignmentStatus: "unassigned",
        recognitionStatus: "awaiting-classification",
        publicationStatus: "staged",
        processingError: error?.message || "Document analysis failed; the file was saved for manual review.",
        updatedAt: new Date().toISOString(),
      };
      await saveResources([retained]);
      logImportEvent("document.retained_for_recovery", { documentId: retained.id, hasProcessingError: Boolean(retained.processingError) }, "warn");
      published.push(retained);
      processed.push(retained);
      successfulImports += 1;
      await onCheckpoint?.({ stage: "awaiting-classification", resourceIds: [retained.id], processed: successfulImports });
    }
    completedCount += 1;
    await onCheckpoint?.({
      stage: "processed",
      resourceIds: processedResource ? [stagedResource.id] : [],
      processed: completedCount,
      total: unique.length,
    });
    // Persist each result immediately so refresh/recovery never loses the
    // last completed document. A later bad PDF cannot discard earlier work.
    if (processedResource) {
      await saveResources([processedResource]);
      logImportEvent("document.storage.success", { documentId: processedResource.id, publicationStatus: processedResource.publicationStatus, durationMs: Date.now() - documentStartedAt });
    }
  };

  const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), 2, unique.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < unique.length) {
      const index = nextIndex;
      nextIndex += 1;
      await processOne(index);
    }
  }));

  logImportEvent("batch.complete", { stored: successfulImports, duplicates: duplicates.length, failed: failures.length, durationMs: Date.now() - traceStartedAt });
  return {
    // Files are durably staged before recognition. Keep storage and analysis
    // outcomes separate so a recognition failure is not reported as a lost
    // upload.
    stored: successfulImports,
    imported: successfulImports,
    duplicates: duplicates.length,
    failed: failures.length,
    failures,
    nearDuplicates: nearDuplicateReports,
    resources: processed,
  };
}

// Backwards-compatible name for existing PDF/cloud callers.
export const importPdfDocuments = importDocuments;

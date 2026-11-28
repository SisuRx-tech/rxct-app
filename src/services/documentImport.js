import {
  findDuplicateResourceByNormalizedHash,
  findDuplicateResources,
  findNearDuplicateResources,
  hashPdfContent,
  removeResource,
  saveResources,
  validatePdfFile,
} from "./resourceLibrary";

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("The operation was cancelled.", "AbortError");
}

export async function importPdfDocuments({
  accountId,
  items,
  buildResource,
  understand,
  onDuplicate,
  onNearDuplicate,
  onProgress,
  onCheckpoint,
  validateEntry,
  signal,
  loadItem = async (item) => item,
}) {
  const prepared = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    try {
      throwIfAborted(signal);
      onProgress?.({ stage: "processing", completed: index, total: items.length, name: item.name });
      const loaded = await loadItem(item, signal);
      const bytes = await validatePdfFile(loaded.file);
      const contentHash = await hashPdfContent(loaded.file, bytes);
      await validateEntry?.({ item: loaded, bytes, contentHash });
      // The file/Blob remains available for staging. Release the temporary
      // validation buffer before moving on to the next selected file.
      prepared.push({ item: loaded, contentHash });
    } catch (error) {
      prepared.push({ item, error });
    }
    await onCheckpoint?.({
      stage: "validated",
      processed: index + 1,
      total: items.length,
      resourceIds: [],
    });
  }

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
  const staged = unique.map(({ item, contentHash }) => buildResource(item, contentHash, "staged"));
  if (staged.length) await saveResources(staged);
  await onCheckpoint?.({ stage: "persisted", resourceIds: staged.map((resource) => resource.id) });

  const published = [];
  const processed = [];
  const nearDuplicateReports = [];
  for (let index = 0; index < unique.length; index += 1) {
    const entry = unique[index];
    throwIfAborted(signal);
    const stagedResource = staged.find((resource) => resource.contentHash === entry.contentHash);
    try {
      const bytes = await validatePdfFile(entry.item.file);
      onProgress?.({
        stage: "analysing",
        completed: index,
        total: unique.length,
        name: entry.item.name,
      });
      const resource = await understand(stagedResource, bytes, entry.item);
      const normalizedDuplicate = await findDuplicateResourceByNormalizedHash(
        accountId,
        resource.normalizedContentHash,
        resource.id,
      );
      if (normalizedDuplicate) {
        await onDuplicate?.(entry, normalizedDuplicate);
        await removeResource(accountId, resource.id);
        duplicates.push({ entry, duplicate: normalizedDuplicate, match: "normalized-content" });
        await onCheckpoint?.({
          stage: "duplicate",
          resourceIds: [resource.id],
          processed: index + 1,
          total: unique.length,
        });
        continue;
      }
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
      const disposition = resource.courseId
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
      onProgress?.({ stage: "saving", completed: published.length, total: unique.length, name: entry.item.name });
      await onCheckpoint?.({
        stage: disposition.courseId ? "published" : "awaiting-classification",
        resourceIds: [disposition.id],
        processed: published.length,
      });
      processed.push(disposition);
    } catch (error) {
      const failedResource = {
        ...stagedResource,
        assignmentStatus: "unassigned",
        recognitionStatus: "awaiting-classification",
        publicationStatus: "staged",
        processingError: error.message || "Document processing failed.",
        updatedAt: new Date().toISOString(),
      };
      published.push(failedResource);
      failures.push({ item: entry.item, error });
      await onCheckpoint?.({ stage: "failed", resourceIds: [failedResource.id], processed: published.length });
      processed.push(failedResource);
    }
    await onCheckpoint?.({
      stage: "processed",
      resourceIds: [stagedResource.id],
      processed: index + 1,
      total: unique.length,
    });
    // Persist each result immediately so refresh/recovery never loses the
    // last completed document. A later bad PDF cannot discard earlier work.
    await saveResources([processed[processed.length - 1]]);
  }

  return {
    imported: unique.length - duplicates.filter(({ entry }) => unique.includes(entry)).length,
    duplicates: duplicates.length,
    failed: failures.length,
    failures,
    nearDuplicates: nearDuplicateReports,
    resources: processed,
  };
}

import { getResources, saveResource } from "./resourceLibrary";
import { RXCT_SUBJECTS } from "../data/rxctSubjects.js";
import { recognizeSubject, buildSubjectCatalog } from "./subjectRecognition";
import { hasGeminiConsent, requestGeminiBatchEvidence } from "./geminiIntelligence";
import {
  createBackgroundJob,
  updateBackgroundJob,
  completeBackgroundJob,
  getBackgroundJobs,
} from "./backgroundJobs";
import { logImportEvent, logImportFailure } from "./importDiagnostics";
import { runLibraryPass2 } from "./libraryOrganizerPass2";
import { detectDocumentType } from "./recognition/documentTypeDetection.js";
import { isConfirmedNonPharmaceutical } from "./documentDomainPolicy.js";
import { createDocumentGlimpseFromBlob, createDocumentSampleFromBlob, clearPendingDocumentGlimpse, getPendingDocumentGlimpse } from "./documentGlimpse.js";
import { ORGANIZE_SAMPLE_MAX_CHARS } from "./organizeSample.js";
import { getDocumentFormat } from "./documentExtraction.js";
import { prepareImageForGemini, renderPdfPagesForGemini } from "./localOcr.js";
import {
  ORGANIZE_MAX_MS,
  LAST_REQUEST_START_MS,
  ORGANIZATION_CLASSIFIER_VERSION,
  ORGANIZE_PROGRESS_INTERVAL_MS,
  getResumedForegroundElapsed,
  restoreOrganizeCheckpoint,
  hasOrganizationPlacement,
  isPass2Candidate,
} from "./organizeRunPolicy.js";

const chunksOf = (items, size = 10) => {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
};

function getVisualDocuments(resources) {
  return resources.filter((resource) => {
    if (resource.preparedIntelligence?.kind !== "visual") return false;
    try {
      const format = getDocumentFormat(resource.name);
      return format.key === "pdf" || ["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"].includes(format.key);
    } catch {
      return false;
    }
  });
}

function classifyPrepared(resource, profile, visualEvidence = null) {
  const prepared = resource.preparedIntelligence || {};
  const recognition = recognizeSubject({
    filename: resource.name,
    text: prepared.textSample || "",
    visualEvidence: visualEvidence || {},
  }, profile);
  const detectedType = prepared.kind === "visual"
    ? null
    : detectDocumentType({
      filename: resource.name,
      text: prepared.textSample || resource.glimpse?.text || "",
    });
  // Recompute the document type from current evidence. Never carry a stale
  // "past-question" label forward from an earlier weak classification.
  const documentType = visualEvidence?.documentType === "past-question" ||
    visualEvidence?.isQuestionHeavy === true ||
    detectedType?.type === "past-question"
    ? "past-question"
    : "lecture-material";
  const clearlyNonPharmaceutical = isConfirmedNonPharmaceutical(visualEvidence || {});
  const assigned = Boolean(!clearlyNonPharmaceutical && recognition.highConfidence && recognition.confidence >= (recognition.placementThreshold ?? 90) && recognition.best);
  const suggestions = (clearlyNonPharmaceutical ? [] : recognition.suggestions || []).slice(0, 5).map((item) => ({
    subjectId: item.subjectId,
    subject: item.name,
    score: item.score,
    evidenceScore: item.evidenceScore ?? item.score,
    suggestionStrength: item.score >= 0.62 ? "strong" : "moderate",
  }));
  const resourceRecord = { ...resource };
  // Keep the richer local sample on unresolved documents so Pass 2 and durable
  // retries do not fall back to the much smaller upload-time glimpse.
  if (assigned || clearlyNonPharmaceutical) delete resourceRecord.preparedIntelligence;
  return {
    ...resourceRecord,
    ...(assigned ? {
      subjectId: recognition.best.subjectId,
      subject: recognition.best.name,
      assignmentStatus: "auto",
      recognitionStatus: "classified",
      publicationStatus: "published",
      confidence: recognition.confidence,
    } : {
      subjectId: null,
      subject: null,
      assignmentStatus: clearlyNonPharmaceutical ? "skipped" : "unassigned",
      recognitionStatus: clearlyNonPharmaceutical ? "not-pharmaceutical" : "unorganized",
      publicationStatus: "published",
      confidence: recognition.confidence,
    }),
    documentType: clearlyNonPharmaceutical ? "other" : documentType,
    suggestions,
    visualEvidence: visualEvidence || null,
    needsUserReview: !clearlyNonPharmaceutical && !assigned,
    organizationStatus: clearlyNonPharmaceutical ? "not-pharmaceutical" : assigned ? "organized" : "unorganized",
    nonPharmaceuticalReason: clearlyNonPharmaceutical ? "Verified as unrelated to pharmaceutical study materials." : null,
    organizationVersion: ORGANIZATION_CLASSIFIER_VERSION,
    pass2Completed: assigned || clearlyNonPharmaceutical,
    organizationError: null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The single V1 organization entry point. It classifies bounded glimpses locally,
 * batches only scans/images through the shared Gemini queue, persists every
 * document independently, and checkpoints queued work for automatic resumption.
 */
export async function organizeLibrary({
  accountId,
  profile = {},
  signal,
  onProgress,
  onUncertain,
  onResource,
  onJob,
  resumeJobId = null,
  skipVisual = false,
} = {}) {
  if (!accountId) throw new Error("A signed-in account is required.");
  const activeStartedAt = Date.now();
  let foregroundBaseMs = 0;
  let lastProgressAt = 0;
  let peakMemoryBytes = null;
  let longestMainThreadTaskMs = 0;
  let longTaskObserver = null;
  const sampleMemory = () => {
    const used = Number(globalThis.performance?.memory?.usedJSHeapSize);
    if (Number.isFinite(used) && used > 0) peakMemoryBytes = Math.max(peakMemoryBytes || 0, used);
  };
  try {
    if (typeof globalThis.PerformanceObserver === "function") {
      longTaskObserver = new globalThis.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) longestMainThreadTaskMs = Math.max(longestMainThreadTaskMs, Number(entry.duration) || 0);
      });
      longTaskObserver.observe({ type: "longtask", buffered: true });
    }
  } catch { longTaskObserver = null; }
  const stopLongTaskObserver = () => { try { longTaskObserver?.disconnect(); } catch { /* unsupported observer */ } };
  signal?.addEventListener("abort", stopLongTaskObserver, { once: true });
  sampleMemory();
  const elapsed = () => getResumedForegroundElapsed(foregroundBaseMs, activeStartedAt, Date.now());
  const emitProgress = (progress) => {
    const now = Date.now();
    if (now - lastProgressAt < ORGANIZE_PROGRESS_INTERVAL_MS && progress.stage !== "complete") return;
    lastProgressAt = now;
    sampleMemory();
    const elapsedMs = elapsed();
    const rateElapsedMs = Math.max(1, Number(progress.stageElapsedMs) || elapsedMs);
    const completed = Math.max(0, Number(progress.completed) || 0);
    const total = Math.max(0, Number(progress.total) || 0);
    const documentsPerMinute = completed > 0 ? completed / (rateElapsedMs / 60_000) : 0;
    const etaSeconds = documentsPerMinute > 0 && total > completed
      ? Math.ceil(((total - completed) / documentsPerMinute) * 60)
      : null;
    onProgress?.({ ...progress, elapsedMs, etaSeconds, documentsPerMinute });
  };
  const budgetRemaining = () => Math.max(0, ORGANIZE_MAX_MS - elapsed());
  const all = await getResources(accountId);
  const organizedHashes = new Set(all.filter((item) => item.organizationStatus === "organized" && item.contentHash).map((item) => item.contentHash));
  const eligible = all.filter((resource) => {
    const protectedAssignment = ["manual", "learned"].includes(resource.assignmentStatus) ||
      (resource.assignmentStatus === "assigned" && hasOrganizationPlacement(resource)) ||
      (resource.assignmentStatus === "skipped" && resource.recognitionStatus !== "not-pharmaceutical");
    if (protectedAssignment) return false;
    if (resource.organizationStatus === "not-pharmaceutical" && resource.recognitionStatus === "not-pharmaceutical") return false;
    // Re-audit automatic and previously unresolved placements when the
    // recognition policy changes; never let an old automatic placement become
    // permanently trusted just because it already has a subjectId.
    const needsAudit = resource.organizationVersion !== ORGANIZATION_CLASSIFIER_VERSION;
    // Match the library UI: every document without a subject/course placement
    // remains eligible unless the student explicitly skipped it or it was
    // verified as non-pharmaceutical. A stale pass2Completed flag must not hide it.
    const needsAssignment = !hasOrganizationPlacement(resource) &&
      resource.assignmentStatus !== "skipped" &&
      resource.recognitionStatus !== "not-pharmaceutical" &&
      resource.organizationStatus !== "not-pharmaceutical";
    const needsWork = needsAudit || needsAssignment;
    if (!needsWork) return false;
    return needsAudit || needsAssignment || !(resource.contentHash && organizedHashes.has(resource.contentHash));
  });
  const prepared = [];
  for (const batch of chunksOf(eligible, 4)) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    const preparedBatch = await Promise.all(batch.map(async (resource) => {
      let glimpse = resource.glimpse || null;
      const glimpseKey = resource.contentHash || resource.id;
      if (!glimpse) {
        try {
          const pending = getPendingDocumentGlimpse(glimpseKey);
          glimpse = pending
            ? await pending
            : await createDocumentGlimpseFromBlob(resource);
        } catch (error) {
          logImportFailure("library.organize.glimpse-failed", error, { documentId: resource.id });
        }
      }
      // Upload only took a tiny glimpse. Organizing reads evidence spread across
      // the whole document, and falls back to the glimpse if that fails.
      let sample = null;
      try {
        sample = await createDocumentSampleFromBlob(resource);
      } catch (error) {
        logImportFailure("library.organize.sample-failed", error, { documentId: resource.id });
      }
      const evidence = sample || glimpse;
      let formatKey = "";
      try { formatKey = getDocumentFormat(resource.name).key; } catch { /* unsupported formats are handled by validation */ }
      const imageFormat = ["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"].includes(formatKey);
      const hasSampleText = Boolean(String(evidence?.text || "").trim());
      const preparedResource = {
        ...resource,
        // Eligible records are reclassified from document evidence, never from
        // a stale legacy course assignment that could suppress Pass 2.
        courseId: null,
        course: null,
        ...(glimpse ? { glimpse, glimpseStatus: "ready" } : { glimpseStatus: "failed" }),
        preparedIntelligence: {
          kind: ["scanned", "visual"].includes(evidence?.kind) ||
            (!evidence && ["pdf", "docx", "pptx", "xlsx", "odt", "odp", "ods"].includes(formatKey)) ||
            (!hasSampleText && (formatKey === "pdf" || imageFormat || ["docx", "pptx", "xlsx", "odt", "odp", "ods"].includes(formatKey)))
            ? "visual"
            : "text",
          textSample: String(evidence?.text || resource.preparedIntelligence?.textSample || "").slice(0, ORGANIZE_SAMPLE_MAX_CHARS),
          visualPageNumbers: Array.isArray(evidence?.visualPageNumbers) ? evidence.visualPageNumbers : [],
          embeddedImageCount: Number(evidence?.embeddedImageCount) || 0,
          pages: [],
          pageCount: Number(evidence?.pageCount || glimpse?.pageCount || resource.preparedIntelligence?.pageCount) || 0,
        },
      };
      if (glimpse && !resource.glimpse) await saveResource({ ...resource, glimpse, glimpseStatus: "ready" });
      clearPendingDocumentGlimpse(glimpseKey);
      return preparedResource;
    }));
    prepared.push(...preparedBatch);
    emitProgress({ stage: "preparing", completed: prepared.length, total: eligible.length });
  }
  const waitingPreparation = 0;
  const visual = getVisualDocuments(prepared);
  const geminiAllowed = hasGeminiConsent(accountId) && !skipVisual;
  const requireGeminiConsent = !hasGeminiConsent(accountId) && !skipVisual;

  const previousJobs = await getBackgroundJobs(accountId, { includeCompleted: false }).catch(() => []);
  const existingJob = resumeJobId
    ? previousJobs.find((job) => job.id === resumeJobId)
    : previousJobs.find((job) => job.type === "organize" && job.status !== "completed");
  const job = existingJob || await createBackgroundJob({
    accountId,
    type: "organize",
    totalItems: prepared.length,
    totalBytes: prepared.reduce((sum, item) => sum + (Number(item.size) || 0), 0),
    checkpoint: { queuedIds: [], resourceIds: prepared.map((item) => item.id) },
  });

  foregroundBaseMs = Math.max(0, Number(job.checkpoint?.foregroundElapsedMs) || 0);
  const persistPauseCheckpoint = () => {
    const checkpoint = {
      ...(job.checkpoint || {}),
      foregroundElapsedMs: elapsed(),
      resourceIds: prepared.map((item) => item.id),
      completedIds: [...completedIds],
      queuedIds: [...queuedIds],
    };
    void updateBackgroundJob(accountId, job.id, { status: "paused", stage: "paused", checkpoint }).catch(() => {});
  };
  signal?.addEventListener("abort", persistPauseCheckpoint, { once: true });
  onJob?.(job);
  let organized = 0;
  let uncertain = [];
  const eligibleIds = new Set(eligible.map((resource) => resource.id));
  const retryAssignmentIds = eligible
    .filter((resource) =>
      !hasOrganizationPlacement(resource) &&
      resource.assignmentStatus !== "skipped" &&
      resource.recognitionStatus !== "not-pharmaceutical" &&
      resource.organizationStatus !== "not-pharmaceutical"
    )
    .map((resource) => resource.id);
  const restoredCheckpoint = restoreOrganizeCheckpoint(
    job.checkpoint,
    [...eligibleIds],
    retryAssignmentIds,
  );
  const completedIds = restoredCheckpoint.completedIds;
  const queuedIds = restoredCheckpoint.queuedIds;
  const forcedAuditIds = eligible
    .filter((resource) => resource.organizationVersion !== ORGANIZATION_CLASSIFIER_VERSION)
    .map((resource) => resource.id);
  for (const id of forcedAuditIds) {
    completedIds.delete(id);
    queuedIds.delete(id);
  }
  foregroundBaseMs = Math.max(foregroundBaseMs, restoredCheckpoint.foregroundElapsedMs);
  const textItems = prepared.filter((item) =>
    item.preparedIntelligence.kind !== "visual" && !completedIds.has(item.id),
  );

  for (const resource of textItems) {
    if (signal?.aborted || budgetRemaining() <= 0) break;
    try {
      const result = classifyPrepared(resource, profile);
      if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
      await saveResource(result);
      onResource?.(result);
      if (result.organizationStatus === "organized") organized += 1;
      else uncertain.push(result);
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      logImportFailure("library.organize.document-isolated", error, { documentId: resource.id });
      const failedResource = { ...resource, organizationStatus: "unorganized", assignmentStatus: "unassigned", subjectId: null, subject: null, organizationError: null };
      delete failedResource.preparedIntelligence;
      await saveResource(failedResource).catch(() => {});
      onResource?.(failedResource);
    }
    completedIds.add(resource.id);
    await updateBackgroundJob(accountId, job.id, {
      status: "running", stage: "organizing", processedItems: completedIds.size,
      checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [...queuedIds], foregroundElapsedMs: elapsed() },
    });
    emitProgress({ stage: "organizing-local", completed: completedIds.size, total: prepared.length, waiting: waitingPreparation + queuedIds.size });
  }

  const visualItems = geminiAllowed ? visual.filter((item) => !completedIds.has(item.id)) : [];
  // When Gemini is not allowed for this run, scanned/visual documents must not be left
  // untouched and uncounted. Mark them unorganized so local OCR (pass 2) still tries
  // them and the summary reports them.
  if (!geminiAllowed) {
    for (const resource of visual.filter((item) => !completedIds.has(item.id))) {
      if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
      const waiting = {
        ...resource,
        organizationStatus: "unorganized",
        assignmentStatus: "unassigned",
        recognitionStatus: "unorganized",
        needsUserReview: true,
        needsGeminiConsent: requireGeminiConsent,
        updatedAt: new Date().toISOString(),
      };
      await saveResource(waiting);
      onResource?.(waiting);
    }
  }
  const visualChunks = chunksOf(visualItems, 10);
  for (const [chunkIndex, chunk] of visualChunks.entries()) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    if (budgetRemaining() <= 0 || elapsed() >= LAST_REQUEST_START_MS) {
      for (const remaining of visualChunks.slice(chunkIndex).flat()) queuedIds.add(remaining.id);
      break;
    }
    const docs = await Promise.all(chunk.map(async (resource) => {
      let pages = [];
      const format = getDocumentFormat(resource.name);
      if (format.key === "pdf") {
        const pageCount = Math.max(1, Number(resource.preparedIntelligence?.pageCount || resource.glimpse?.pageCount) || 1);
        const visualPageNumbers = Array.isArray(resource.preparedIntelligence?.visualPageNumbers)
          ? resource.preparedIntelligence.visualPageNumbers
          : [];
        const pageNumbers = (visualPageNumbers.length
          ? [...new Set([visualPageNumbers[0], visualPageNumbers[visualPageNumbers.length - 1]])]
          : [1, 2])
          .filter((pageNumber) => Number(pageNumber) >= 1 && Number(pageNumber) <= pageCount);
        pages = await renderPdfPagesForGemini(resource.blob, null, pageNumbers, { signal });
      } else if (["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"].includes(format.key)) {
        pages = [await prepareImageForGemini(resource.blob, { pageNumber: 1 })];
      }
      return {
        id: resource.id,
        filename: resource.name,
        contentHash: resource.contentHash,
        existingText: resource.preparedIntelligence?.textSample || resource.glimpse?.text || "",
        pages: pages.slice(0, 2),
        maxPages: 2,
        subjects: buildSubjectCatalog(RXCT_SUBJECTS),
      };
    }));
    let results;
    try {
      results = await requestGeminiBatchEvidence({
        accountId,
        documents: docs,
        signal,
        maxRetryWaitMs: Math.max(0, LAST_REQUEST_START_MS - elapsed()),
        onProgress: (progress) => emitProgress({
          ...progress,
          completed: completedIds.size + Math.max(0, Number(progress.completed) || 0),
          total: prepared.length,
          waiting: waitingPreparation + queuedIds.size,
        }),
      });
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      logImportFailure("library.organize.visual-batch", error, { documentCount: chunk.length });
      results = new Map(chunk.map((resource) => [resource.id, {
        status: "queued",
        retryAfterMs: 60_000,
        error: "Visual classification is waiting for the shared queue.",
      }]));
    }

    for (const resource of chunk) {
      const result = results.get(resource.id);
      if (!result || result.status === "queued" || result.status === "failed") {
        queuedIds.add(resource.id);
        const queuedResource = {
          ...resource,
          organizationStatus: "queued",
          organizationRetryAt: new Date(Date.now() + Math.max(30_000, Number(result?.retryAfterMs) || 60_000)).toISOString(),
          organizationError: null,
          updatedAt: new Date().toISOString(),
        };
        delete queuedResource.preparedIntelligence;
        await saveResource(queuedResource);
        onResource?.(queuedResource);
        await updateBackgroundJob(accountId, job.id, {
          status: "running", stage: "queued", processedItems: completedIds.size,
          checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [...queuedIds], foregroundElapsedMs: elapsed() },
        });
        continue;
      }
      const classified = classifyPrepared(resource, profile, result.evidence || {});
      await saveResource(classified);
      onResource?.(classified);
      completedIds.add(resource.id);
      queuedIds.delete(resource.id);
      if (classified.organizationStatus === "organized") organized += 1;
      else uncertain.push(classified);
      await updateBackgroundJob(accountId, job.id, {
        stage: "organizing", status: "running", processedItems: completedIds.size,
        checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [...queuedIds], foregroundElapsedMs: elapsed() },
      });
    }
    await updateBackgroundJob(accountId, job.id, {
      stage: queuedIds.size ? "queued" : "organizing",
      status: "running",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
        foregroundElapsedMs: elapsed(),
      },
    });
    onProgress?.({
      stage: queuedIds.size ? "queued" : "organizing",
      completed: completedIds.size,
      total: prepared.length,
      waiting: waitingPreparation + queuedIds.size,
    });
  }

  // Queued visual work is durable and retried in the background with
  // exponential backoff. If the tab closes, the IndexedDB job checkpoint is
  // resumed when the library opens again.
  if (queuedIds.size) {
    const retryCount = Math.max(0, Number(job.checkpoint?.retryCount) || 0) + 1;
    const retryDelayMs = Math.min(15 * 60_000, 60_000 * (2 ** Math.min(4, retryCount - 1)));
    const retryAt = new Date(Date.now() + retryDelayMs).toISOString();
    await updateBackgroundJob(accountId, job.id, {
      status: "running",
      stage: "queued",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
        retryCount,
        retryAfter: retryAt,
        foregroundElapsedMs: elapsed(),
      },
    });
    onProgress?.({ stage: "queued", completed: completedIds.size, total: prepared.length, waiting: waitingPreparation + queuedIds.size });

  }

  const pass2Candidates = (await getResources(accountId)).filter((item) =>
    prepared.some((candidate) => candidate.id === item.id) &&
    isPass2Candidate(item),
  );
  let pass2Stats = { fullTextResolved: 0, ocrResolved: 0, geminiResolved: 0, neighborResolved: 0 };
  let consentRequired = false;
  const queuedBeforePass2 = queuedIds.size;
  if (pass2Candidates.length && budgetRemaining() > 0) {
    const pass2 = await runLibraryPass2({
      accountId,
      resources: pass2Candidates,
      profile,
      signal,
      budgetRemaining,
      requestBudgetRemaining: () => Math.max(0, LAST_REQUEST_START_MS - elapsed()),
      allowGemini: geminiAllowed,
      requireGeminiConsent,
      onCheckpoint: async ({ resource, stats }) => {
        if (resource) onResource?.(resource);
        if (resource.organizationStatus === "organized" || resource.organizationStatus === "not-pharmaceutical") {
          completedIds.add(resource.id);
          queuedIds.delete(resource.id);
          if (resource.organizationStatus === "organized") organized += 1;
        }
        pass2Stats = { ...stats };
        await updateBackgroundJob(accountId, job.id, {
          status: "running",
          stage: "pass-2",
          processedItems: completedIds.size,
          checkpoint: {
            resourceIds: prepared.map((item) => item.id),
            completedIds: [...completedIds],
            queuedIds: [...queuedIds],
            pass2Stats,
            foregroundElapsedMs: elapsed(),
          },
        });
      },
      onProgress: emitProgress,
    });
    pass2Stats = pass2.stats;
    consentRequired = pass2.consentRequired === true;
    for (const id of pass2.queuedIds || []) queuedIds.add(id);
  } else if (pass2Candidates.length) {
    for (const resource of pass2Candidates) queuedIds.add(resource.id);
  }
  if (queuedIds.size > queuedBeforePass2) {
    const retryCount = Math.max(0, Number(job.checkpoint?.retryCount) || 0) + 1;
    const retryDelayMs = Math.min(15 * 60_000, 60_000 * (2 ** Math.min(4, retryCount - 1)));
    const retryAt = new Date(Date.now() + retryDelayMs).toISOString();
    await updateBackgroundJob(accountId, job.id, {
      status: "running",
      stage: "queued",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
        retryCount,
        retryAfter: retryAt,
        foregroundElapsedMs: elapsed(),
        pass2Stats,
      },
    });
  }
  logImportEvent("library.organize.pass2.stats", pass2Stats);

  const refreshed = await getResources(accountId);
  const preparedIds = new Set(prepared.map((item) => item.id));
  // Report persisted state, not only this foreground attempt's increments.
  // This keeps resumed/checkpointed runs from incorrectly reporting zero.
  organized = refreshed.filter((item) =>
    preparedIds.has(item.id) && item.organizationStatus === "organized"
  ).length;
  uncertain = refreshed.filter((item) =>
    preparedIds.has(item.id) &&
    ["unorganized", "needs-assignment"].includes(item.organizationStatus) &&
    item.assignmentStatus !== "skipped" &&
    !queuedIds.has(item.id),
  );
  if (!queuedIds.size && !consentRequired) {
    await completeBackgroundJob(accountId, job.id, {
      processedItems: completedIds.size,
      checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [], foregroundElapsedMs: elapsed() },
    });
  }
  onUncertain?.(uncertain);
  emitProgress({ stage: "complete", completed: completedIds.size, total: prepared.length, waiting: waitingPreparation + queuedIds.size });
  signal?.removeEventListener("abort", persistPauseCheckpoint);
  sampleMemory();
  stopLongTaskObserver();
  signal?.removeEventListener("abort", stopLongTaskObserver);
  const elapsedMs = elapsed();
  const stats = {
    organized,
    escalated: pass2Candidates.length,
    leftOver: uncertain.length + queuedIds.size + waitingPreparation,
    elapsedMs,
    peakMemoryBytes,
    longestMainThreadTaskMs,
    pass2: { ...pass2Stats },
  };
  logImportEvent("library.organize.complete", { ...stats, uncertain: uncertain.length, queued: queuedIds.size, waitingPreparation, jobId: job.id });
  return {
    consentRequired,
    organized,
    uncertain,
    waiting: waitingPreparation + queuedIds.size,
    queuedIds: [...queuedIds],
    jobId: job.id,
    elapsedMs,
    stats,
    paused: Boolean(signal?.aborted),
    busy: queuedIds.size > 0 && elapsed() >= LAST_REQUEST_START_MS,
  };
}

import { getResources, saveResource, saveResources } from "./resourceLibrary";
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
  canSilentlyPlace,
  getResumedForegroundElapsed,
  restoreOrganizeCheckpoint,
} from "./organizeRunPolicy.js";
import { DOCUMENT_PIPELINE_STAGES, setPipelineStage, isPipelineWorkItem } from "./documentPipeline.js";

const chunksOf = (items, size = 10) => {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
};

// Preparation is document-local and safe to reuse across organizer slices.
// Bump this only when the sampling contract changes.
const ORGANIZATION_PREPARATION_VERSION = "rxct-preparation-2026-12-22-v1";

function getVisualDocuments(resources) {
  return resources.filter((resource) => {
    if (resource.preparedIntelligence?.kind !== "visual") return false;
    try {
      const format = getDocumentFormat(resource.name);
      return format.key === "pdf" || ["png", "jpg", "jpeg", "webp"].includes(format.key);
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
  const assigned = Boolean(!clearlyNonPharmaceutical && recognition.highConfidence && canSilentlyPlace(recognition.confidence) && recognition.best);
  // A broad subject match is not enough to invent an exact course. Persist a
  // course only when the catalogue has document evidence for it; otherwise the
  // subject placement remains valid and the ranked course suggestions explain
  // what the engine still needs to corroborate.
  const matchedCourse = recognition.bestCourse && Number(recognition.bestCourse.score) >= 0.2
    ? recognition.bestCourse
    : null;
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
  return setPipelineStage({
    ...resourceRecord,
    ...(assigned ? {
      subjectId: recognition.best.subjectId,
      subject: recognition.best.name,
      courseId: matchedCourse?.courseId || null,
      courseCode: matchedCourse?.courseCode || null,
      courseTitle: matchedCourse?.courseTitle || null,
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
    courseSuggestions: (recognition.courseCandidates || []).slice(0, 5),
    organizationEvidence: {
      subject: recognition.best?.evidence || null,
      course: recognition.bestCourse?.evidence || null,
      confidence: recognition.confidence,
    },
    visualEvidence: visualEvidence || null,
    needsUserReview: !clearlyNonPharmaceutical && !assigned,
    organizationStatus: clearlyNonPharmaceutical ? "not-pharmaceutical" : assigned ? "organized" : "unorganized",
    nonPharmaceuticalReason: clearlyNonPharmaceutical ? "Verified as unrelated to pharmaceutical study materials." : null,
    organizationVersion: ORGANIZATION_CLASSIFIER_VERSION,
    pass2Completed: assigned || clearlyNonPharmaceutical,
    organizationError: null,
    updatedAt: new Date().toISOString(),
  }, assigned || clearlyNonPharmaceutical
    ? DOCUMENT_PIPELINE_STAGES.ORGANIZED
    : DOCUMENT_PIPELINE_STAGES.SCORED);
}

function placeBestSupportedEvidence(resource, profile) {
  if (resource.organizationStatus === "not-pharmaceutical" ||
      resource.assignmentStatus === "skipped") return null;
  const text = resource.preparedIntelligence?.textSample || resource.glimpse?.text || "";
  const visualEvidence = resource.visualEvidence || {};
  if (!String(text).trim() && !visualEvidence.summary && !visualEvidence.titles?.length && !visualEvidence.topics?.length) return null;
  const recognition = recognizeSubject({ filename: resource.name, text, visualEvidence }, profile);
  if (!recognition.best) return null;
  const matchedCourse = recognition.bestCourse && Number(recognition.bestCourse.score) >= 0.2
    ? recognition.bestCourse
    : null;
  return setPipelineStage({
    ...resource,
    subjectId: recognition.best.subjectId,
    subject: recognition.best.name,
    courseId: matchedCourse?.courseId || null,
    courseCode: matchedCourse?.courseCode || null,
    courseTitle: matchedCourse?.courseTitle || null,
    assignmentStatus: "auto-fallback",
    recognitionStatus: "classified",
    publicationStatus: "published",
    confidence: recognition.confidence,
    suggestions: (recognition.suggestions || []).slice(0, 5),
    courseSuggestions: (recognition.courseCandidates || []).slice(0, 5),
    organizationEvidence: {
      subject: recognition.best.evidence || null,
      course: matchedCourse?.evidence || null,
      confidence: recognition.confidence,
    },
    needsUserReview: false,
    organizationStatus: "organized",
    organizationResolution: "best-supported-evidence",
    pass2Completed: true,
    organizationVersion: ORGANIZATION_CLASSIFIER_VERSION,
    organizationError: null,
    updatedAt: new Date().toISOString(),
  }, DOCUMENT_PIPELINE_STAGES.ORGANIZED);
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
      (resource.assignmentStatus === "skipped" && resource.recognitionStatus !== "not-pharmaceutical");
    if (protectedAssignment) return false;
    // Re-audit automatic and previously unresolved placements when the
    // recognition policy changes; never let an old automatic placement become
    // permanently trusted just because it already has a subjectId.
    const needsAudit = resource.organizationVersion !== ORGANIZATION_CLASSIFIER_VERSION;
    const needsWork = needsAudit || (!resource.subjectId && !resource.pass2Completed);
    if (!needsWork && !isPipelineWorkItem(resource)) return false;
    return needsAudit || !(resource.contentHash && organizedHashes.has(resource.contentHash));
  });
  const previousJobs = await getBackgroundJobs(accountId, { includeCompleted: false }).catch(() => []);
  const existingJob = resumeJobId
    ? previousJobs.find((job) => job.id === resumeJobId)
    : previousJobs.find((job) => job.type === "organize" && job.status !== "completed");
  const continuingJob = Boolean(existingJob);
  const eligibleIds = new Set(eligible.map((resource) => resource.id));
  const checkpointForRun = continuingJob
    ? existingJob.checkpoint
    : { completedIds: [], queuedIds: [], foregroundElapsedMs: 0, retryCount: 0 };
  const restoredCheckpoint = restoreOrganizeCheckpoint(checkpointForRun, [...eligibleIds]);
  const completedIds = restoredCheckpoint.completedIds;
  const queuedIds = restoredCheckpoint.queuedIds;
  const forcedAuditIds = eligible
    .filter((resource) => resource.organizationVersion !== ORGANIZATION_CLASSIFIER_VERSION)
    .map((resource) => resource.id);
  for (const id of forcedAuditIds) {
    completedIds.delete(id);
    queuedIds.delete(id);
  }

  const job = existingJob || await createBackgroundJob({
    accountId,
    type: "organize",
    totalItems: eligible.length,
    totalBytes: eligible.reduce((sum, item) => sum + (Number(item.size) || 0), 0),
    checkpoint: { queuedIds: [], completedIds: [], resourceIds: eligible.map((item) => item.id) },
  });
  const organizationRunId = job.id;
  onJob?.(job);

  const hasCachedPreparation = (resource) => {
    const preparedIntelligence = resource.preparedIntelligence;
    return Boolean(
      preparedIntelligence?.version === ORGANIZATION_PREPARATION_VERSION &&
      preparedIntelligence.kind &&
      (Number(preparedIntelligence.pageCount) > 0 ||
        String(preparedIntelligence.textSample || "").trim() ||
        resource.glimpseStatus === "ready"),
    );
  };
  const prepared = [];
  for (const batch of chunksOf(eligible, 4)) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    const preparedBatch = await Promise.all(batch.map(async (resource) => {
      // Completed documents only need to remain in the working set for
      // reporting. They must never be reopened during a resume.
      if (completedIds.has(resource.id) || hasCachedPreparation(resource)) {
        return { resource, changed: false };
      }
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
      const imageFormat = ["png", "jpg", "jpeg", "webp"].includes(formatKey);
      const hasSampleText = Boolean(String(evidence?.text || "").trim());
      const hasReadableText = String(evidence?.text || "").trim().length >= 80 ||
        glimpse?.kind === "text" || resource.glimpse?.kind === "text";
      const preparedResource = {
        ...resource,
        ...(glimpse ? { glimpse, glimpseStatus: "ready" } : { glimpseStatus: "failed" }),
        preparedIntelligence: {
          version: ORGANIZATION_PREPARATION_VERSION,
          kind: !hasReadableText && (evidence?.kind === "scanned" || (!hasSampleText && (formatKey === "pdf" || imageFormat || ["docx", "pptx", "odt", "odp"].includes(formatKey)))) ? "visual" : "text",
          textSample: String(evidence?.text || resource.preparedIntelligence?.textSample || "").slice(0, ORGANIZE_SAMPLE_MAX_CHARS),
          pages: [],
          pageCount: Number(evidence?.pageCount || glimpse?.pageCount || resource.preparedIntelligence?.pageCount) || 0,
        },
      };
      preparedResource.pipelineStage = DOCUMENT_PIPELINE_STAGES.PROFILED;
      clearPendingDocumentGlimpse(glimpseKey);
      return { resource: preparedResource, changed: true };
    }));
    prepared.push(...preparedBatch.map((item) => item.resource));
    if (preparedBatch.some((item) => item.changed)) {
      await saveResources(preparedBatch.filter((item) => item.changed).map((item) => item.resource), { fast: true });
    }
    emitProgress({ stage: "preparing", completed: prepared.length, total: eligible.length });
  }
  // The preparation loop follows eligible order, so all checkpointed records
  // are present even when a later stage is skipped or resumed.
  prepared.sort((a, b) => eligible.findIndex((item) => item.id === a.id) - eligible.findIndex((item) => item.id === b.id));
  const waitingPreparation = 0;
  const visual = getVisualDocuments(prepared);
  const geminiAllowed = hasGeminiConsent(accountId) && !skipVisual;
  const requireGeminiConsent = !hasGeminiConsent(accountId) && !skipVisual;
  const persistOrganizationResource = (resource) => saveResource({
    ...resource,
    publicationStatus: "staged",
    organizationRunId,
  });

  // The five-minute limit applies to the current foreground work slice, not
  // to the lifetime of the library job. Resume keeps the completed/queued
  // document checkpoint below, but starts a fresh CPU/network slice so a job
  // paused at the limit can actually make progress on its next run.
  foregroundBaseMs = 0;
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
  let organized = 0;
  let uncertain = [];
  // Do not add the previous slice's elapsed time to this slice's budget. The
  // checkpoint is still used for completedIds/queuedIds and is written back
  // below for recovery, but each explicit Resume receives a fresh work slice.
  const textItems = prepared.filter((item) =>
    item.preparedIntelligence.kind !== "visual" && !completedIds.has(item.id),
  );

  for (const resource of textItems) {
    if (signal?.aborted || budgetRemaining() <= 0) break;
    try {
      const result = classifyPrepared(resource, profile);
      if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
      await persistOrganizationResource(result);
      onResource?.(result);
      // A resumed job may contain an old queued flag from a previous visual
      // attempt. Once this document has completed the local pass, it is no
      // longer waiting for a retry, even if it remains uncertain for manual
      // assignment.
      queuedIds.delete(resource.id);
      if (result.organizationStatus === "organized") organized += 1;
      else uncertain.push(result);
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      logImportFailure("library.organize.document-isolated", error, { documentId: resource.id });
      const failedResource = { ...resource, organizationStatus: "unorganized", assignmentStatus: "unassigned", subjectId: null, subject: null, organizationError: null };
      failedResource.pipelineStage = DOCUMENT_PIPELINE_STAGES.ESCALATED;
      delete failedResource.preparedIntelligence;
      await persistOrganizationResource(failedResource).catch(() => {});
      queuedIds.delete(resource.id);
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
        const pageCount = Math.max(1, Number(resource.glimpse?.pageCount) || 1);
        pages = await renderPdfPagesForGemini(
          resource.blob,
          null,
          [1, 2].filter((pageNumber) => pageNumber <= pageCount),
          { signal },
        );
      } else if (["png", "jpg", "jpeg", "webp"].includes(format.key)) {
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
          pipelineStage: DOCUMENT_PIPELINE_STAGES.ESCALATED,
        };
        await persistOrganizationResource(queuedResource);
        onResource?.(queuedResource);
        await updateBackgroundJob(accountId, job.id, {
          status: "running", stage: "queued", processedItems: completedIds.size,
          checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [...queuedIds], foregroundElapsedMs: elapsed() },
        });
        continue;
      }
      const classified = classifyPrepared(resource, profile, result.evidence || {});
      await persistOrganizationResource(classified);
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
    ["unorganized", "needs-assignment", "queued"].includes(item.organizationStatus) &&
    item.assignmentStatus !== "skipped" &&
    !item.pass2Completed,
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
      persistResource: persistOrganizationResource,
    });
    pass2Stats = pass2.stats;
    consentRequired = pass2.consentRequired === true;
    const pass2QueuedIds = new Set(pass2.queuedIds || []);
    for (const resource of pass2Candidates) {
      if (pass2QueuedIds.has(resource.id)) queuedIds.add(resource.id);
      else queuedIds.delete(resource.id);
    }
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

  const preparedIds = new Set(prepared.map((item) => item.id));
  // Every document with usable pharmacy evidence gets a best-supported final
  // placement, even when it fell below the silent-placement threshold. This
  // prevents a genuine pharmacy document from being abandoned merely because
  // its evidence was ambiguous; documents with no usable evidence remain
  // pending for OCR/consented visual analysis rather than being guessed.
  const afterPass2 = await getResources(accountId);
  for (const resource of afterPass2) {
    if (!preparedIds.has(resource.id) || resource.organizationStatus === "organized" || resource.organizationStatus === "not-pharmaceutical") continue;
    const fallback = placeBestSupportedEvidence(resource, profile);
    if (!fallback) continue;
    await persistOrganizationResource(fallback);
    onResource?.(fallback);
    completedIds.add(resource.id);
    queuedIds.delete(resource.id);
  }
  let refreshed = await getResources(accountId);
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
  // Nothing unresolved may be marked organized. Keep every unresolved
  // pharmacy item in the resumable queue instead of exposing a partial or
  // guessed result while the foreground run is active. If the run pauses,
  // the staged snapshot is published as a paused snapshot below so the
  // student can see what is resolved and what is still waiting.
  uncertain.forEach((item) => queuedIds.add(item.id));
  const canPublish = !queuedIds.size && !consentRequired;
  const publishStagedSnapshot = async () => {
    const staged = refreshed.filter((item) =>
      item.organizationRunId === organizationRunId && item.publicationStatus === "staged",
    );
    if (!staged.length) return;
    await saveResources(staged.map((item) => {
      const published = { ...item, publicationStatus: "published", updatedAt: new Date().toISOString() };
      delete published.organizationRunId;
      return published;
    }));
  };
  if (canPublish) {
    await publishStagedSnapshot();
    await completeBackgroundJob(accountId, job.id, {
      processedItems: completedIds.size,
      checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [], foregroundElapsedMs: elapsed() },
    });
  } else if (consentRequired) {
    await publishStagedSnapshot();
    await updateBackgroundJob(accountId, job.id, {
      status: "paused",
      stage: "awaiting-consent",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
        foregroundElapsedMs: elapsed(),
        reason: "awaiting-visual-consent",
      },
    });
  } else if (queuedIds.size) {
    await publishStagedSnapshot();
    await updateBackgroundJob(accountId, job.id, {
      status: "paused",
      stage: "paused",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
        foregroundElapsedMs: elapsed(),
        reason: "awaiting-more-evidence",
      },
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
    busy: queuedIds.size > 0,
  };
}

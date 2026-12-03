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

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chunksOf = (items, size = 10) => {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
};

function getVisualDocuments(resources) {
  return resources.filter((resource) =>
    resource.preparedIntelligence?.kind === "visual" &&
    Array.isArray(resource.preparedIntelligence.pages) &&
    resource.preparedIntelligence.pages.length,
  );
}

function classifyPrepared(resource, profile, visualEvidence = null) {
  const prepared = resource.preparedIntelligence || {};
  const recognition = recognizeSubject({
    filename: resource.name,
    text: prepared.textSample || "",
    visualEvidence: visualEvidence || {},
  }, profile);
  const documentType = visualEvidence?.documentType === "past-question" ||
    visualEvidence?.isQuestionHeavy === true
    ? "past-question"
    : resource.documentType || "lecture-material";
  const assigned = Boolean(recognition.highConfidence && recognition.best);
  return {
    ...resource,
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
      assignmentStatus: "unassigned",
      recognitionStatus: "awaiting-classification",
      publicationStatus: "published",
      confidence: recognition.confidence,
    }),
    documentType,
    suggestions: recognition.suggestions.slice(0, 5).map((item) => ({
      subjectId: item.subjectId,
      subject: item.name,
      score: item.score,
      suggestionStrength: item.score >= 0.62 ? "strong" : "moderate",
    })),
    visualEvidence: visualEvidence || null,
    organizationStatus: assigned ? "organized" : "needs-assignment",
    organizationError: null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The single V1 organization entry point. It classifies prepared text locally,
 * batches only scans/images through the shared Gemini queue, persists every
 * document independently, and checkpoints queued work for automatic resumption.
 */
export async function organizeLibrary({
  accountId,
  profile = {},
  signal,
  onProgress,
  onUncertain,
  resumeJobId = null,
  skipVisual = false,
} = {}) {
  if (!accountId) throw new Error("A signed-in account is required.");
  const all = await getResources(accountId);
  const eligible = all.filter((resource) =>
    !resource.subjectId &&
    !resource.courseId &&
    resource.assignmentStatus !== "skipped" &&
    resource.organizationStatus !== "organized",
  );
  const prepared = eligible.filter((resource) => resource.preparedIntelligence);
  const waitingPreparation = eligible.length - prepared.length;
  const visual = getVisualDocuments(prepared);
  if (visual.length && !hasGeminiConsent(accountId) && !skipVisual) {
    return { consentRequired: true, waitingPreparation, waiting: visual.length, organized: 0, uncertain: [] };
  }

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

  let organized = 0;
  let uncertain = [];
  const completedIds = new Set(job.checkpoint?.completedIds || []);
  const queuedIds = new Set(job.checkpoint?.queuedIds || []);
  const byId = new Map(prepared.map((item) => [item.id, item]));
  const textItems = prepared.filter((item) =>
    item.preparedIntelligence.kind !== "visual" && !completedIds.has(item.id),
  );

  for (const resource of textItems) {
    const result = classifyPrepared(resource, profile);
    await saveResource(result);
    if (result.organizationStatus === "organized") organized += 1;
    else uncertain.push(result);
    completedIds.add(resource.id);
    onProgress?.({ stage: "organizing-local", completed: completedIds.size, total: prepared.length, waiting: waitingPreparation + queued.length });
  }

  const visualItems = skipVisual ? [] : visual.filter((item) => !completedIds.has(item.id));
  for (const chunk of chunksOf(visualItems, 10)) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    const docs = chunk.map((resource) => ({
      id: resource.id,
      filename: resource.name,
      contentHash: resource.contentHash,
      existingText: resource.preparedIntelligence.textSample || "",
      pages: resource.preparedIntelligence.pages,
      subjects: buildSubjectCatalog(RXCT_SUBJECTS),
    }));
    let results;
    try {
      results = await requestGeminiBatchEvidence({
        accountId,
        documents: docs,
        signal,
        onProgress: (progress) => onProgress?.({
          ...progress,
          total: prepared.length,
          waiting: waitingPreparation + queued.length,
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
        await saveResource({
          ...resource,
          organizationStatus: "queued",
          organizationRetryAt: new Date(Date.now() + Math.max(30_000, Number(result?.retryAfterMs) || 60_000)).toISOString(),
          organizationError: null,
          updatedAt: new Date().toISOString(),
        });
        continue;
      }
      const classified = classifyPrepared(resource, profile, result.evidence || {});
      await saveResource(classified);
      completedIds.add(resource.id);
      queuedIds.delete(resource.id);
      if (classified.organizationStatus === "organized") organized += 1;
      else uncertain.push(classified);
    }
    await updateBackgroundJob(accountId, job.id, {
      stage: queuedIds.size ? "queued" : "organizing",
      status: "running",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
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
      },
    });
    onProgress?.({ stage: "queued", completed: completedIds.size, total: prepared.length, waiting: waitingPreparation + queuedIds.size });
    globalThis.setTimeout?.(() => {
      organizeLibrary({
        accountId,
        profile,
        resumeJobId: job.id,
        onProgress,
        onUncertain,
      }).catch((error) => logImportFailure("library.organize.background-resume", error, { jobId: job.id }));
    }, retryDelayMs);
  }

  const refreshed = await getResources(accountId);
    const retryDocs = refreshed.filter((item) => queuedIds.has(item.id) && item.preparedIntelligence);
    if (retryDocs.length && !signal?.aborted) {
      const retryResults = await requestGeminiBatchEvidence({
        accountId,
        documents: retryDocs.map((resource) => ({
          id: resource.id,
          filename: resource.name,
          contentHash: resource.contentHash,
          existingText: resource.preparedIntelligence.textSample || "",
          pages: resource.preparedIntelligence.pages,
          subjects: buildSubjectCatalog(RXCT_SUBJECTS),
        })),
        signal,
        onProgress: (progress) => onProgress?.({ ...progress, total: prepared.length, waiting: waitingPreparation }),
      }).catch((error) => {
        if (error?.name === "AbortError") throw error;
        return new Map();
      });
      for (const resource of retryDocs) {
        const result = retryResults.get(resource.id);
        if (!result || result.status === "queued" || result.status === "failed") continue;
        const classified = classifyPrepared(resource, profile, result.evidence || {});
        await saveResource(classified);
        queuedIds.delete(resource.id);
        if (classified.organizationStatus === "organized") organized += 1;
        else uncertain.push(classified);
      }
    }
  }

  const refreshed = await getResources(accountId);
  uncertain = refreshed.filter((item) =>
    prepared.some((candidate) => candidate.id === item.id) &&
    item.organizationStatus === "needs-assignment" &&
    item.assignmentStatus !== "skipped",
  );
  if (queuedIds.size) {
    await updateBackgroundJob(accountId, job.id, {
      status: "running",
      stage: "queued",
      processedItems: completedIds.size,
      checkpoint: {
        resourceIds: prepared.map((item) => item.id),
        completedIds: [...completedIds],
        queuedIds: [...queuedIds],
        retryAfter: new Date(Date.now() + 60_000).toISOString(),
      },
    });
  } else {
    await completeBackgroundJob(accountId, job.id, {
      processedItems: completedIds.size,
      checkpoint: { resourceIds: prepared.map((item) => item.id), completedIds: [...completedIds], queuedIds: [] },
    });
  }
  onUncertain?.(uncertain);
  logImportEvent("library.organize.complete", { organized, uncertain: uncertain.length, queued: queuedIds.size, waitingPreparation, jobId: job.id });
  return {
    consentRequired: false,
    organized,
    uncertain,
    waiting: waitingPreparation + queuedIds.size,
    queuedIds: [...queuedIds],
    jobId: job.id,
  };
}

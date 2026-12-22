/**
 * Unified document-processing state.
 *
 * The legacy status fields are kept for export/backward compatibility while
 * this field becomes the source of truth for workflow state. Only organized
 * and confirmed non-pharmaceutical results are terminal. An uncertain
 * document remains active so a later retry cannot silently abandon it.
 */
export const DOCUMENT_PIPELINE_STAGES = Object.freeze({
  SAVED: "saved",
  PROFILED: "profiled",
  SCORED: "scored",
  READING: "reading",
  RESCORED: "rescored",
  ESCALATED: "escalated",
  ORGANIZED: "organized",
  UNORGANIZED: "unorganized",
});

const STAGES = new Set(Object.values(DOCUMENT_PIPELINE_STAGES));
const TERMINAL_STAGES = new Set([
  DOCUMENT_PIPELINE_STAGES.ORGANIZED,
]);

export const PIPELINE_DEADLINES_MS = Object.freeze({
  saved: 30 * 60_000,
  profiled: 30 * 60_000,
  scored: 10 * 60_000,
  reading: 10 * 60_000,
  rescored: 10 * 60_000,
  escalated: 15 * 60_000,
});

export function isPipelineStage(value) {
  return STAGES.has(String(value || ""));
}

export function isTerminalPipelineStage(value) {
  return TERMINAL_STAGES.has(String(value || ""));
}

/**
 * Infer a stage for records created before pipelineStage existed. An old
 * unorganized record that has not completed pass 2 still needs processing;
 * an old unorganized record with pass2Completed is already terminal review.
 */
export function getPipelineStage(resource = {}) {
  if (isPipelineStage(resource.pipelineStage)) return resource.pipelineStage;
  if (resource.organizationStatus === "organized" || resource.organizationStatus === "not-pharmaceutical") {
    return DOCUMENT_PIPELINE_STAGES.ORGANIZED;
  }
  if (["manual", "learned"].includes(resource.assignmentStatus) ||
      (resource.assignmentStatus === "skipped" && resource.pass2Completed)) {
    return DOCUMENT_PIPELINE_STAGES.UNORGANIZED;
  }
  if (resource.organizationStatus === "queued" || resource.pass2GeminiEscalated === false) {
    return DOCUMENT_PIPELINE_STAGES.ESCALATED;
  }
  if (resource.pass2Completed === false || resource.organizationStatus === "unorganized") {
    return DOCUMENT_PIPELINE_STAGES.SCORED;
  }
  if (resource.glimpseStatus === "ready" || resource.glimpse) {
    return DOCUMENT_PIPELINE_STAGES.PROFILED;
  }
  return DOCUMENT_PIPELINE_STAGES.SAVED;
}

export function setPipelineStage(resource, stage, metadata = {}) {
  if (!isPipelineStage(stage)) throw new Error(`Invalid document pipeline stage: ${stage}`);
  return {
    ...resource,
    pipelineStage: stage,
    pipelineUpdatedAt: new Date().toISOString(),
    ...metadata,
  };
}

export function isPipelineWorkItem(resource = {}) {
  // A deliberate manual/skip decision is the only allowed student-side exit
  // from the automatic queue. Automatic uncertainty must remain resumable.
  if (resource.assignmentStatus === "manual" ||
      (resource.assignmentStatus === "skipped" && resource.pass2Completed)) return false;
  return !isTerminalPipelineStage(getPipelineStage(resource));
}

export function isPipelineExpired(resource = {}, now = Date.now()) {
  const stage = getPipelineStage(resource);
  const deadline = PIPELINE_DEADLINES_MS[stage];
  const updatedAt = Date.parse(resource.pipelineUpdatedAt || resource.updatedAt || "");
  return Boolean(deadline && Number.isFinite(updatedAt) && now - updatedAt >= deadline);
}

export function expirePipelineResource(resource, now = Date.now()) {
  return setPipelineStage({
    ...resource,
    organizationStatus: "queued",
    assignmentStatus: "unassigned",
    recognitionStatus: "unorganized",
    needsUserReview: true,
    pass2Completed: false,
    organizationRetryAt: null,
    pipelineReason: "processing-timeout-retryable",
    processingError: "This document needs another evidence pass; it remains queued for automatic retry.",
    updatedAt: new Date(now).toISOString(),
  }, DOCUMENT_PIPELINE_STAGES.ESCALATED);
}

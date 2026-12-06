// Aim to finish within five minutes. Stop starting new remote requests at the
// target and give local processing one additional minute before checkpointing
// the remaining documents for durable retry.
export const ORGANIZATION_CLASSIFIER_VERSION = "rxct-organizer-2026-12-06-evidence-pipeline-v4";
export const ORGANIZE_TARGET_MS = 300_000;
export const ORGANIZE_MAX_MS = 360_000;
export const LAST_REQUEST_START_MS = ORGANIZE_TARGET_MS;
import { SILENT_PLACEMENT_THRESHOLD } from "../../supabase/functions/_shared/documentClassificationCache.js";
import { getSubjectById, getSubjectForCourse } from "../data/rxctSubjects.js";
import { OAU_PHARMD_COURSES } from "../data/oauPharmdCourses.js";
export { SILENT_PLACEMENT_THRESHOLD };
export const ORGANIZE_PROGRESS_INTERVAL_MS = 250;
export const ORGANIZE_DOCUMENT_WATCHDOG_MS = 20_000;
export const ORGANIZE_MAX_AUTOPREP_BYTES = 80 * 1024 * 1024;
export const ORGANIZE_PASS2_GEMINI_PAGES = 4;
export const ORGANIZE_GEMINI_CHUNK_SIZE = 4;

export function getForegroundElapsed(startedAt, pausedDuration = 0, now = Date.now()) {
  return Math.max(0, now - startedAt - Math.max(0, pausedDuration));
}

export function canStartGeminiRequest(startedAt, pausedDuration = 0, now = Date.now()) {
  return getForegroundElapsed(startedAt, pausedDuration, now) < LAST_REQUEST_START_MS;
}

export function hasOrganizeBudget(startedAt, pausedDuration = 0, now = Date.now()) {
  return getForegroundElapsed(startedAt, pausedDuration, now) < ORGANIZE_MAX_MS;
}

export function rankPass2Candidates(resources = []) {
  return [...resources].sort((a, b) => {
    const aConfidence = Number(a.confidence) || 0;
    const bConfidence = Number(b.confidence) || 0;
    const aNoEvidence = aConfidence <= 0 || a.noUsableEvidence === true;
    const bNoEvidence = bConfidence <= 0 || b.noUsableEvidence === true;
    if (aNoEvidence !== bNoEvidence) return aNoEvidence ? 1 : -1;
    return bConfidence - aConfidence;
  });
}

export function canSilentlyPlace(confidence) {
  return Number(confidence) >= SILENT_PLACEMENT_THRESHOLD;
}

export function getResumedForegroundElapsed(persistedElapsedMs = 0, resumedAt = Date.now(), now = Date.now()) {
  return Math.max(0, Number(persistedElapsedMs) || 0) + Math.max(0, now - resumedAt);
}

export function hasOrganizationPlacement(resource = {}) {
  if (resource.subjectId && resource.subject && getSubjectById(resource.subjectId)) return true;
  const legacyCourse = resource.course || OAU_PHARMD_COURSES.find((course) => course.id === resource.courseId);
  return Boolean(getSubjectForCourse(legacyCourse));
}

export function isPass2Candidate(resource = {}) {
  return ["unorganized", "needs-assignment", "queued"].includes(resource.organizationStatus) &&
    !["manual", "learned", "skipped"].includes(resource.assignmentStatus) &&
    !hasOrganizationPlacement(resource);
}

export function restoreOrganizeCheckpoint(checkpoint = {}, eligibleIds = [], retryIds = []) {
  const eligible = new Set(eligibleIds);
  const retry = new Set(retryIds);
  return {
    // A checkpoint is only authoritative for documents that no longer need
    // assignment. Stale "completed" entries must never suppress an unassigned file.
    completedIds: new Set((checkpoint.completedIds || []).filter((id) => eligible.has(id) && !retry.has(id))),
    queuedIds: new Set((checkpoint.queuedIds || []).filter((id) => eligible.has(id))),
    foregroundElapsedMs: Math.max(0, Number(checkpoint.foregroundElapsedMs) || 0),
  };
}

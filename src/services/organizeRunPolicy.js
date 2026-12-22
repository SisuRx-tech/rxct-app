// Five minutes is the working target for new remote requests. Local extraction
// and classification are allowed to continue for slow/large libraries instead
// of abandoning documents at an arbitrary hard stop.
export const ORGANIZATION_CLASSIFIER_VERSION = "rxct-organizer-2026-12-05-real-library-v3";
export const ORGANIZE_TARGET_MS = 300_000;
// One foreground slice is capped at the working target. The job is resumable,
// so difficult OCR/visual work continues in a later slice instead of holding
// the page or publishing an incomplete snapshot forever.
export const ORGANIZE_MAX_MS = ORGANIZE_TARGET_MS;
export const LAST_REQUEST_START_MS = ORGANIZE_TARGET_MS;
import { SILENT_PLACEMENT_THRESHOLD } from "../../supabase/functions/_shared/documentClassificationCache.js";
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

export function restoreOrganizeCheckpoint(checkpoint = {}, eligibleIds = []) {
  const eligible = new Set(eligibleIds);
  return {
    completedIds: new Set((checkpoint.completedIds || []).filter((id) => eligible.has(id))),
    queuedIds: new Set((checkpoint.queuedIds || []).filter((id) => eligible.has(id))),
    foregroundElapsedMs: Math.max(0, Number(checkpoint.foregroundElapsedMs) || 0),
  };
}

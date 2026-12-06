import test from "node:test";
import assert from "node:assert/strict";
import {
  ORGANIZE_MAX_MS,
  LAST_REQUEST_START_MS,
  getForegroundElapsed,
  getResumedForegroundElapsed,
  restoreOrganizeCheckpoint,
  hasOrganizationPlacement,
  isPass2Candidate,
  canStartGeminiRequest,
  hasOrganizeBudget,
  rankPass2Candidates,
  canSilentlyPlace,
} from "./organizeRunPolicy.js";

test("foreground accounting preserves a five-minute target and six-minute soft maximum", () => {
  assert.equal(getForegroundElapsed(1_000, 20_000, 61_000), 40_000);
  assert.equal(hasOrganizeBudget(1_000, 20_000, 181_000), true);
  assert.equal(hasOrganizeBudget(1_000, 20_000, 381_000), false);
  assert.equal(ORGANIZE_MAX_MS, 360_000);
});

test("Gemini requests stop starting after the five-minute target", () => {
  assert.equal(canStartGeminiRequest(0, 0, 75_000), true);
  assert.equal(canStartGeminiRequest(0, 0, 299_999), true);
  assert.equal(canStartGeminiRequest(0, 0, 300_000), false);
  assert.equal(LAST_REQUEST_START_MS, 300_000);
});

test("Pass 2 sorts nearest uncertain candidates first and no-evidence last", () => {
  const ranked = rankPass2Candidates([
    { id: "none", confidence: 0 },
    { id: "far", confidence: 22 },
    { id: "near", confidence: 84 },
    { id: "middle", confidence: 63 },
  ]);
  assert.deepEqual(ranked.map((item) => item.id), ["near", "middle", "far", "none"]);
});

test("silent placement uses the calibrated 90-point threshold", () => {
  assert.equal(canSilentlyPlace(89.99), false);
  assert.equal(canSilentlyPlace(90), true);
  assert.equal(canSilentlyPlace(100), true);
});

test("interruption recovery restores the saved foreground budget without counting paused time", () => {
  const checkpoint = { foregroundElapsedMs: 31_000, completedIds: ["a", "b"], queuedIds: ["c"] };
  const resumedAt = 100_000;
  assert.equal(getResumedForegroundElapsed(checkpoint.foregroundElapsedMs, resumedAt, 109_000), 40_000);
  assert.equal(getResumedForegroundElapsed(checkpoint.foregroundElapsedMs, resumedAt, 159_000), 90_000);
  assert.deepEqual(checkpoint.completedIds, ["a", "b"]);
  assert.deepEqual(checkpoint.queuedIds, ["c"]);
});

test("interruption recovery restores completed, queued and cumulative time from IndexedDB checkpoint", () => {
  const restored = restoreOrganizeCheckpoint({
    completedIds: ["doc-a", "doc-b"],
    queuedIds: ["doc-c", "removed-doc"],
    foregroundElapsedMs: 42_000,
  }, ["doc-a", "doc-b", "doc-c", "doc-d"]);
  assert.deepEqual([...restored.completedIds], ["doc-a", "doc-b"]);
  assert.deepEqual([...restored.queuedIds], ["doc-c"]);
  assert.equal(getResumedForegroundElapsed(restored.foregroundElapsedMs, 200_000, 205_000), 47_000);
});

test("stale completed checkpoint entries cannot suppress documents that still need assignment", () => {
  const restored = restoreOrganizeCheckpoint({
    completedIds: ["unassigned-a", "already-placed", "unassigned-b"],
    queuedIds: ["unassigned-b"],
    foregroundElapsedMs: 12_000,
  }, ["unassigned-a", "already-placed", "unassigned-b"], ["unassigned-a", "unassigned-b"]);
  assert.deepEqual([...restored.completedIds], ["already-placed"]);
  assert.deepEqual([...restored.queuedIds], ["unassigned-b"]);
});

test("placement detection requires a canonical subject or resolvable legacy course", () => {
  assert.equal(hasOrganizationPlacement({ subjectId: "pharmaceutics", subject: "Pharmaceutics" }), true);
  assert.equal(hasOrganizationPlacement({ subjectId: "pharmacy-practice", subject: "Pharmacy Practice" }), false);
  assert.equal(hasOrganizationPlacement({ courseId: "pct-201" }), true);
  assert.equal(hasOrganizationPlacement({ course: { id: "pct-201", code: "PCT 201", title: "Dispensing Practical I" } }), true);
  assert.equal(hasOrganizationPlacement({ courseId: "unknown-course-id" }), false);
  assert.equal(hasOrganizationPlacement({ subjectId: null, courseId: null }), false);
});

test("Pass 2 retries unassigned documents despite stale completion flags", () => {
  assert.equal(isPass2Candidate({
    organizationStatus: "unorganized",
    assignmentStatus: "unassigned",
    pass2Completed: true,
  }), true);
  assert.equal(isPass2Candidate({
    organizationStatus: "queued",
    assignmentStatus: "unassigned",
    pass2Completed: true,
  }), true);
  assert.equal(isPass2Candidate({
    organizationStatus: "unorganized",
    assignmentStatus: "manual",
    subjectId: "pharmaceutics",
    subject: "Pharmaceutics",
    pass2Completed: true,
  }), false);
  assert.equal(isPass2Candidate({
    organizationStatus: "unorganized",
    assignmentStatus: "assigned",
    courseId: "pct-201",
    pass2Completed: true,
  }), false);
  assert.equal(isPass2Candidate({
    organizationStatus: "unorganized",
    assignmentStatus: "assigned",
    courseId: "unknown-course-id",
    pass2Completed: true,
  }), true);
  assert.equal(isPass2Candidate({
    organizationStatus: "unorganized",
    assignmentStatus: "skipped",
  }), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  ORGANIZE_MAX_MS,
  LAST_REQUEST_START_MS,
  getForegroundElapsed,
  canStartGeminiRequest,
  hasOrganizeBudget,
  rankPass2Candidates,
  canSilentlyPlace,
} from "./organizeRunPolicy.js";

test("foreground budget excludes paused time", () => {
  assert.equal(getForegroundElapsed(1_000, 20_000, 61_000), 40_000);
  assert.equal(hasOrganizeBudget(1_000, 20_000, 111_000), false);
  assert.equal(ORGANIZE_MAX_MS, 90_000);
});

test("Gemini cannot start after the 75 second boundary", () => {
  assert.equal(canStartGeminiRequest(0, 0, LAST_REQUEST_START_MS - 1), true);
  assert.equal(canStartGeminiRequest(0, 0, LAST_REQUEST_START_MS), false);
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

test("silent placement requires at least 85 confidence", () => {
  assert.equal(canSilentlyPlace(84.99), false);
  assert.equal(canSilentlyPlace(85), true);
  assert.equal(canSilentlyPlace(100), true);
});

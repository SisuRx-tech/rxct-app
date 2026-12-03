import test from "node:test";
import assert from "node:assert/strict";
import {
  assertGeminiBatchNotTruncated,
  GEMINI_BATCH_MAX_OUTPUT_TOKENS,
} from "./geminiBatchResponse.js";

test("classification batch output budget leaves headroom for ten compact document results", () => {
  assert.equal(GEMINI_BATCH_MAX_OUTPUT_TOKENS, 3600);
});

test("accepts a complete Gemini batch response", () => {
  const candidate = { finishReason: "STOP", content: { parts: [{ text: '{"results":[]}' }] } };
  assert.equal(assertGeminiBatchNotTruncated(candidate), candidate);
});

test("rejects Gemini MAX_TOKENS responses instead of treating truncated JSON as valid", () => {
  assert.throws(
    () => assertGeminiBatchNotTruncated({ finishReason: "MAX_TOKENS" }),
    /batch response was truncated/i,
  );
});

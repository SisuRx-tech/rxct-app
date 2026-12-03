import test from "node:test";
import assert from "node:assert/strict";
import { getGeminiRetryMaxAttempts } from "./geminiBatchRetry.js";

test("busy and rate-limited slots allow four total attempts", () => {
  assert.equal(getGeminiRetryMaxAttempts("busy"), 4);
  assert.equal(getGeminiRetryMaxAttempts("rate_limited"), 4);
});

test("provider 5xx failures allow only two retries after the first request", () => {
  assert.equal(getGeminiRetryMaxAttempts("provider_error"), 3);
});

test("non-retryable errors are attempted only once", () => {
  assert.equal(getGeminiRetryMaxAttempts("request_failed"), 1);
  assert.equal(getGeminiRetryMaxAttempts(""), 1);
});

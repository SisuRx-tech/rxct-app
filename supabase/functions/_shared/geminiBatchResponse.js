export const GEMINI_BATCH_MAX_OUTPUT_TOKENS = 6000;

export function assertGeminiBatchNotTruncated(candidate = {}) {
  if (String(candidate.finishReason || "") === "MAX_TOKENS") {
    throw new Error("The document analysis batch response was truncated.");
  }
  return candidate;
}

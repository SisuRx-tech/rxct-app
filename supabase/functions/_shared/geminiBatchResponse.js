export const GEMINI_BATCH_MAX_OUTPUT_TOKENS = 6000;

export function assertGeminiBatchNotTruncated(candidate = {}) {
  if (String(candidate.finishReason || "") === "MAX_TOKENS") {
    throw new Error("The document analysis batch response was truncated.");
  }
  return candidate;
}


/** Reject nominally successful model responses that omit or duplicate a document. */
export function assertGeminiBatchComplete(parsed, expectedIds = []) {
  const expected = new Set((expectedIds || []).map((id) => String(id)));
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  const received = new Set();
  for (const item of results) {
    const id = String(item?.id || "");
    if (!id || !expected.has(id)) {
      throw new Error("The document analysis batch returned an unexpected document id.");
    }
    if (received.has(id)) {
      throw new Error("The document analysis batch returned a duplicate document result.");
    }
    received.add(id);
  }
  const missing = [...expected].filter((id) => !received.has(id));
  if (missing.length || received.size !== expected.size) {
    throw new Error(`The document analysis batch omitted ${missing.length || expected.size - received.size} document result(s).`);
  }
  return parsed;
}

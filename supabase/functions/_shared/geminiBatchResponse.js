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


/** Short, model-friendly aliases (d1, d2, ...) for long UUID document ids. */
export function buildBatchIdAliases(expectedIds = []) {
  return (expectedIds || []).map((id, index) => ({ alias: "d" + (index + 1), id: String(id) }));
}

function cleanReturnedId(value) {
  return String(value ?? "").trim().replace(/^id\s*=\s*/i, "").replace(/^["'\x60]+|["'\x60;,.]+$/g, "").trim();
}

/**
 * Resolve model-returned ids without discarding otherwise complete batches.
 * When some ids are malformed, fill only the missing ids if the response has
 * exactly one result per input and every recognized id is unique. The model
 * prompt preserves input order, so unresolved entries map to remaining inputs
 * in their returned order. Duplicate recognized ids remain duplicates and are
 * rejected by assertGeminiBatchComplete.
 */
export function normalizeBatchResultIds(parsed, aliases = []) {
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  const byReal = new Map(aliases.map((entry) => [entry.id.toLowerCase(), entry.id]));
  const byAlias = new Map(aliases.map((entry) => [entry.alias.toLowerCase(), entry.id]));
  const resolved = results.map((item) => {
    const cleaned = cleanReturnedId(item?.id).toLowerCase();
    return byReal.get(cleaned) || byAlias.get(cleaned) || null;
  });
  const recognized = resolved.filter(Boolean);
  const unresolvedIndexes = resolved
    .map((id, index) => id ? -1 : index)
    .filter((index) => index >= 0);
  const missingIds = aliases
    .map((entry) => entry.id)
    .filter((id) => !recognized.includes(id));
  const recognizedAreInInputOrder = resolved.every((id, index) =>
    !id || id === aliases[index]?.id,
  );
  const canRecoverByPosition = results.length === aliases.length &&
    unresolvedIndexes.length === missingIds.length &&
    new Set(recognized).size === recognized.length &&
    recognizedAreInInputOrder;
  const recovered = [...resolved];
  if (canRecoverByPosition) {
    unresolvedIndexes.forEach((index, offset) => {
      recovered[index] = missingIds[offset];
    });
  }
  return {
    ...parsed,
    results: results.map((item, index) => ({
      ...item,
      id: recovered[index] || String(item?.id ?? ""),
    })),
  };
}

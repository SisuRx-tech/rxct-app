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
 * Map ids returned by the model back to the real document ids. Resolution order: real id,
 * alias. Position is a last resort used only when NO id resolved at all and the count
 * matches. Duplicates/omissions are still rejected by assertGeminiBatchComplete afterwards.
 */
export function normalizeBatchResultIds(parsed, aliases = []) {
  const results = Array.isArray(parsed?.results) ? parsed.results : [];
  const byReal = new Map(aliases.map((entry) => [entry.id.toLowerCase(), entry.id]));
  const byAlias = new Map(aliases.map((entry) => [entry.alias.toLowerCase(), entry.id]));
  const resolved = results.map((item) => {
    const cleaned = cleanReturnedId(item?.id).toLowerCase();
    return byReal.get(cleaned) || byAlias.get(cleaned) || null;
  });
  const nothingResolved = resolved.every((id) => !id);
  const usePosition = nothingResolved && results.length === aliases.length;
  return {
    ...parsed,
    results: results.map((item, index) => ({
      ...item,
      id: usePosition ? aliases[index].id : resolved[index] || String(item?.id ?? ""),
    })),
  };
}

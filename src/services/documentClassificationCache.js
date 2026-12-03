export function isValidContentHash(value) {
  return /^[a-f0-9]{64}$/.test(String(value || "").toLowerCase());
}

export function buildClassificationCacheVersion(promptVersion, subjectVersion) {
  return `${String(promptVersion || "").trim()}-${String(subjectVersion || "").trim()}`;
}

export function sanitizeClassificationForCache(value = {}) {
  return {
    documentType: String(value.documentType || "uncertain").slice(0, 40),
    subjectCandidates: (Array.isArray(value.subjectCandidates) ? value.subjectCandidates : []).slice(0, 3).map((candidate) => ({
      subjectId: String(candidate.subjectId || candidate.id || "").slice(0, 100),
      name: String(candidate.name || "").slice(0, 100),
      confidence: Math.max(0, Math.min(100, Number(candidate.confidence) || 0)),
    })),
    titles: (Array.isArray(value.titles) ? value.titles : []).slice(0, 3).map((item) => String(item).slice(0, 100)),
    topics: (Array.isArray(value.topics) ? value.topics : []).slice(0, 5).map((item) => String(item).slice(0, 80)),
    courseCodes: (Array.isArray(value.courseCodes) ? value.courseCodes : []).slice(0, 5).map((item) => String(item).slice(0, 30)),
    isQuestionHeavy: value.isQuestionHeavy === true,
    isHandwritten: value.isHandwritten === true,
    confidence: Math.max(0, Math.min(100, Number(value.confidence) || 0)),
    summary: String(value.summary || value.evidence || "").slice(0, 300),
  };
}

export function partitionClassificationCache(documents = [], cacheRows = []) {
  const cache = new Map((cacheRows || []).map((row) => [String(row.content_hash || "").toLowerCase(), row]));
  const hits = [];
  const misses = [];
  for (const document of documents || []) {
    const hash = String(document.content_hash || "").toLowerCase();
    const row = isValidContentHash(hash) ? cache.get(hash) : null;
    if (row) hits.push({ document, row });
    else misses.push(document);
  }
  return { hits, misses };
}

export function buildClassificationCacheRows(results = [], documents = [], cacheVersion = "", model = "") {
  const byId = new Map((documents || []).map((document) => [String(document.id), document]));
  return (results || []).flatMap((result) => {
    const document = byId.get(String(result.id));
    const hash = String(document?.content_hash || "").toLowerCase();
    if (!isValidContentHash(hash)) return [];
    return [{
      content_hash: hash,
      cache_version: cacheVersion,
      classification: sanitizeClassificationForCache(result.evidence || {}),
      model: String(result.model || model || "unknown").slice(0, 100),
    }];
  });
}

// Mirrors PostgreSQL's unique-key upsert semantics for deterministic
// concurrency tests; the migration uses INSERT ... ON CONFLICT on the same key.
export async function applyConcurrentCacheWrites(store, rows) {
  await Promise.all((rows || []).map(async (row) => {
    await Promise.resolve();
    store.set(`${row.content_hash}:${row.cache_version}`, row);
  }));
  return store;
}

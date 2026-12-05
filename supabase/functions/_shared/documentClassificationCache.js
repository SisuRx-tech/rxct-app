export const SILENT_PLACEMENT_THRESHOLD = 90;
export const CLASSIFICATION_CACHE_THRESHOLD = SILENT_PLACEMENT_THRESHOLD;

export function isValidContentHash(value) {
  return /^[a-f0-9]{64}$/.test(String(value || "").toLowerCase());
}

export function buildClassificationCacheVersion(promptVersion, subjectVersion, passLevel = "pass1") {
  const level = String(passLevel || "pass1").toLowerCase() === "pass2" ? "pass2" : "pass1";
  return `${String(promptVersion || "").trim()}-${String(subjectVersion || "").trim()}-${level}`;
}

export function sanitizeClassificationForCache(value = {}) {
  return {
    documentType: String(value.documentType || "uncertain").slice(0, 40),
    pharmaceuticalRelevance: ["pharmaceutical", "non-pharmaceutical", "uncertain"].includes(String(value.pharmaceuticalRelevance || "").toLowerCase())
      ? String(value.pharmaceuticalRelevance).toLowerCase()
      : "uncertain",
    pharmaceuticalRelevanceConfidence: Math.max(0, Math.min(100, Number(value.pharmaceuticalRelevanceConfidence) || 0)),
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

export function isCacheableClassification(value = {}) {
  const classification = sanitizeClassificationForCache(value);
  return classification.documentType !== "uncertain" &&
    classification.confidence >= CLASSIFICATION_CACHE_THRESHOLD;
}

export function partitionClassificationCache(documents = [], cacheRows = [], cacheVersion = "") {
  const scopedRows = cacheVersion
    ? (cacheRows || []).filter((row) => row.cache_version === cacheVersion)
    : (cacheRows || []);
  const cache = new Map(scopedRows.map((row) => [String(row.content_hash || "").toLowerCase(), row]));
  const hits = [];
  const misses = [];
  for (const document of documents || []) {
    const hash = String(document.content_hash || "").toLowerCase();
    const row = isValidContentHash(hash) ? cache.get(hash) : null;
    if (row && isCacheableClassification(row.classification)) hits.push({ document, row });
    else misses.push(document);
  }
  return { hits, misses };
}

export function buildClassificationCacheRows(results = [], documents = [], cacheVersion = "", model = "") {
  const byId = new Map((documents || []).map((document) => [String(document.id), document]));
  return (results || []).flatMap((result) => {
    const document = byId.get(String(result.id));
    const hash = String(document?.content_hash || "").toLowerCase();
    const classification = sanitizeClassificationForCache(result.evidence || {});
    if (!isValidContentHash(hash) || result.status !== "completed" || !isCacheableClassification(classification)) return [];
    return [{
      content_hash: hash,
      cache_version: cacheVersion,
      classification,
      model: String(result.model || model || "unknown").slice(0, 100),
    }];
  });
}

export async function applyConcurrentCacheWrites(store, rows) {
  await Promise.all((rows || []).map(async (row) => {
    await Promise.resolve();
    store.set(`${row.content_hash}:${row.cache_version}`, row);
  }));
  return store;
}

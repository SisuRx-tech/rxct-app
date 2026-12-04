import test from "node:test";
import assert from "node:assert/strict";
import {
  buildClassificationCacheVersion,
  sanitizeClassificationForCache,
  isCacheableClassification,
  partitionClassificationCache,
  buildClassificationCacheRows,
  applyConcurrentCacheWrites,
} from "./documentClassificationCache.js";

const hashA = "a".repeat(64);
const hashB = "b".repeat(64);

test("classification cache returns a hit without making it a miss", () => {
  const split = partitionClassificationCache(
    [{ id: "a", content_hash: hashA }],
    [{ content_hash: hashA, classification: { documentType: "lecture-notes", confidence: 92 }, model: "flash" }],
  );
  assert.equal(split.hits.length, 1);
  assert.equal(split.misses.length, 0);
});

test("classification cache leaves absent hashes as misses", () => {
  const split = partitionClassificationCache([{ id: "b", content_hash: hashB }], []);
  assert.equal(split.hits.length, 0);
  assert.equal(split.misses[0].id, "b");
});

test("mixed batches separate cached hits from Gemini misses", () => {
  const split = partitionClassificationCache(
    [{ id: "a", content_hash: hashA }, { id: "b", content_hash: hashB }],
    [{ content_hash: hashA, classification: { documentType: "lecture-notes", confidence: 90 }, model: "flash" }],
  );
  assert.deepEqual(split.hits.map((entry) => entry.document.id), ["a"]);
  assert.deepEqual(split.misses.map((entry) => entry.id), ["b"]);
});

test("prompt or subject-list version changes invalidate cache keys", () => {
  assert.notEqual(buildClassificationCacheVersion("prompt-v1", "subjects-a"), buildClassificationCacheVersion("prompt-v2", "subjects-a"));
  assert.notEqual(buildClassificationCacheVersion("prompt-v1", "subjects-a"), buildClassificationCacheVersion("prompt-v1", "subjects-b"));
});

test("cache rows contain classification metadata only", () => {
  const rows = buildClassificationCacheRows([{
    id: "a",
    status: "completed",
    model: "flash",
    evidence: { documentType: "lecture-notes", confidence: 91, titles: ["Title"], summary: "Evidence", text: "must not persist" },
  }], [{ id: "a", content_hash: hashA, filename: "private.pdf", account_id: "private-user", pages: ["image"] }], "v1", "flash");
  assert.equal(rows.length, 1);
  assert.equal("filename" in rows[0], false);
  assert.equal("account_id" in rows[0], false);
  assert.equal("text" in rows[0].classification, false);
  assert.equal("pages" in rows[0].classification, false);
  assert.equal(rows[0].classification.summary, "Evidence");
});

test("concurrent writes to the same hash and version preserve one unique cache row", async () => {
  const store = new Map();
  await applyConcurrentCacheWrites(store, [
    { content_hash: hashA, cache_version: "v1", classification: { confidence: 82 }, model: "flash" },
    { content_hash: hashA, cache_version: "v1", classification: { confidence: 86 }, model: "flash" },
  ]);
  assert.equal(store.size, 1);
  assert.equal(store.get(`${hashA}:v1`).classification.confidence, 86);
});

test("classification sanitizer drops fields outside the cache contract", () => {
  const safe = sanitizeClassificationForCache({ titles: ["x"], text: "private transcript", filename: "private.pdf" });
  assert.equal("text" in safe, false);
  assert.equal("filename" in safe, false);
});

test("low-confidence and uncertain results are never cached", () => {
  const documents = [{ id: "low", content_hash: hashA }, { id: "uncertain", content_hash: hashB }];
  const rows = buildClassificationCacheRows([
    { id: "low", status: "completed", evidence: { documentType: "lecture-notes", confidence: 79 } },
    { id: "uncertain", status: "completed", evidence: { documentType: "uncertain", confidence: 99 } },
  ], documents, "v1", "flash");
  assert.equal(rows.length, 0);
  assert.equal(isCacheableClassification({ documentType: "lecture-notes", confidence: 79 }), false);
  const staleLowConfidenceHit = partitionClassificationCache(
    [{ id: "low", content_hash: hashA }],
    [{ content_hash: hashA, cache_version: "v1", classification: { documentType: "lecture-notes", confidence: 84 } }],
    "v1",
  );
  assert.equal(staleLowConfidenceHit.hits.length, 0);
  assert.equal(staleLowConfidenceHit.misses[0].id, "low");
});

test("Pass 2 escalation bypasses a Pass 1 cache entry", () => {
  const pass1 = buildClassificationCacheVersion("prompt-v1", "subjects-v1", "pass1");
  const pass2 = buildClassificationCacheVersion("prompt-v1", "subjects-v1", "pass2");
  assert.notEqual(pass1, pass2);
  const rows = [{ content_hash: hashA, cache_version: pass1, classification: { documentType: "lecture-notes", confidence: 95 } }];
  const pass1Split = partitionClassificationCache([{ id: "doc", content_hash: hashA }], rows, pass1);
  const pass2Split = partitionClassificationCache([{ id: "doc", content_hash: hashA }], rows, pass2);
  assert.equal(pass1Split.hits.length, 1);
  assert.equal(pass2Split.hits.length, 0);
  assert.equal(pass2Split.misses.length, 1);
});

test("a confident shared classification can be served to a second user", () => {
  const rows = buildClassificationCacheRows([{
    id: "first-user-doc",
    status: "completed",
    model: "flash",
    evidence: { documentType: "lecture-notes", confidence: 91, titles: ["Cell structure"] },
  }], [{ id: "first-user-doc", content_hash: hashA }], "v1", "flash");
  const secondUser = partitionClassificationCache(
    [{ id: "second-user-doc", content_hash: hashA }],
    rows,
  );
  assert.equal(rows.length, 1);
  assert.equal(secondUser.hits.length, 1);
  assert.equal(secondUser.hits[0].document.id, "second-user-doc");
});

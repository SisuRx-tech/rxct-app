import test from "node:test";
import assert from "node:assert/strict";
import {
  assertGeminiBatchComplete,
  buildBatchIdAliases,
  normalizeBatchResultIds,
} from "./geminiBatchResponse.js";

test("accepts a complete one-result-per-document batch", () => {
  const parsed = { results: [{ id: "a" }, { id: "b" }] };
  assert.equal(assertGeminiBatchComplete(parsed, ["a", "b"]), parsed);
});

test("rejects a successful-looking batch that omitted a document", () => {
  assert.throws(
    () => assertGeminiBatchComplete({ results: [{ id: "a" }] }, ["a", "b"]),
    /omitted 1 document result/,
  );
});

test("rejects duplicate and unexpected document ids", () => {
  assert.throws(
    () => assertGeminiBatchComplete({ results: [{ id: "a" }, { id: "a" }] }, ["a", "b"]),
    /duplicate document result/,
  );
  assert.throws(
    () => assertGeminiBatchComplete({ results: [{ id: "a" }, { id: "c" }] }, ["a", "b"]),
    /unexpected document id/,
  );
});

test("recovers partially malformed ids while preserving recognized ids", () => {
  const aliases = buildBatchIdAliases(["doc-a", "doc-b", "doc-c"]);
  const normalized = normalizeBatchResultIds({
    results: [
      { id: "d1", title: "A" },
      { id: "unexpected-model-id", title: "B" },
      { id: "doc-c", title: "C" },
    ],
  }, aliases);
  assert.deepEqual(normalized.results.map((item) => item.id), ["doc-a", "doc-b", "doc-c"]);
  assert.equal(assertGeminiBatchComplete(normalized, ["doc-a", "doc-b", "doc-c"]), normalized);
});

test("does not repair duplicate recognized ids or incomplete batches", () => {
  const aliases = buildBatchIdAliases(["doc-a", "doc-b"]);
  const duplicate = normalizeBatchResultIds({
    results: [{ id: "d1" }, { id: "d1" }],
  }, aliases);
  assert.deepEqual(duplicate.results.map((item) => item.id), ["doc-a", "doc-a"]);
  assert.throws(() => assertGeminiBatchComplete(duplicate, ["doc-a", "doc-b"]), /duplicate/i);

  const incomplete = normalizeBatchResultIds({
    results: [{ id: "unexpected-model-id" }],
  }, aliases);
  assert.equal(incomplete.results[0].id, "unexpected-model-id");
  assert.throws(() => assertGeminiBatchComplete(incomplete, ["doc-a", "doc-b"]), /unexpected|omitted/i);

  const reordered = normalizeBatchResultIds({
    results: [{ id: "d2" }, { id: "unexpected-model-id" }],
  }, aliases);
  assert.deepEqual(reordered.results.map((item) => item.id), ["doc-b", "unexpected-model-id"]);
  assert.throws(() => assertGeminiBatchComplete(reordered, ["doc-a", "doc-b"]), /unexpected|omitted/i);
});

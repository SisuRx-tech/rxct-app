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

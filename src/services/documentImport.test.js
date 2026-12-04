import test from "node:test";
import assert from "node:assert/strict";
import { MAX_IMPORT_FILES, validateImportBatchSize } from "./importLimits.js";

test("does not impose a document-count limit on import batches", () => {
  assert.equal(MAX_IMPORT_FILES, Number.POSITIVE_INFINITY);
  assert.equal(validateImportBatchSize(Array.from({ length: 100 })), true);
  assert.equal(validateImportBatchSize([]), true);
});

test("rejects malformed import batches", () => {
  assert.throws(() => validateImportBatchSize(null), /list of documents/);
});

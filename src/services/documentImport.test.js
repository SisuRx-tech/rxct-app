import test from "node:test";
import assert from "node:assert/strict";
import { MAX_IMPORT_FILES, validateImportBatchSize } from "./importLimits.js";

test("accepts an import batch at the maximum size", () => {
  assert.equal(validateImportBatchSize(Array.from({ length: MAX_IMPORT_FILES })), true);
});

test("rejects an import batch larger than the maximum", () => {
  assert.throws(
    () => validateImportBatchSize(Array.from({ length: MAX_IMPORT_FILES + 1 })),
    /up to 20 documents at a time/,
  );
});

import test from "node:test";
import assert from "node:assert/strict";
import { SILENT_PLACEMENT_THRESHOLD, isCacheableClassification } from "./documentClassificationCache.js";

test("silent placement and shared cache use the calibrated 80-point threshold", () => {
  assert.equal(SILENT_PLACEMENT_THRESHOLD, 80);
  assert.equal(isCacheableClassification({ documentType: "lecture-notes", confidence: 79.99 }), false);
  assert.equal(isCacheableClassification({ documentType: "lecture-notes", confidence: 80 }), true);
  assert.equal(isCacheableClassification({ documentType: "uncertain", confidence: 99 }), false);
});

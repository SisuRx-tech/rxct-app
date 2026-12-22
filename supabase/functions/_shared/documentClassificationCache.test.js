import test from "node:test";
import assert from "node:assert/strict";
import { SILENT_PLACEMENT_THRESHOLD, isCacheableClassification } from "./documentClassificationCache.js";

test("silent placement and shared cache use the calibrated 90-point threshold", () => {
  assert.equal(SILENT_PLACEMENT_THRESHOLD, 90);
  assert.equal(isCacheableClassification({ documentType: "lecture-notes", confidence: 89.99 }), false);
  assert.equal(isCacheableClassification({ documentType: "lecture-notes", confidence: 90 }), true);
  assert.equal(isCacheableClassification({ documentType: "uncertain", confidence: 99 }), false);
});

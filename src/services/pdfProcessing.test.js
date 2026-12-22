import assert from "node:assert/strict";
import test from "node:test";
import {
  getPdfPageSample,
  MAX_EXTRACTED_PAGES,
} from "./pdfProcessing.js";

test("PDF page sampling is bounded and includes useful document anchors", () => {
  const pages = getPdfPageSample(240);
  assert.ok(pages.length <= MAX_EXTRACTED_PAGES);
  assert.equal(pages[0], 1);
  assert.ok(pages.includes(4));
  assert.equal(pages.at(-1), 240);
  assert.equal(new Set(pages).size, pages.length);
});

test("PDF page sampling handles short and invalid documents", () => {
  assert.deepEqual(getPdfPageSample(0), []);
  assert.deepEqual(getPdfPageSample(2), [1, 2]);
  assert.deepEqual(getPdfPageSample("not-a-page-count"), []);
});

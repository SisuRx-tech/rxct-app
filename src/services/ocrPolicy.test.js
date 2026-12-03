import test from "node:test";
import assert from "node:assert/strict";
import {
  HANDWRITING_SUPPORT,
  getOcrConfidence,
  getOcrEvidencePolicy,
  mergeReliableOcrText,
  selectOcrPages,
} from "./ocrPolicy.js";

test("does not OCR ordinary selectable PDFs", () => {
  const result = selectOcrPages({
    text: "A sufficiently long page of selectable academic text ".repeat(8),
    sampledPages: [1, 2, 3],
    pageTextLengths: { 1: 400, 2: 350, 3: 280 },
  });
  assert.equal(result.needsFallback, false);
  assert.deepEqual(result.pages, []);
});

test("selects sparse pages for scanned or image-heavy PDFs", () => {
  const result = selectOcrPages({
    text: "[PDF_PAGE 1]\nTitle",
    sampledPages: [1, 2, 3],
    pageTextLengths: { 1: 30, 2: 0, 3: 10 },
  });
  assert.equal(result.needsFallback, true);
  assert.deepEqual(result.pages, [1, 2, 3]);
});

test("falls back to sampled pages when OCR is needed but no page is individually sparse", () => {
  const result = selectOcrPages({
    text: "Short title",
    sampledPages: [1, 2],
    pageTextLengths: { 1: 100, 2: 100 },
  });

  assert.equal(result.needsFallback, true);
  assert.deepEqual(result.pages, [1, 2]);
});

test("bounds scanned-PDF visual analysis to the first and middle pages", () => {
  const result = selectOcrPages({
    text: "",
    sampledPages: [1, 2, 3, 4, 5, 8, 12],
    pageTextLengths: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 8: 0, 12: 0 },
    pageCount: 12,
  });

  assert.deepEqual(result.pages, [1, 6]);
});

test("merges reliable OCR without duplicating existing content", () => {
  const existing = "[PDF_PAGE 1]\nIntroduction to anatomy";
  assert.equal(mergeReliableOcrText(existing, "[OCR_PAGE 1]\nIntroduction to anatomy"), existing);
  assert.match(mergeReliableOcrText(existing, "[OCR_PAGE 2]\nHistology and tissues"), /Histology and tissues/);
});

test("keeps OCR confidence and explicitly reports handwriting limitation", () => {
  assert.equal(getOcrConfidence([{ confidence: 80 }, { confidence: 60 }]), 70);
  assert.equal(HANDWRITING_SUPPORT.supported, false);
});

test("low-confidence OCR cannot independently auto-classify a document", () => {
  const policy = getOcrEvidencePolicy({
    existingText: "",
    ocrText: "PHA 201 General Pharmacology",
    ocrPages: [{ pageNumber: 1, text: "PHA 201 General Pharmacology", confidence: 54 }],
  });

  assert.equal(policy.ocrOnly, true);
  assert.equal(policy.canAutoClassify, false);
});

test("high-confidence OCR enters the normal classification path", () => {
  const policy = getOcrEvidencePolicy({
    existingText: "",
    ocrText: "PHA 201 General Pharmacology",
    ocrPages: [{ pageNumber: 1, text: "PHA 201 General Pharmacology", confidence: 89 }],
  });

  assert.equal(policy.canAutoClassify, true);
});

test("existing selectable text keeps the normal path authoritative when OCR is weak", () => {
  const policy = getOcrEvidencePolicy({
    existingText: "PHA 201 General Pharmacology and introductory principles",
    ocrText: "garbled scan",
    ocrPages: [{ pageNumber: 2, text: "garbled scan", confidence: 46 }],
  });

  assert.equal(policy.ocrOnly, false);
  assert.equal(policy.canAutoClassify, true);
});

test("routes a sparse representative page even when the larger preflight sample is mostly text", () => {
  const result = selectOcrPages({
    text: "[PDF_PAGE 1]\nScanned title\n".repeat(1) + "[PDF_PAGE 2]\n" + "Selectable academic text ".repeat(20),
    sampledPages: [1, 2, 3, 4, 5, 10],
    pageTextLengths: { 1: 35, 2: 420, 3: 380, 4: 360, 5: 390, 10: 410 },
    pageCount: 20,
  });

  assert.equal(result.needsFallback, true);
  assert.deepEqual(result.pages, [1, 10]);
});

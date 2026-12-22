import test from "node:test";
import assert from "node:assert/strict";
import {
  pickSamplePages,
  sampleText,
  buildPdfSample,
  classifyPdfSampleKind,
  classifyOfficeSampleKind,
  ORGANIZE_SAMPLE_MAX_CHARS,
} from "./organizeSample.js";

test("short documents read every page", () => {
  assert.deepEqual(pickSamplePages(1), [1]);
  assert.deepEqual(pickSamplePages(5), [1, 2, 3, 4, 5]);
});

test("long documents sample the start and spread through the rest, capped", () => {
  const pages = pickSamplePages(400);
  assert.equal(pages.length, 12);
  assert.deepEqual(pages.slice(0, 3), [1, 2, 3]);
  assert.equal(pages.at(-1), 400);
  assert.deepEqual(pages, [...pages].sort((a, b) => a - b));
  assert.equal(new Set(pages).size, pages.length);
});

test("long text is sampled from head, middle and tail within the cap", () => {
  const text = `HEAD ${"a ".repeat(20_000)}MIDDLE ${"b ".repeat(20_000)}TAIL`;
  const sample = sampleText(text);
  assert.ok(sample.length <= ORGANIZE_SAMPLE_MAX_CHARS + 2);
  assert.ok(sample.includes("HEAD"));
  assert.ok(sample.includes("TAIL"));
});

test("a text-poor cover page does not turn a text PDF into a scan", () => {
  const body = "Mechanism of action of beta blockers and receptor antagonists in therapy. ".repeat(4);
  assert.equal(classifyPdfSampleKind(["University of Ife", body, body, body]), "text");
});

test("text concentrated on a few sampled pages stays local", () => {
  const body = "Anatomy lecture notes: anatomical terminology, body planes, organ systems, and regional anatomy. ".repeat(3);
  assert.equal(classifyPdfSampleKind([body, "", "", "", "", "", "", ""]), "text");
});

test("a scan with a tiny watermark on every page stays a scan", () => {
  const watermark = "Scanned by CamScanner";
  assert.equal(classifyPdfSampleKind(Array(8).fill(watermark)), "scanned");
});

test("empty and text-less samples are scans", () => {
  assert.equal(classifyPdfSampleKind([]), "scanned");
  assert.equal(classifyPdfSampleKind(["", "", ""]), "scanned");
  assert.equal(classifyOfficeSampleKind("   "), "scanned");
  assert.equal(classifyOfficeSampleKind("Pharmacology"), "text");
});

test("pdf samples cap each page so one dense page cannot dominate", () => {
  const sample = buildPdfSample(["x".repeat(5_000), "second page text"]);
  assert.ok(sample.includes("second page text"));
});

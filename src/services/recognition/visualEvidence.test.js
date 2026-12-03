import assert from "node:assert/strict";
import test from "node:test";
import { hasReliableVisualEvidence } from "./visualEvidence.js";

test("rejects a transcript-only batch response with no usable confidence", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "Some extracted words from the page",
    confidence: 0,
    evidence: {},
  }), false);
});

test("accepts a confident visual transcript", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "A sufficiently readable document transcript",
    confidence: 72,
    evidence: {},
  }), true);
});

test("accepts explicit past-question evidence even with modest confidence", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "",
    confidence: 0,
    evidence: { documentType: "past-question" },
  }), true);
});

test("requires confidence for ordinary structured course evidence", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "",
    confidence: 40,
    evidence: { courseCodes: ["PCT 201"] },
  }), false);
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "",
    confidence: 65,
    evidence: { courseCodes: ["PCT 201"] },
  }), true);
});

test("rejects failed results even when they contain partial text", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "failed",
    text: "partial transcript",
    confidence: 90,
    evidence: {},
  }), false);
});

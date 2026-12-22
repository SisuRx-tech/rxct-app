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

test("does not trust a lone course code without corroboration", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "",
    confidence: 90,
    evidence: { courseCodes: ["PCT 201"] },
  }), false);
});

test("accepts a course code corroborated by title and topic evidence at moderate confidence", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "",
    confidence: 38,
    evidence: {
      courseCodes: ["PCT 201"],
      titles: ["Pharmaceutics"],
      topics: ["powder flow", "particle size"],
    },
  }), true);
});

test("accepts a title corroborated by multiple distinctive topics", () => {
  assert.equal(hasReliableVisualEvidence({
    status: "completed",
    text: "",
    confidence: 42,
    evidence: {
      titles: ["Histology"],
      topics: ["epithelial tissue", "connective tissue"],
    },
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

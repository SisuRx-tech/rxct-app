import test from "node:test";
import assert from "node:assert/strict";
import { isConfirmedNonPharmaceutical } from "./documentDomainPolicy.js";

const strongUnrelatedEvidence = {
  documentType: "other",
  pharmaceuticalRelevance: "non-pharmaceutical",
  pharmaceuticalRelevanceConfidence: 100,
  confidence: 100,
  titles: ["Football fixtures"],
  topics: ["Match schedule", "Team standings"],
  courseCodes: [],
  subjectCandidates: [],
  evidence: "A sports fixture document listing teams, match venues and kickoff schedules.",
};

test("only strong, explicit unrelated evidence is excluded from pharmacy organization", () => {
  assert.equal(isConfirmedNonPharmaceutical(strongUnrelatedEvidence), true);
});

test("low confidence, incomplete evidence and pharmaceutical candidates are never excluded", () => {
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, confidence: 99 }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, confidence: 98 }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, pharmaceuticalRelevanceConfidence: 99 }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, pharmaceuticalRelevance: "uncertain" }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, pharmaceuticalRelevanceConfidence: 98 }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, topics: [] }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, evidence: "Too short" }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, subjectCandidates: [{ name: "Pharmaceutics" }] }), false);
  assert.equal(isConfirmedNonPharmaceutical({ ...strongUnrelatedEvidence, courseCodes: ["PCT 201"] }), false);
});

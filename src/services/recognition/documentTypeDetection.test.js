import assert from "node:assert/strict";
import test from "node:test";
import { detectDocumentType } from "./documentTypeDetection.js";


test("uses exam timing and section headings as supporting question-paper evidence", () => {
  const result = detectDocumentType({
    filename: "PCH 201 assessment.pdf",
    text: [
      "UNIVERSITY EXAMINATION",
      "TIME ALLOWED: 2 HOURS",
      "SECTION A",
      "Answer all questions.",
      "1. Explain the principles of acid-base chemistry.",
      "2. Describe the preparation of aromatic compounds.",
      "3. Compare electrophilic and nucleophilic substitution.",
      "4. State the factors affecting reaction rates.",
    ].join("\n"),
  });
  assert.equal(result.type, "past-question");
  assert.equal(result.evidence.examStructure, true);
});

test("detects MCQ-heavy past questions from substantive coverage", () => {
  const result = detectDocumentType({
    filename: "PCG 201 past questions.pdf",
    text: [
      "[PDF_PAGE 1] UNIVERSITY EXAMINATION\nAnswer all questions. Choose the correct answer.",
      "[PDF_PAGE 2] 1. Which plant drug contains alkaloids?\nA. Drug one\nB. Drug two\nC. Drug three\nD. Drug four",
      "[PDF_PAGE 3] 2. Which crude drug contains fixed oils?\nA. Drug one\nB. Drug two\nC. Drug three\nD. Drug four",
    ].join("\n"),
  });

  assert.equal(result.type, "past-question");
  assert.ok(result.evidence.questionCoverage >= 0.8);
});

test("detects theory-only examination questions", () => {
  const result = detectDocumentType({
    filename: "anatomy theory examination.pdf",
    text: [
      "[PDF_PAGE 1] Answer all questions.",
      "1. Explain the structure and function of the abdominal wall.",
      "2. Discuss the blood supply of the lower limb.",
      "3. Compare the anterior and posterior compartments.",
    ].join("\n"),
  });

  assert.equal(result.type, "past-question");
});

test("detects repeated numbered questions without an exam heading", () => {
  const result = detectDocumentType({
    filename: "PCT 201 2025.pdf",
    text: [
      "[PDF_PAGE 1] PCT 201",
      "1. What is the function of a disintegrant?",
      "2. Explain the difference between wet and dry granulation?",
      "3. Which factor affects tablet hardness?",
      "4. Describe the evaluation of tablets?",
      "5. State two methods of improving dissolution?",
      "6. Why are binders added to tablet formulations?",
    ].join("\n"),
  });

  assert.equal(result.type, "past-question");
});

test("keeps lecture notes with a few practice questions as course material", () => {
  const result = detectDocumentType({
    filename: "Introduction to Pharmacognosy notes.pdf",
    text: [
      "[PDF_PAGE 1] Introduction to Pharmacognosy\nLearning objectives\nDefinition and scope\nClassification of crude drugs",
      "[PDF_PAGE 2] Structure, properties and uses of medicinal plants\nCollection and storage of crude drugs",
      "[PDF_PAGE 3] Review question: define a crude drug and explain its importance.",
    ].join("\n"),
  });

  assert.equal(result.type, "course");
  assert.ok(result.evidence.questionCoverage < 0.8);
});

test("keeps textbooks containing occasional exercises as course material", () => {
  const result = detectDocumentType({
    filename: "pharmacology textbook.pdf",
    text: [
      "[PDF_PAGE 1] Chapter 1 Introduction to Pharmacology\nDefinitions and principles\nDrug-receptor interactions",
      "[PDF_PAGE 2] Mechanisms, pharmacokinetics, absorption and distribution\nClinical applications and adverse effects",
      "[PDF_PAGE 3] Exercise: explain the difference between efficacy and potency.",
    ].join("\n"),
  });

  assert.equal(result.type, "course");
});

test("does not classify mixed learning material as Past Questions", () => {
  const result = detectDocumentType({
    text: [
      "[PDF_PAGE 1] Chapter 1 Introduction\nDefinitions, structure, function and mechanisms",
      "[PDF_PAGE 2] Examination questions\n1. Explain the mechanism.\nA. One\nB. Two\nC. Three\nD. Four",
      "[PDF_PAGE 3] Chapter 2\nProperties, classification, references and learning objectives",
    ].join("\n"),
  });

  assert.equal(result.type, "course");
  assert.ok(result.evidence.questionCoverage < 0.8);
});

test("skips Past Questions detection for image-only extraction", () => {
  const result = detectDocumentType({
    filename: "scanned-exam.pdf",
    text: "[PDF_PAGE 1] 1",
  });

  assert.equal(result.type, "unsupported");
});

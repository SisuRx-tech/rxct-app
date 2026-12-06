import test from "node:test";
import assert from "node:assert/strict";
import { buildGeminiBatchSubjectPayload, buildSubjectCatalog, getSubjectProfilePrior, recognizeSubject } from "./subjectRecognition.js";


test("profile prior rewards selected courses without overriding weak document evidence", () => {
  const subject = {
    curriculumCourses: [
      { id: "PCT 201", level: 200, semester: "harmattan" },
      { id: "PCT 202", level: 200, semester: "rain" },
    ],
  };
  assert.equal(getSubjectProfilePrior(subject, { selectedCourseIds: ["PCT 201"], level: 200, semester: "harmattan" }, 0.35), 0.025);
  assert.equal(getSubjectProfilePrior(subject, { level: 200, semester: "harmattan" }, 0.35), 0.015);
  assert.equal(getSubjectProfilePrior(subject, { level: 200, semester: "rain" }, 0.35), 0.015);
  assert.equal(getSubjectProfilePrior(subject, { level: 300, semester: "harmattan" }, 0.35), 0);
  assert.equal(getSubjectProfilePrior(subject, { selectedCourseIds: ["PCT 201"], level: 200, semester: "harmattan" }, 0.19), 0);
});

test("profile context never inflates returned confidence", () => {
  const document = {
    filename: "anatomy lecture notes.pdf",
    text: "ANATOMY\nGross anatomy, body planes, musculoskeletal system, respiratory system and anatomical terminology.",
  };
  const withoutProfile = recognizeSubject(document);
  const withProfile = recognizeSubject(document, {
    level: 200,
    semester: "harmattan",
    selectedCourseIds: ["ANA 201"],
  });

  assert.equal(withProfile.best?.subjectId, withoutProfile.best?.subjectId);
  assert.equal(withProfile.confidence, withoutProfile.confidence);
  assert.equal(withProfile.highConfidence, withoutProfile.highConfidence);
});

test("selected-course context cannot create a placement without document evidence", () => {
  const result = recognizeSubject(
    { filename: "Document (2).pdf", text: "" },
    { level: 200, semester: "harmattan", selectedCourseIds: ["pct-201"] },
  );
  assert.equal(result.highConfidence, false);
  assert.equal(result.best, null);
  assert.equal(result.confidence, 0);
});

test("recognizes Anatomy as a subject without requiring an ANA course code", () => {
  const result = recognizeSubject({
    filename: "anatomy lecture notes.pdf",
    text: "ANATOMY\nGross anatomy, body planes, musculoskeletal system, respiratory system and anatomical terminology.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "anatomy");
  assert.equal(result.highConfidence, true);
  assert.equal(result.best?.curriculumStatus, "curriculum-aligned");
});

test("recognizes Pharmacokinetics as its own subject, not a course code", () => {
  const result = recognizeSubject({
    filename: "pharmacokinetics.pdf",
    text: "PHARMACOKINETICS\nDrug absorption, distribution, metabolism, elimination, bioavailability, clearance and compartment models.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "pharmacokinetics");
  assert.equal(result.highConfidence, true);
  assert.equal(result.best?.curriculumStatus, "curriculum-aligned");
});

test("recognizes Pharmacology even though it is not a standalone PharmD subject folder", () => {
  const result = recognizeSubject({
    filename: "pharmacology textbook.pdf",
    text: "PHARMACOLOGY\nPharmacodynamics, drug receptors, agonists, antagonists, dose response, autonomic pharmacology and signal transduction.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "pharmacology");
  assert.equal(result.highConfidence, true);
  assert.equal(result.best?.curriculumStatus, "external-reference");
});

test("does not force an unrelated document into the curriculum", () => {
  const result = recognizeSubject({
    filename: "student accommodation receipt.pdf",
    text: "Payment receipt for hostel accommodation, transport and utilities.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best, null);
  assert.equal(result.highConfidence, false);
});

test("subject recognition does not depend on the active semester or course code", () => {
  const document = {
    filename: "pharmacokinetics lecture.pdf",
    text: "Pharmacokinetics. Drug absorption, distribution, metabolism, elimination, clearance and bioavailability.",
  };
  const first = recognizeSubject(document, { level: 200, semester: "harmattan" });
  const second = recognizeSubject(document, { level: 600, semester: "rain" });
  assert.equal(first.best?.subjectId, "pharmacokinetics");
  assert.equal(second.best?.subjectId, "pharmacokinetics");
});

test("keeps an unlisted academic subject as an external reference instead of forcing a curriculum match", () => {
  const result = recognizeSubject({
    filename: "Molecular Biology lecture notes.pdf",
    text: "MOLECULAR BIOLOGY\nDNA sequencing, gene expression, molecular cloning and recombinant techniques.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "external-molecular-biology");
  assert.equal(result.best?.curriculumStatus, "external-reference");
  assert.equal(result.highConfidence, true);
});


test("uses visual titles, topics, and subject candidates when transcription is empty", () => {
  const result = recognizeSubject({
    filename: "scan-lecture-04.pdf",
    text: "",
    visualEvidence: {
      titles: ["ANATOMY"],
      topics: ["gross anatomy", "body planes", "musculoskeletal system", "respiratory system"],
      subjectCandidates: [{ name: "Anatomy", confidence: 92 }],
    },
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "anatomy");
  assert.equal(result.highConfidence, true);
});

test("uses structured subject candidates when Gemini returns no transcript or titles", () => {
  const result = recognizeSubject({
    filename: "scan-02.jpg",
    text: "",
    visualEvidence: {
      titles: [],
      topics: ["drug absorption", "bioavailability", "clearance", "volume of distribution"],
      subjectCandidates: [{ name: "Pharmacokinetics", confidence: 91 }],
    },
  });
  assert.equal(result.best?.subjectId, "pharmacokinetics");
  assert.equal(result.highConfidence, true);
});


test("builds the canonical subject catalog supplied with Gemini classification requests", () => {
  const catalog = buildSubjectCatalog([
    { id: "anatomy", name: "Anatomy" },
    { id: "pharmaceutics", name: "Pharmaceutics" },
    { id: "anatomy", name: "Duplicate Anatomy" },
    { id: "", name: "Invalid" },
  ]);
  assert.deepEqual(catalog, [
    { id: "anatomy", name: "Anatomy" },
    { id: "pharmaceutics", name: "Pharmaceutics" },
  ]);
});


test("includes the canonical subject catalog in the Gemini batch request payload", () => {
  const payload = buildGeminiBatchSubjectPayload([
    { subjects: [{ id: "anatomy", name: "Anatomy" }, { id: "pharmaceutics", name: "Pharmaceutics" }] },
    { subjects: [{ id: "anatomy", name: "Anatomy" }] },
  ]);
  assert.deepEqual(payload.subjects, [
    { id: "anatomy", name: "Anatomy" },
    { id: "pharmaceutics", name: "Pharmaceutics" },
  ]);
});


test("keeps the document's primary subject ahead of a later cross-disciplinary section", () => {
  const result = recognizeSubject({
    filename: "Biochemistry lecture 2.pdf",
    text: [
      "BIOCHEMISTRY",
      "Carbohydrate metabolism, enzyme kinetics, protein structure, amino acids and lipid metabolism.",
      "",
      "PHYSIOLOGY",
      "Membrane potential, cardiac output and regulation of blood pressure.",
    ].join("\\n"),
  }, { level: 200, semester: "harmattan" });

  assert.equal(result.best?.subjectId, "biochemistry");
  assert.equal(result.highConfidence, true);
});

test("does not treat a passing mention in a later section as the document title", () => {
  const result = recognizeSubject({
    filename: "Biochemistry lecture notes.pdf",
    text: [
      "BIOCHEMISTRY",
      "Enzymes, proteins, carbohydrate metabolism, amino acids and lipid metabolism.",
      "",
      "Further reading",
      "Physiology is discussed briefly as background to membrane transport.",
    ].join("\\n"),
  }, { level: 200, semester: "harmattan" });

  assert.equal(result.best?.subjectId, "biochemistry");
});


test("uses a unique OAU course code in the opening metadata as strong subject evidence", () => {
  const result = recognizeSubject({
    filename: "PCT 201 lecture notes.pdf",
    text: "Course code: PCT 201\\nDosage forms, formulation, compounding, tablet preparation and dispensing procedures.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "pharmaceutics");
  assert.equal(result.best?.evidence?.courseCodeMatch, true);
  assert.equal(result.highConfidence, true);
});

test("does not use a course code shared by multiple subjects as a unique subject anchor", () => {
  const result = recognizeSubject({
    filename: "ANA 203 lecture notes.pdf",
    text: "ANA 203\\nTissue structure, epithelial tissue, connective tissue and microscopic tissue identification.",
  }, { level: 200, semester: "harmattan" });
  assert.equal(result.best?.subjectId, "histology");
  assert.equal(result.best?.evidence?.courseCodeMatch, false);
});

test("model subject evidence must meet the full silent-placement threshold", () => {
  const belowThreshold = recognizeSubject({
    filename: "Carbohydrates.pdf",
    text: "",
    visualEvidence: { subjectCandidates: [{ name: "Biochemistry", confidence: 85 }] },
  });
  assert.equal(belowThreshold.best.name, "Biochemistry");
  assert.equal(belowThreshold.confidence, 85);
  assert.equal(belowThreshold.placementThreshold, 90);
  assert.ok(belowThreshold.confidence < belowThreshold.placementThreshold);

  for (const confidence of [90, 95]) {
    const result = recognizeSubject({
      filename: "Carbohydrates.pdf",
      text: "",
      visualEvidence: { subjectCandidates: [{ name: "Biochemistry", confidence }] },
    });
    assert.equal(result.best.name, "Biochemistry");
    assert.equal(result.confidence, confidence);
    assert.equal(result.highConfidence, true);
    assert.ok(result.confidence >= result.placementThreshold);
  }
});

test("model answers that are weak, ambiguous, or contradicted locally are not silently placed", () => {
  const weak = recognizeSubject({ filename: "x.pdf", text: "", visualEvidence: { subjectCandidates: [{ name: "Biochemistry", confidence: 70 }] } });
  assert.ok(weak.confidence < weak.placementThreshold || weak.highConfidence === false);

  const ambiguous = recognizeSubject({
    filename: "x.pdf", text: "",
    visualEvidence: { subjectCandidates: [{ name: "Biochemistry", confidence: 88 }, { name: "Pharmacology", confidence: 80 }] },
  });
  assert.ok(!(ambiguous.highConfidence && ambiguous.confidence >= ambiguous.placementThreshold));
});

test("keyword-only evidence still needs the strict bar", () => {
  const result = recognizeSubject({ filename: "notes.pdf", text: "glucose" });
  assert.equal(result.placementThreshold, 90);
});

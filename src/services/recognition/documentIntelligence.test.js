import assert from "node:assert/strict";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import {
  containsCode,
  IMMEDIATE_TEXT_LIMIT,
  rankCourseCandidates,
  scoreCourseCandidate,
} from "./documentIntelligence.js";
import { OAU_PHARMD_COURSE_KNOWLEDGE } from "../../data/oauPharmdCourseKnowledge.js";
import { recognizeCourse } from "../courseRecognition.js";

assert.equal(containsCode("PCT 502 Lecture Notes", "PCT 502"), true);
assert.equal(containsCode("XPCT 5020", "PCT 502"), false);

const spacedCode = rankCourseCandidates(
  { filename: "ANA 2 03 lecture.pdf", text: "Course code ANA 2 03" },
  [{ code: "ANA 203", title: "Histology", keywords: ["tissue structure", "microscopy"] }, { code: "ANA 201", title: "Basic Anatomy" }],
);
assert.equal(spacedCode.candidates[0].course.code, "ANA 203");
assert.equal(spacedCode.candidates[0].codeMatch, true);

const profileContext = rankCourseCandidates(
  { text: "Organic Pharmaceutical Chemistry. Benzene substitution, stereochemistry and racemic mixtures" },
  [
    { code: "PCH 301", title: "Organic Pharmaceutical Chemistry", level: 300, semester: "harmattan" },
    { code: "PCH 201", title: "Organic Pharmaceutical Chemistry", level: 200, semester: "rain" },
  ],
  { profileLevel: 300, profileSemester: "harmattan" },
);
assert.equal(profileContext.recommendation.code, "PCH 301");
assert.equal(profileContext.candidates[0].profileLevelMatch, true);

const profileResolvesSiblingCourseTie = rankCourseCandidates(
  {
    filename: "Pharmacognosy_Class_Notes-1.pdf",
    text: "Pharmacognosy. Medicinal plants, crude drugs, fixed oils, gums, collection and sources of drugs.",
  },
  [
    { code: "PCG 201", title: "Introduction to Pharmacognosy", level: 200, keywords: ["pharmacognosy", "medicinal plant", "crude drug", "fixed oils", "gums"] },
    { code: "PCG 301", title: "Pharmacognosy I", level: 300, keywords: ["pharmacognosy", "resin", "surgical dressing", "standardisation"] },
    { code: "PCG 302", title: "Pharmacognosy II", level: 300, keywords: ["pharmacognosy", "herbal medicine", "collection", "formulation", "quality"] },
  ],
  { profileLevel: 200, profileSemester: "harmattan" },
);
assert.equal(profileResolvesSiblingCourseTie.recommendation.code, "PCG 201");
assert.equal(profileResolvesSiblingCourseTie.shouldAutoAssign, true);

const realWorldPcgNotes = rankCourseCandidates(
  {
    filename: "Pharmacognosy_Class_Notes-1.pdf",
    text: [
      "PHARMACOGNOSY CLASS NOTES",
      "An organised lecture-note edition covering the definition, history, roles, applications and key terminologies of Pharmacognosy.",
      "1. DEFINITION OF PHARMACOGNOSY",
      "Pharmacognosy deals with the history, collection, identification, cultivation, active constituents and uses of natural drugs.",
      "2. HISTORY OF PHARMACOGNOSY",
      "The history of Pharmacognosy is divided into four eras: Ancient Era, Medieval Era, Modern Era and Contemporary Era.",
      "Medicinal plants, crude drugs, fixed oils, gums and natural products.",
    ].join("\n"),
  },
  [
    { code: "PCG 201", title: "Introduction to Pharmacognosy", level: 200, keywords: ["pharmacognosy", "medicinal plant", "crude drug", "fixed oils", "gums"] },
    { code: "PCG 301", title: "Pharmacognosy I", level: 300, keywords: ["pharmacognosy", "resin", "surgical dressing", "standardisation"] },
    { code: "PCG 302", title: "Pharmacognosy II", level: 300, keywords: ["pharmacognosy", "herbal medicine", "collection", "formulation", "quality"] },
  ],
  { profileLevel: 200, profileSemester: "harmattan" },
);
assert.equal(realWorldPcgNotes.recommendation.code, "PCG 201");
assert.equal(realWorldPcgNotes.shouldAutoAssign, true);

const unmappedPharmacology = recognizeCourse(
  "PHA 201: General Pharmacology\\nPHA 202: Systemic Pharmacology",
  [{ code: "PHA 301", title: "General Principles of Pharmacology", keywords: ["pharmacology"] }],
  [],
  { accountId: "pharmacology-test", filename: "pharmacology.pdf" },
);
assert.equal(unmappedPharmacology.best, null);
assert.equal(unmappedPharmacology.highConfidence, false);
assert.equal(unmappedPharmacology.externalCandidates[0].code, "PHA 201");
assert.match(unmappedPharmacology.suggestionReason, /not present in the active catalogue/);

const course = {
  code: "PCT 502",
  title: "Pharmaceutical Technology",
  level: 500,
  keywords: [
    "tablets",
    "capsules",
    "granulation",
    "compression",
    "formulation",
    "dosage forms",
  ],
};

const strongDocument = {
  text: `
    PHARMACEUTICAL TECHNOLOGY
    Tablet formulation and manufacture
    Granulation and powder compression
    Capsule production and dosage forms
    Pharmaceutical manufacturing processes
  `,
  level: 500,
};

const inferred = scoreCourseCandidate(strongDocument, course);
assert.ok(inferred.strongContentEvidence);
assert.ok(inferred.score > 0.5);

const codeOnly = rankCourseCandidates(
  { text: "PCT 502" },
  [course]
);
assert.equal(codeOnly.shouldAutoAssign, false);

const unrelated = rankCourseCandidates(
  { text: "Student accommodation receipt and payment record" },
  [course]
);
assert.equal(unrelated.shouldAutoAssign, false);
assert.equal(unrelated.recommendation, null);

// A couple of isolated terms must not turn an unrelated textbook sample into
// a useful course suggestion. This guards the real embryology-to-pharmacology
// failure without lowering assignment thresholds globally.
const genericMedicalSample = rankCourseCandidates(
  { filename: "embryology-textbook.pdf", text: "Parathyroid development and vitamin D appear briefly in a chapter about fetal development." },
  [
    { code: "PHA 402", title: "Cardiovascular and Endocrine Pharmacology", keywords: ["parathyroid hormone", "vitamin D", "antihypertensives"] },
    { code: "ANA 202", title: "Neuroanatomy and Embryology", keywords: ["embryology", "foetal development", "teratology", "neural crest"] },
  ],
);
assert.equal(genericMedicalSample.suggestionQuality, "weak");
assert.equal(genericMedicalSample.recommendation, null);

// Filenames are useful identity hints, but must not become academic content.
// Otherwise a generic filename can create false topic matches.
const genericFilenameOnly = rankCourseCandidates(
  { filename: "generic-record.pdf", text: "Student accommodation payment record and campus transport timetable" },
  [course, { code: "PCT 603", title: "Ethical Dispensing", keywords: ["generic substitution", "prescription records"] }],
);
assert.equal(genericFilenameOnly.recommendation, null);

// Partial real-world notes can omit the course title while still containing
// several distinctive academic clues, including ordinary plural forms.
const partialPluralEvidence = rankCourseCandidates(
  { filename: "lecture-notes.pdf", text: "Beta lactam antibiotics, penicillins, cephalosporins and antimicrobial resistances" },
  [
    { code: "PHA 401", title: "Chemotherapy" },
    { code: "PHM 501", title: "Microbial Chemotherapy" },
  ],
);
assert.equal(partialPluralEvidence.recommendation.code, "PHA 401");
assert.ok(partialPluralEvidence.suggestionQuality !== "weak");

// A clear content-only document does not need to repeat an official course
// title before it qualifies for automatic organization.
const contentOnlyAutomatic = rankCourseCandidates(
  {
    filename: "lecture-notes.pdf",
    text: "Benzene substitution, nucleophilic substitution, aromaticity, stereochemistry, chiral molecules and racemic mixtures",
  },
  [
    { code: "PCH 301", title: "Organic Pharmaceutical Chemistry" },
    { code: "ANA 203", title: "Histology" },
  ],
);
assert.equal(contentOnlyAutomatic.recommendation.code, "PCH 301");
assert.equal(contentOnlyAutomatic.shouldAutoAssign, true);

const partialDistinctive = rankCourseCandidates(
  { filename: "generic-upload.pdf", text: "benzene substitution and stereochemistry" },
  [course, { code: "PCH 301", title: "Organic Pharmaceutical Chemistry" }],
);
assert.equal(partialDistinctive.recommendation.code, "PCH 301");
assert.equal(partialDistinctive.suggestionQuality, "promising");
assert.equal(partialDistinctive.shouldAutoAssign, false);
assert.ok(partialDistinctive.candidates[0].evidence.distinctiveTopicPhrases.length >= 1);

const romanTitleDistinction = rankCourseCandidates(
  { text: "Dispensing Practical III. Compounding, prescription reading and extemporaneous preparation" },
  [
    { code: "PCT 204", title: "Dispensing Practical II" },
    { code: "PCT 303", title: "Dispensing Practical III" },
  ],
);
assert.equal(romanTitleDistinction.recommendation.code, "PCT 303");


const microbiology = {
  code: "PHM 502",
  title: "Pharmaceutical Microbiology",
  level: 500,
  keywords: ["bacteria", "fungi", "microorganisms", "sterilization", "antimicrobial"]
};

const competition = rankCourseCandidates(
  strongDocument,
  [microbiology, course]
);
assert.equal(competition.recommendation.code, "PCT 502");
assert.equal(competition.shouldAutoAssign, true);

const nearDuplicate = {
  ...course,
  code: "PCT 504"
};

const ambiguous = rankCourseCandidates(
  strongDocument,
  [course, nearDuplicate]
);
assert.equal(ambiguous.shouldAutoAssign, false);

const codeOnlyWithCompetition = rankCourseCandidates(
  { text: "PCT 502" },
  [course, microbiology]
);
assert.equal(codeOnlyWithCompetition.shouldAutoAssign, false);

// Use the real course codes/titles and the verified local knowledge profile;
// avoid importing the Vite JSON catalogue directly in Node's test runner.
const histology = { code: "ANA 203", title: "Histology", level: 200 };
const organicChemistry = { code: "PCH 301", title: "Organic Pharmaceutical Chemistry", level: 300 };
assert.ok(OAU_PHARMD_COURSE_KNOWLEDGE[histology.code]);
assert.ok(OAU_PHARMD_COURSE_KNOWLEDGE[organicChemistry.code]);

const ocgWithoutCourseCode = {
  text: `
    Organic Pharmaceutical Chemistry
    Aromaticity and benzene substitution
    Electrophilic substitution, nucleophilic substitution and elimination reactions
    Functional groups, heterocyclic compounds and stereochemistry
    Chiral molecules, racemic mixtures and medicinal compound synthesis
  `,
};
const organicResult = rankCourseCandidates(
  ocgWithoutCourseCode,
  [histology, organicChemistry],
);
assert.equal(organicResult.recommendation.code, "PCH 301");
assert.equal(organicResult.shouldAutoAssign, true);


const titleOnlyIsNotEnough = rankCourseCandidates(
  { text: "Histology" },
  [histology, organicChemistry],
);
assert.equal(titleOnlyIsNotEnough.shouldAutoAssign, false);

const titleWithDistinctiveContent = rankCourseCandidates(
  {
    filename: "lecture-notes.txt",
    text: [
      "Histology",
      "Epithelial tissue, connective tissue, muscle tissue and nervous tissue",
      "Microscopic tissue identification, histology slides and lymphatic tissue",
      "Reproductive histology and tissue staining",
    ].join("\\n"),
  },
  [histology, organicChemistry],
);
assert.equal(titleWithDistinctiveContent.recommendation.code, "ANA 203");
assert.equal(titleWithDistinctiveContent.shouldAutoAssign, true);
assert.equal(titleWithDistinctiveContent.autoAssignmentEvidence.titleAnchoredContent, true);

const conflictingTitleAndBody = rankCourseCandidates(
  {
    text: [
      "Histology",
      "Aromaticity, benzene substitution, nucleophilic substitution and stereochemistry",
      "Chiral molecules, racemic mixtures and heterocyclic compounds",
    ].join("\\n"),
  },
  [histology, organicChemistry],
);
assert.equal(conflictingTitleAndBody.shouldAutoAssign, false);
\nconst histologyDocument = {
  text: `
    Histology
    Tissue structure and microscopic tissue identification
    Epithelial, connective, muscle and nervous tissue
    Histology slides, lymphatic tissue and reproductive histology
  `,
};
const histologyResult = rankCourseCandidates(
  histologyDocument,
  [histology, organicChemistry],
);
assert.equal(histologyResult.recommendation.code, "ANA 203");

// Textbooks often expose their title and chapter headings on different pages.
// Page markers are produced by the bounded PDF extractor and let the scorer
// use representative evidence without treating one long body-text match as
// the whole document identity.
const textbookWithDistributedEvidence = rankCourseCandidates(
  {
    filename: "organic-chemistry-textbook.pdf",
    text: [
      "[PDF_PAGE 1]\nORGANIC PHARMACEUTICAL CHEMISTRY\nContents",
      "[PDF_PAGE 2]\nAromaticity and benzene substitution\nElectrophilic substitution",
      "[PDF_PAGE 7]\nStereochemistry, chiral molecules and racemic mixtures",
      "[PDF_PAGE 12]\nHeterocyclic compounds and medicinal compound synthesis",
    ].join("\n"),
  },
  [histology, organicChemistry],
);
assert.equal(textbookWithDistributedEvidence.recommendation.code, "PCH 301");
assert.equal(textbookWithDistributedEvidence.shouldAutoAssign, true);
assert.equal(textbookWithDistributedEvidence.candidates[0].headingTitleMatch, true);
assert.ok(textbookWithDistributedEvidence.candidates[0].distinctivePageCoverage > 0);

// A textbook that mentions two related subjects should not be auto-assigned
// merely because broad vocabulary appears in both profiles.
const mixedTextbook = rankCourseCandidates(
  {
    filename: "human-body-textbook.pdf",
    text: [
      "[PDF_PAGE 1]\nBasic Anatomy\nContents",
      "[PDF_PAGE 2]\nGross anatomy, regional anatomy, body planes and anatomical terminology",
      "[PDF_PAGE 8]\nHistology tissue structure and microscopic tissue identification",
    ].join("\n"),
  },
  [histology, { code: "ANA 201", title: "Basic Anatomy", keywords: ["gross anatomy", "regional anatomy", "body planes"] }],
);
assert.equal(mixedTextbook.shouldAutoAssign, false);
assert.ok(mixedTextbook.recommendation);

const contradictoryDocument = rankCourseCandidates(
  { text: "Course code PCH 301\nHistology slides and microscopic tissue identification" },
  [histology, organicChemistry],
);
assert.equal(contradictoryDocument.shouldAutoAssign, false);
assert.equal(contradictoryDocument.hasAcademicConflict, true);
assert.ok(contradictoryDocument.candidates.find((candidate) => candidate.course.code === "ANA 203").contradictionPenalty > 0);

const reversedContradiction = rankCourseCandidates(
  { text: "Course code ANA 203\nOrganic Pharmaceutical Chemistry benzene aromaticity stereochemistry" },
  [histology, organicChemistry],
);
assert.equal(reversedContradiction.shouldAutoAssign, false);
assert.equal(reversedContradiction.hasAcademicConflict, true);

const immediateResult = rankCourseCandidates(
  { text: `${ocgWithoutCourseCode.text}\n${"additional supporting terminology ".repeat(1000)}` },
  [histology, organicChemistry],
  { stage: "immediate" },
);
assert.equal(immediateResult.recognitionStage, "immediate");
assert.ok(immediateResult.documentFeatures.analyzedTextLength <= IMMEDIATE_TEXT_LIMIT);

const deepResult = rankCourseCandidates(
  { text: "Introductory notes\n" + "generic academic text ".repeat(2000) + "\n" + histologyDocument.text },
  [histology, organicChemistry],
);
assert.equal(deepResult.recognitionStage, "deep");

const cachedRecognition = recognizeCourse(
  ocgWithoutCourseCode.text,
  [histology, organicChemistry],
  [],
  { cacheKey: "test-document-fingerprint", accountId: "cache-test-account" },
);
const cachedRecognitionAgain = recognizeCourse(
  ocgWithoutCourseCode.text,
  [histology, organicChemistry],
  [],
  { cacheKey: "test-document-fingerprint", accountId: "cache-test-account" },
);
assert.equal(cachedRecognitionAgain, cachedRecognition);
assert.equal(cachedRecognition.recognitionStage, "immediate");

const differentContentSameKey = recognizeCourse(
  histologyDocument.text,
  [histology, organicChemistry],
  [],
  { cacheKey: "test-document-fingerprint", accountId: "cache-test-account" },
);
assert.notEqual(differentContentSameKey, cachedRecognition);
assert.equal(differentContentSameKey.best.course.code, "ANA 203");

const changedProfile = recognizeCourse(
  ocgWithoutCourseCode.text,
  [histology, { ...organicChemistry, keywords: ["unrelated", "replacement", "terms"] }],
  [],
  { cacheKey: "profile-change", accountId: "cache-test-account" },
);
const originalProfile = recognizeCourse(
  ocgWithoutCourseCode.text,
  [histology, organicChemistry],
  [],
  { cacheKey: "profile-change", accountId: "cache-test-account" },
);
assert.notEqual(changedProfile, originalProfile);

const accountOne = recognizeCourse(
  ocgWithoutCourseCode.text,
  [histology, organicChemistry],
  [],
  { cacheKey: "account-isolation", accountId: "account-one" },
);
const accountTwo = recognizeCourse(
  ocgWithoutCourseCode.text,
  [histology, organicChemistry],
  [],
  { cacheKey: "account-isolation", accountId: "account-two" },
);
assert.notEqual(accountOne, accountTwo);

const originalNow = Date.now;
try {
  const now = originalNow();
  Date.now = () => now;
  const expiring = recognizeCourse(
    histologyDocument.text,
    [histology, organicChemistry],
    [],
    { cacheKey: "expiry", accountId: "cache-test-account" },
  );
  Date.now = () => now + (5 * 60 * 1000) + 1;
  const expired = recognizeCourse(
    histologyDocument.text,
    [histology, organicChemistry],
    [],
    { cacheKey: "expiry", accountId: "cache-test-account" },
  );
  assert.notEqual(expired, expiring);
} finally {
  Date.now = originalNow;
}

// Regression guard: recognition should stay bounded for the largest text
// retained by the local importer and should not rescan the full text once per
// course candidate.
const longDocument = {
  text: `${ocgWithoutCourseCode.text}\n`.repeat(400).slice(0, 50000),
};
const performanceCourses = [
  histology,
  organicChemistry,
  ...Array.from({ length: 48 }, (_, index) => ({
    code: `ZZ${String(index).padStart(2, "0")} ${500 + (index % 10)}`,
    title: `Unrelated Pharmaceutical Course ${index}`,
    keywords: ["unrelated", "catalogue", "topic", `term${index}`],
  })),
];
const startedAt = performance.now();
const longResult = rankCourseCandidates(longDocument, performanceCourses);
const elapsedMs = performance.now() - startedAt;
assert.equal(longResult.recommendation.code, "PCH 301");
assert.ok(elapsedMs < 2000, `50k-character recognition took ${elapsedMs.toFixed(1)}ms`);

// Catalogue-wide suggestion metrics use verified local topics and a generic
// filename. Automatic-assignment accuracy is measured independently.
const catalogue = JSON.parse(
  fs.readFileSync(new URL("../../data/oauPharmdCourses.json", import.meta.url), "utf8"),
).courses;
let catalogueTopCandidateCorrect = 0;
let catalogueAutoAssignments = 0;
let catalogueIncorrectAutoAssignments = 0;
for (const catalogueCourse of catalogue) {
  const topics = OAU_PHARMD_COURSE_KNOWLEDGE[catalogueCourse.code]?.topics || [];
  const result = rankCourseCandidates(
    {
      filename: "generic-upload.pdf",
      text: `${catalogueCourse.title}. ${topics.slice(0, 8).join(". ")}`,
    },
    catalogue,
  );
  if (result.recommendation?.code === catalogueCourse.code) catalogueTopCandidateCorrect += 1;
  if (result.shouldAutoAssign) {
    catalogueAutoAssignments += 1;
    if (result.recommendation?.code !== catalogueCourse.code) catalogueIncorrectAutoAssignments += 1;
  }
}
assert.ok(catalogueTopCandidateCorrect / catalogue.length >= 0.9);
assert.equal(catalogueIncorrectAutoAssignments, 0);
console.log(JSON.stringify({
  catalogueCourses: catalogue.length,
  catalogueTopCandidateCorrect,
  catalogueAutoAssignments,
  catalogueIncorrectAutoAssignments,
}));

console.log("Document intelligence tests passed.");

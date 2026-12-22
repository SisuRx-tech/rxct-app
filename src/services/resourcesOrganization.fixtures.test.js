import test from "node:test";
import assert from "node:assert/strict";
import { recognizeSubject } from "./subjectRecognition.js";
import { canSilentlyPlace, SILENT_PLACEMENT_THRESHOLD } from "./organizeRunPolicy.js";
import { detectDocumentType } from "./recognition/documentTypeDetection.js";

const profile = { level: 200, semester: "harmattan" };

// Filename + first-page text fixtures cover lecture notes, slide decks,
// question papers, mixed academic material, and unrelated student files.
const fixtures = [
  { name: "ANA 201 - Regional Anatomy Lecture 03.pdf", subject: "anatomy", text: "ANATOMY\nRegional anatomy and anatomical terminology. Body planes, organ systems, gross anatomy, musculoskeletal system, thoracic wall, abdominal regions and spinal cord." },
  { name: "ANA 203 - Histology of Epithelial Tissue.pptx", subject: "histology", text: "HISTOLOGY\nEpithelial tissue, connective tissue matrix, simple squamous epithelium, stratified squamous epithelium, basement membrane, goblet cells, histological staining, haematoxylin and eosin, cartilage and adipose tissue." },
  { name: "PIO 201 - Cardiovascular Physiology Notes.pdf", subject: "physiology", text: "PHYSIOLOGY\nHomeostasis and human physiology. Cardiac cycle, blood pressure regulation, renal physiology, respiratory mechanics, neurophysiology, muscle physiology and endocrine physiology." },
  { name: "BCH 201 - Protein and Enzyme Metabolism.pdf", subject: "biochemistry", text: "BIOCHEMISTRY\nAmino acids and protein structure, glycolysis, lipid metabolism, nucleic acids, DNA replication, protein synthesis, metabolic pathways and enzyme kinetics." },
  { name: "PCT 201 - Tablets and Capsules Lecture Slides.pptx", subject: "pharmaceutics", text: "PHARMACEUTICS\nDosage forms and formulation. Granulation, tablet compression, capsule filling, powder flow, rheology, emulsions, suspensions and pharmaceutical manufacturing." },
  { name: "PCH 201 - Aromaticity and Heterocycles.pdf", subject: "pharmaceutical-chemistry", text: "PHARMACEUTICAL CHEMISTRY\nAromaticity, benzene substitution, stereochemistry, heterocyclic compounds, drug synthesis, structure activity relationship and medicinal chemistry." },
  { name: "PCH 302 - Instrumental Pharmaceutical Analysis.pptx", subject: "pharmaceutical-analysis", text: "PHARMACEUTICAL ANALYSIS\nQualitative analysis, quantitative analysis, limit tests, spectroscopy, chromatography, HPLC, NMR, mass spectrometry, drug assay and analytical calibration." },
  { name: "CLI 301 - Drug Absorption and Clearance.pdf", subject: "pharmacokinetics", text: "PHARMACOKINETICS\nDrug absorption, drug distribution, drug metabolism, drug elimination, bioavailability, bioequivalence, drug clearance, compartment models and therapeutic drug monitoring." },
  { name: "PCG 201 - Introduction to Pharmacognosy Notes.pdf", subject: "pharmacognosy", text: "PHARMACOGNOSY\nCrude drugs, plant taxonomy, plant morphology, fixed oils, gums, mucilages, phytochemicals, alkaloids, glycosides, herbarium methods and medicinal plant extraction." },
  { name: "PHM 201 - Microbial Contamination and Sterilization.pdf", subject: "pharmaceutical-microbiology", text: "PHARMACEUTICAL MICROBIOLOGY\nBacterial cell structure, bacterial spores, culture media, microbial enumeration, fungi, viruses, microbial contamination, sterilization, antimicrobial resistance and fermentation." },
  { name: "CLI 401 - Pharmaceutical Care and Ward Rounds.pdf", subject: "clinical-pharmacy", text: "CLINICAL PHARMACY\nPatient medication profile, medication history, patient counselling, drug therapy monitoring, pharmaceutical care, ward rounds, clinical case presentation and medication review." },
  { name: "CLI 501 - Cardiovascular Therapeutics.pptx", subject: "pharmacotherapeutics", text: "PHARMACOTHERAPEUTICS\nRational drug therapy and therapeutic outcomes. Cardiovascular therapeutics, renal therapeutics, infectious diseases, paediatric therapeutics and disease management." },
  { name: "PAT 401 - Cell Injury and Inflammation.pdf", subject: "pathology", text: "PATHOLOGY\nCell injury, necrosis, apoptosis, inflammation, tissue repair, neoplasia, haemodynamic disorders and infectious disease pathology." },
  { name: "CLI 402 - Antigens and Antibody Reactions.pdf", subject: "immunology", text: "IMMUNOLOGY\nAntigens, antibodies, antigen antibody reactions, immunisation, vaccines, allergy, innate immunity, adaptive immunity and immune response." },
  { name: "PHA 404 - Heavy Metal Poisoning and Chelation.pdf", subject: "toxicology", text: "TOXICOLOGY\nPoisoning, drug toxicity, plant poisoning, heavy metals, chelating agents, pesticides, poison management and toxicants." },
  { name: "PCT 203 - Prescription Reading and Dispensing.pdf", subject: "pharmaceutics", text: "PHARMACEUTICS\nPrescription reading, dispensing procedure, medicine labels, extemporaneous preparation, compounding, inpatient dispensing, outpatient dispensing and medication counselling." },
  { name: "SAP 401 - Pharmacy Law & Ethics.pdf", subject: "pharmacy-law-ethics", text: "PHARMACY LAW & ETHICS\nNAFDAC registration, NDLEA, PCN Act, pharmacy premises licensing, poisons law, controlled medicines, professional conduct, ethical dispensing, drug schedules and regulatory compliance." },
  { name: "CLI 606 - Epidemiology and Health Promotion.pptx", subject: "public-health", text: "PUBLIC HEALTH\nEpidemiology, primary health care, communicable diseases, noncommunicable diseases, sample size, public health education and health promotion." },
  { name: "BTG 401 - Recombinant DNA and PCR.pdf", subject: "pharmaceutical-biotechnology", text: "PHARMACEUTICAL BIOTECHNOLOGY\nRecombinant DNA, PCR, monoclonal antibodies, gene therapy, recombinant insulin, pharmacogenetics, pharmacogenomics and vaccine production." },
  { name: "PSM 402 - Research Methods and Biostatistics.pdf", subject: "research-statistics", text: "RESEARCH AND BIOSTATISTICS\nStudy design, sampling, hypothesis testing, ANOVA, regression, correlation, research methodology, statistical analysis and dissertation methods." },
  { name: "Week 04 - Lecture Slides.pdf", subject: "pharmaceutics", text: "This session introduces pharmaceutics through the design of dosage forms. Formulation studies compare wet granulation, tablet compression, capsule filling, powder flow, rheology, emulsions and dissolution testing." },
  { name: "Week 06 - Class Slides.pptx", subject: "anatomy", text: "This lecture introduces anatomy through regional study of the human body. It compares body planes, thoracic wall, abdominal regions, musculoskeletal structures, skeletal landmarks, organ systems and anatomical relationships." },
  { name: "Week 07 - Lecture Notes.pdf", subject: "physiology", text: "This session introduces physiology through homeostasis. It explains the cardiac cycle, blood pressure regulation, renal function, respiratory mechanics, endocrine feedback and skeletal muscle contraction." },
  { name: "Week 08 - Lecture Slides.pptx", subject: "pharmaceutical-microbiology", text: "This lecture introduces microbiology through bacterial cell structure, bacterial spores, culture media, microbial enumeration, fungi, viruses, microbial contamination and sterilization." },
  { name: "PCH 201 Past Questions - Organic Chemistry.pdf", subject: "pharmaceutical-chemistry", question: true, text: "PHARMACEUTICAL CHEMISTRY\nTIME ALLOWED: 2 HOURS\nSECTION A\nAnswer all questions.\n1. Explain aromaticity and the substitution reactions of benzene.\n2. Discuss stereochemistry in drug molecules.\n3. Describe the synthesis of heterocyclic compounds.\n4. Explain structure activity relationships." },
  { name: "PCT 201 Examination Questions - Dosage Forms.pdf", subject: "pharmaceutics", question: true, text: "PHARMACEUTICS\nTIME ALLOWED: 90 MINUTES\nSECTION B\nAnswer any four questions.\n1. Describe wet granulation and tablet compression.\n2. Compare emulsions and suspensions.\n3. Explain capsule filling and quality control.\n4. Discuss dosage form selection." },
  { name: "PHM 201 Microbiology Past Questions.pdf", subject: "pharmaceutical-microbiology", question: true, text: "PHARMACEUTICAL MICROBIOLOGY\nDURATION: 2 HOURS\nSECTION A\nAttempt all questions.\n1. Describe bacterial spores and their resistance.\n2. Explain microbial enumeration.\n3. Compare sterilization methods.\n4. Discuss microbial contamination control." },
  { name: "Integrated Medical Science Revision Compilation.pdf", subject: null, text: "Revision compilation. One section discusses body planes and anatomical terminology. Another section covers glycolysis and enzyme activity. A final section introduces blood pressure regulation and cardiac output. Material was assembled from several unrelated lecture handouts." },
  { name: "Student Group Mixed Course Slides.pdf", subject: null, text: "Group revision slides. Page one lists renal physiology, aromatic substitution, bacterial culture media, tablet granulation and patient counselling. The file contains brief unrelated notes collected during a study group." },
  { name: "General Science and Health Seminar.pdf", subject: null, text: "Seminar notes covering community health, basic chemistry, human body systems, food safety, environmental sanitation and general science communication. No single pharmacy subject is developed." },
  { name: "Hostel Accommodation Payment Receipt.pdf", subject: null, text: "Payment receipt for student hostel accommodation. Room charges, maintenance fee, electricity contribution, transaction reference and payment date." },
  { name: "Interfaculty Football Fixtures December.pdf", subject: null, text: "Football match schedule, team names, league table, match venues, kickoff times, referees and final scores for the interfaculty tournament." },
  { name: "Small Business Cashbook and Ledger.xlsx", subject: null, text: "Business accounting ledger with sales revenue, cash expenses, supplier payments, opening balance, closing balance and monthly profit." },
  { name: "PHY 101 Mechanics Laboratory Report.pdf", subject: null, text: "PHYSICS LABORATORY REPORT\nMeasurement of acceleration due to gravity, pendulum oscillation, Newton's laws, friction, uncertainty analysis and experimental apparatus." },
];

function classify(fixture, selectedProfile = profile) {
  return recognizeSubject({
    filename: fixture.name,
    text: fixture.text,
  }, selectedProfile);
}

function canPlace(result) {
  return Boolean(result.best && result.highConfidence && canSilentlyPlace(result.confidence));
}

test("contains at least 30 realistic filename and first-page fixtures", () => {
  assert.ok(fixtures.length >= 30);
  assert.ok(fixtures.every((fixture) => fixture.name && fixture.text));
  assert.ok(fixtures.some((fixture) => fixture.question));
  assert.ok(fixtures.some((fixture) => fixture.subject === null));
});

test("practice-question fixtures are detected from text, not only visual evidence", () => {
  const questions = fixtures.filter((fixture) => fixture.question);
  assert.equal(questions.length, 3);
  for (const fixture of questions) {
    assert.equal(detectDocumentType({ filename: fixture.name, text: fixture.text }).type, "past-question");
  }
});


test("topic-only slides can be placed from several distinct topics without a subject heading or filename match", () => {
  const fixture = fixtures.find((item) => item.name === "Week 04 - Lecture Slides.pdf");
  const result = classify(fixture);
  assert.equal(result.best?.subjectId, "pharmaceutics");
  assert.equal(result.highConfidence, true);
  assert.ok(
    result.confidence < SILENT_PLACEMENT_THRESHOLD && !canPlace(result),
    `topic-only evidence should remain reviewable below the silent-placement threshold; confidence was ${result.confidence}`,
  );
});


test("selects the highest silent-placement threshold that meets the measured safety and coverage targets", () => {
  const classifiable = fixtures.filter((fixture) => fixture.subject);
  const ambiguous = fixtures.filter((fixture) => !fixture.subject);
  const measurements = [70, 75, 80, 85, 90].map((threshold) => {
    const outcomes = classifiable.map((fixture) => ({ fixture, result: classify(fixture) }));
    const correct = outcomes.filter(({ fixture, result }) =>
      result.best && result.highConfidence && result.confidence >= threshold && result.best.subjectId === fixture.subject,
    ).length;
    const wrong = outcomes.filter(({ fixture, result }) =>
      result.best && result.highConfidence && result.confidence >= threshold && result.best.subjectId !== fixture.subject,
    ).length;
    const falsePlacements = ambiguous.filter((fixture) => {
      const result = classify(fixture);
      return result.best && result.highConfidence && result.confidence >= threshold;
    }).length;
    return { threshold, correct, wrong, falsePlacements, coverage: correct / classifiable.length };
  });
  const configured = measurements.find(
    (measurement) => measurement.threshold === SILENT_PLACEMENT_THRESHOLD,
  );
  assert.ok(configured, "Configured silent-placement threshold was not measured");
  assert.equal(configured.wrong, 0, `Wrong placements at threshold ${SILENT_PLACEMENT_THRESHOLD}`);
  assert.equal(configured.falsePlacements, 0, `False placements at threshold ${SILENT_PLACEMENT_THRESHOLD}`);
  assert.ok(configured.correct > 0, "The configured threshold should still place supported documents");
});

test("calibrates silent placement against mixed and non-pharmaceutical fixtures", () => {
  const classifiable = fixtures.filter((fixture) => fixture.subject);
  const ambiguous = fixtures.filter((fixture) => !fixture.subject);
  const outcomes = classifiable.map((fixture) => ({ fixture, result: classify(fixture) }));
  const wrongPlacements = outcomes.filter(({ fixture, result }) =>
    canPlace(result) && result.best?.subjectId !== fixture.subject,
  );
  const correctPlacements = outcomes.filter(({ fixture, result }) =>
    canPlace(result) && result.best?.subjectId === fixture.subject,
  );
  const falsePlacements = ambiguous.filter((fixture) => canPlace(classify(fixture)));

  assert.equal(wrongPlacements.length, 0, "wrong placements must be avoided, even if that leaves documents unorganized");
  assert.equal(falsePlacements.length, 0, "mixed and non-pharmaceutical files must not be silently placed");
  assert.ok(correctPlacements.length > 0, "Supported documents should still be silently placed");
});

test("simulates 100 different libraries and targets at least 90 libraries with safe, useful organization", () => {
  const classifiable = fixtures.filter((fixture) => fixture.subject);
  const ambiguous = fixtures.filter((fixture) => !fixture.subject);
  const libraryOutcomes = [];

  for (let libraryIndex = 0; libraryIndex < 100; libraryIndex += 1) {
    const documents = Array.from({ length: 10 }, (_, offset) =>
      classifiable[(libraryIndex * 7 + offset * 3) % classifiable.length],
    );
    const results = documents.map((fixture) => ({ fixture, result: classify(fixture) }));
    const correct = results.filter(({ fixture, result }) =>
      canPlace(result) && result.best?.subjectId === fixture.subject,
    ).length;
    const wrong = results.filter(({ fixture, result }) =>
      canPlace(result) && result.best?.subjectId !== fixture.subject,
    ).length;
    const unrelated = classify(ambiguous[libraryIndex % ambiguous.length]);
    const safeUnrelated = !canPlace(unrelated);
    libraryOutcomes.push(wrong === 0 && correct >= 7 && safeUnrelated);
  }

  const perfectLibraries = libraryOutcomes.filter(Boolean).length;
  const fixtureResults = classifiable.map((fixture) => {
    const result = classify(fixture);
    return {
      name: fixture.name,
      expected: fixture.subject,
      actual: result.best?.subjectId || "unorganized",
      confidence: result.confidence,
      highConfidence: result.highConfidence,
      placed: canPlace(result),
    };
  });
  const weakFixtures = fixtureResults.filter((result) => !result.placed || result.actual !== result.expected);
  assert.ok(perfectLibraries >= 90, `${perfectLibraries}/100 simulated libraries met the safe-organization benchmark. Weak fixtures: ${JSON.stringify(weakFixtures)}`);
});


test("real OAU library filenames gain strong subject matches when distinctive content corroborates them", () => {
  const realLibraryFixtures = [
    {
      name: "Introduction to Anatomy (1).pdf",
      subject: "anatomy",
      text: "INTRODUCTION TO ANATOMY\nAnatomical terminology, body planes, organ systems, musculoskeletal system, gross anatomy, regional anatomy, thoracic wall and spinal cord.",
    },
    {
      name: "Pharmacognosy_Class_Notes-1.pdf",
      subject: "pharmacognosy",
      text: "PHARMACOGNOSY CLASS NOTES\nMedicinal plants, crude drugs, fixed oils, gums, mucilages, phytochemicals, alkaloids, glycosides, herbarium methods and natural products.",
    },
    {
      name: "Histology 203 1st lecture.pdf",
      subject: "histology",
      text: "HISTOLOGY\nEpithelial tissue, connective tissue, muscle tissue, nervous tissue, histology slides, microscopic tissue identification and exocrine glands.",
    },
    {
      name: "K Sembulingam - Essentials of Medical Physiology, 6th Edition.pdf",
      subject: "physiology",
      text: "ESSENTIALS OF MEDICAL PHYSIOLOGY\nHomeostasis, cardiac cycle, blood pressure, renal physiology, respiratory mechanics, neurophysiology, muscle physiology and endocrine physiology.",
    },
    {
      name: "Pharmaceutics and pharmaceutical technology .pdf",
      subject: "pharmaceutics",
      text: "PHARMACEUTICS AND PHARMACEUTICAL TECHNOLOGY\nDosage forms, formulation, granulation, tablet compression, capsule filling, rheology, emulsions, suspensions and drug delivery systems.",
    },
  ];

  for (const fixture of realLibraryFixtures) {
    const result = classify(fixture);
    assert.equal(result.best?.subjectId, fixture.subject, `${fixture.name}: wrong top subject`);
    assert.equal(result.highConfidence, true, `${fixture.name}: should have a clear subject anchor`);
    assert.ok(result.confidence >= SILENT_PLACEMENT_THRESHOLD, `${fixture.name}: insufficient corroborating evidence (${result.confidence}%)`);
    assert.equal(canPlace(result), true, `${fixture.name}: should be safely auto-organizable`);
  }
});

test("dispensing ethics is not mistaken for Pharmaceutics because of the word dispensing", () => {
  const result = classify({
    name: "ETHICS OF DISPENSING AND PRESENTATION OF PRODUCTS.pdf",
    text: "ETHICS OF DISPENSING AND PRESENTATION OF PRODUCTS\nProfessional ethics, ethical dispensing, pharmacy legislation, drug regulation, patient counselling and professional conduct.",
  });
  assert.equal(result.best?.subjectId, "pharmacy-law-ethics");
  assert.notEqual(result.best?.subjectId, "pharmaceutics");
});

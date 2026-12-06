export function isConfirmedNonPharmaceutical(evidence = {}) {
  const titles = Array.isArray(evidence.titles) ? evidence.titles.filter(Boolean) : [];
  const topics = Array.isArray(evidence.topics) ? evidence.topics.filter(Boolean) : [];
  const courseCodes = Array.isArray(evidence.courseCodes) ? evidence.courseCodes.filter(Boolean) : [];
  const subjectCandidates = Array.isArray(evidence.subjectCandidates) ? evidence.subjectCandidates.filter(Boolean) : [];
  const literalEvidence = String(evidence.evidence || evidence.summary || "").trim();
  return String(evidence.documentType || "").toLowerCase() === "other" &&
    String(evidence.pharmaceuticalRelevance || "").toLowerCase() === "non-pharmaceutical" &&
    Number(evidence.pharmaceuticalRelevanceConfidence) >= 100 &&
    Number(evidence.confidence) >= 100 &&
    titles.length > 0 &&
    topics.length > 0 &&
    literalEvidence.length >= 30 &&
    courseCodes.length === 0 &&
    subjectCandidates.length === 0;
}

export function hasReliableVisualEvidence(result) {
  if (!result || result.status === "failed" || result.status === "consent-required") return false;
  const evidence = result.evidence || {};
  const hasStructuredEvidence = Boolean(
    (evidence.courseCodes || []).length
    || (evidence.titles || []).length
    || (evidence.topics || []).length
    || (evidence.documentType && evidence.documentType !== "uncertain")
    || evidence.isQuestionHeavy === true
  );
  const isExplicitPastQuestion = evidence.documentType === "past-question"
    || evidence.isQuestionHeavy === true;
  if (isExplicitPastQuestion) return true;
  return Number(result.confidence) >= 55
    && (Boolean(String(result.text || "").trim()) || hasStructuredEvidence);
}

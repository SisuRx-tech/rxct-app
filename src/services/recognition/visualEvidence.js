export function hasReliableVisualEvidence(result) {
  if (!result || result.status === "failed" || result.status === "consent-required") return false;

  const evidence = result.evidence || {};
  const courseCodes = Array.isArray(evidence.courseCodes) ? evidence.courseCodes.filter(Boolean) : [];
  const titles = Array.isArray(evidence.titles) ? evidence.titles.filter(Boolean) : [];
  const topics = Array.isArray(evidence.topics) ? evidence.topics.filter(Boolean) : [];
  const confidence = Number(result.confidence) || 0;
  const isExplicitPastQuestion = evidence.documentType === "past-question"
    || evidence.isQuestionHeavy === true;

  // A single extracted code or topic is not enough. Independent structured
  // signals can, however, be more trustworthy than the model's self-reported
  // confidence number, especially for short handwritten/scanned documents.
  const corroboratedCourseIdentity = courseCodes.length > 0
    && (titles.length > 0 || topics.length >= 2)
    && confidence >= 35;
  const corroboratedTitleAndTopics = titles.length > 0
    && topics.length >= 2
    && confidence >= 40;
  const corroboratedTopics = topics.length >= 3 && confidence >= 50;

  if (isExplicitPastQuestion) return true;
  if (corroboratedCourseIdentity || corroboratedTitleAndTopics || corroboratedTopics) return true;

  return confidence >= 55 && Boolean(String(result.text || "").trim());
}

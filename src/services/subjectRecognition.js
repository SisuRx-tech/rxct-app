import { RXCT_SUBJECTS } from "../../data/rxctSubjects.js";

const normalize = (value = "") => String(value)
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();

function includesPhrase(haystack, phrase) {
  const text = ` ${normalize(haystack)} `;
  const needle = normalize(phrase);
  return Boolean(needle && text.includes(` ${needle} `));
}

function uniqueTerms(values) {
  return [...new Set(values.flatMap((value) => normalize(value).split(" ")).filter((term) => term.length > 3))];
}

function getProfileLevel(profile = {}) {
  const match = String(profile.level || profile.part || "").match(/\d+/);
  return match ? Number(match[0]) : null;
}

function getProfileSemester(profile = {}) {
  const value = String(profile.semester || "").toLowerCase();
  return /first|harmattan/.test(value) ? "harmattan"
    : /second|rain/.test(value) ? "rain" : "";
}

function scoreSubject(subject, document, profile) {
  const text = String(document.text || document.content || document.extractedText || "");
  const filename = String(document.filename || document.name || "");
  const firstLines = text.split(/\r?\n/).filter(Boolean).slice(0, 24).join(" ");
  const headings = text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 2 && line.length < 150)
    .slice(0, 45)
    .join(" ");
  const titlePhrases = [subject.name, ...subject.aliases];
  const titleInText = titlePhrases.some((phrase) => includesPhrase(text, phrase));
  const titleInHeading = titlePhrases.some((phrase) => includesPhrase(headings, phrase));
  const titleInFilename = titlePhrases.some((phrase) => includesPhrase(filename, phrase));
  const titleInFrontMatter = titlePhrases.some((phrase) => includesPhrase(firstLines, phrase));

  const topicPhrases = subject.curriculumTopics || subject.keywords;
  const matchedPhrases = topicPhrases.filter((phrase) => includesPhrase(text, phrase));
  const matchedHeadings = topicPhrases.filter((phrase) => includesPhrase(headings, phrase));
  const matchedFilenameTerms = uniqueTerms(topicPhrases).filter((term) => includesPhrase(filename, term));
  const topicCoverage = topicPhrases.length ? matchedPhrases.length / topicPhrases.length : 0;
  const matchedDistinctive = [...new Set(matchedPhrases.flatMap((phrase) => uniqueTerms([phrase])))];

  let score = 0;
  if (titleInHeading) score += 0.62;
  else if (titleInFrontMatter) score += 0.55;
  else if (titleInText) score += 0.43;
  if (titleInFilename) score += 0.22;
  score += Math.min(0.34, matchedPhrases.length * 0.055);
  score += Math.min(0.12, matchedHeadings.length * 0.04);
  score += Math.min(0.06, matchedFilenameTerms.length * 0.02);

  const level = getProfileLevel(profile);
  const semester = getProfileSemester(profile);
  const curriculumContextMatch = subject.curriculumCourses.some((course) =>
    (!level || Number(course.level) === level) &&
    (!semester || course.semester === semester),
  );
  const curriculumLevelMatch = Boolean(level && subject.curriculumCourses.some((course) => Number(course.level) === level));
  if (curriculumLevelMatch) score += 0.025;
  if (curriculumContextMatch && semester) score += 0.025;

  // Penalise a generic mention of a subject in a different chapter. A
  // recognizable title or several distinct subject terms must corroborate it.
  const evidenceCount = matchedPhrases.length;
  const anchored = titleInHeading || titleInFrontMatter || titleInFilename;
  const sufficientlyDistinctive = evidenceCount >= 3 && matchedDistinctive.length >= 5;
  if (!anchored && !sufficientlyDistinctive) score *= 0.62;

  return {
    subjectId: subject.id,
    name: subject.name,
    score: Math.min(1, score),
    curriculumStatus: subject.curriculumStatus,
    curriculumCourses: subject.curriculumCourses,
    evidence: {
      titleMatch: titleInText,
      headingMatch: titleInHeading,
      filenameMatch: titleInFilename,
      matchedTopics: matchedPhrases.slice(0, 12),
      matchedHeadings: matchedHeadings.slice(0, 8),
    },
  };
}

export function recognizeSubject(document, profile = {}) {
  const ranked = RXCT_SUBJECTS
    .map((subject) => scoreSubject(subject, document, profile))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0] || null;
  const second = ranked[1] || null;
  const gap = best ? best.score - (second?.score || 0) : 0;
  const highConfidence = Boolean(
    best && best.score >= 0.58 && gap >= 0.09 &&
    (best.evidence.headingMatch || best.evidence.filenameMatch ||
      best.evidence.matchedTopics.length >= 4),
  );
  const suggestions = ranked
    .filter((candidate) => candidate.score >= 0.22)
    .slice(0, 5);
  return {
    best: best && best.score >= 0.2 ? best : null,
    suggestions,
    confidence: best ? Math.round(best.score * 100) : 0,
    highConfidence,
    ambiguous: Boolean(best && second && second.score >= 0.3 && gap < 0.09),
    noMatch: !best || best.score < 0.2,
  };
}

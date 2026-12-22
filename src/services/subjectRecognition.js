import { RXCT_SUBJECTS } from "../data/rxctSubjects.js";
import { OAU_BPHARM_COURSES, OAU_PHARMD_COURSES } from "../data/oauPharmdCourses.js";
import { OAU_PHARMD_COURSE_KNOWLEDGE } from "../data/oauPharmdCourseKnowledge.js";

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

// These are not hard exclusions: a document may legitimately discuss both
// areas. They only prevent a shared keyword from silently winning when the
// title/front matter explicitly identifies a neighbouring subject.
const SUBJECT_CONFLICTS = Object.freeze({
  anatomy: ["histology", "neuroanatomy"],
  neuroanatomy: ["anatomy", "histology"],
  histology: ["anatomy", "neuroanatomy"],
  pharmacology: ["pharmacotherapeutics", "clinical pharmacy"],
  pharmacotherapeutics: ["pharmacology", "clinical pharmacy"],
  pharmaceutics: ["pharmaceutical chemistry", "pharmaceutical analysis"],
  "pharmaceutical chemistry": ["pharmaceutics", "pharmaceutical analysis"],
  "pharmaceutical analysis": ["pharmaceutical chemistry", "pharmaceutics"],
});

function getProfileLevel(profile = {}) {
  const match = String(profile.level || profile.part || "").match(/\d+/);
  return match ? Number(match[0]) : null;
}

function getProfileSemester(profile = {}) {
  const value = String(profile.semester || "").toLowerCase();
  return /first|harmattan/.test(value) ? "harmattan"
    : /second|rain/.test(value) ? "rain" : "";
}

export function getSubjectProfilePrior(subject, profile = {}, evidenceScore = 0) {
  if (Number(evidenceScore) < 0.2) return 0;
  const selectedCourseIds = new Set(Array.isArray(profile.selectedCourseIds) ? profile.selectedCourseIds : []);
  if (subject.curriculumCourses.some((course) => selectedCourseIds.has(course.id))) return 0.025;

  const level = getProfileLevel(profile);
  const semester = getProfileSemester(profile);
  if (level && semester && subject.curriculumCourses.some((course) =>
    Number(course.level) === level && course.semester === semester,
  )) return 0.015;
  if (level && subject.curriculumCourses.some((course) => Number(course.level) === level)) return 0.005;
  return 0;
}

function scoreSubject(subject, document) {
  const text = String(document.text || document.content || document.extractedText || "");
  const filename = String(document.filename || document.name || "");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const firstLines = lines.slice(0, 12).join(" ");
  const headings = lines
    .filter((line) => line.length > 2 && line.length < 150)
    .slice(0, 45);
  const earlyHeadings = headings.slice(0, 12).join(" ");
  const laterHeadings = headings.slice(12).join(" ");
  const titlePhrases = [subject.name, ...subject.aliases];
  const titleInEarlyHeading = titlePhrases.some((phrase) => includesPhrase(earlyHeadings, phrase));
  const titleInLaterHeading = titlePhrases.some((phrase) => includesPhrase(laterHeadings, phrase));
  const titleInFilename = titlePhrases.some((phrase) => includesPhrase(filename, phrase));
  const titleInFrontMatter = titlePhrases.some((phrase) => includesPhrase(firstLines, phrase));
  const titleInText = titlePhrases.some((phrase) => includesPhrase(text, phrase));
  // A unique OAU course code is a strong anchor. Shared codes (e.g. ANA 203)
  // may only disambiguate a subject when that subject is explicitly named in
  // the filename; this prevents the shared code from choosing Anatomy over
  // Histology (or vice versa) on its own.
  const openingIdentity = `${filename} ${firstLines}`;
  const courseCodeMatch = (subject.courseCodes || []).some((code) => {
    const owners = RXCT_SUBJECTS.filter((candidate) => (candidate.courseCodes || []).includes(code));
    return includesPhrase(openingIdentity, code) &&
      (owners.length === 1 || titleInFilename);
  });

  const topicPhrases = subject.curriculumTopics || subject.keywords;
  const matchedPhrases = topicPhrases.filter((phrase) => includesPhrase(text, phrase));
  const matchedEarlyHeadings = topicPhrases.filter((phrase) => includesPhrase(earlyHeadings, phrase));
  const matchedLaterHeadings = topicPhrases.filter((phrase) => includesPhrase(laterHeadings, phrase));
  const matchedFilenameTerms = uniqueTerms(topicPhrases).filter((term) => includesPhrase(filename, term));
  const matchedDistinctive = [...new Set(matchedPhrases.flatMap((phrase) => uniqueTerms([phrase])))];
  const conflictingTitles = (SUBJECT_CONFLICTS[normalize(subject.name)] || [])
    .filter((name) => [firstLines, filename].some((value) => includesPhrase(value, name)));

  // The document's opening/title block and filename identify its primary
  // subject. Later headings are useful corroboration, but may describe a
  // different chapter or a cross-disciplinary section inside the same file.
  let score = 0;
  // Keep the 90% silent-placement threshold. Improve evidence composition:
  // explicit filename identity is valuable, but still needs corroboration
  // from distinctive document content before automatic placement.
  if (courseCodeMatch) score += 0.68;
  if (titleInEarlyHeading) score += courseCodeMatch ? 0.12 : 0.66;
  else if (titleInFrontMatter) score += courseCodeMatch ? 0.10 : 0.59;
  else if (titleInFilename) score += courseCodeMatch ? 0.16 : 0.76;
  else if (titleInLaterHeading && !courseCodeMatch) score += 0.20;
  else if (titleInText) score += 0.10;

  score += Math.min(0.22, matchedPhrases.length * 0.035);
  score += Math.min(0.12, matchedEarlyHeadings.length * 0.04);
  score += Math.min(0.08, matchedLaterHeadings.length * 0.02);
  score += Math.min(0.06, matchedFilenameTerms.length * 0.02);
  if (conflictingTitles.length) score -= 0.28;

  const earlyAnchor = courseCodeMatch || titleInEarlyHeading || titleInFrontMatter || titleInFilename;
  const sufficientlyDistinctive = matchedPhrases.length >= 3 && matchedDistinctive.length >= 5;
  if (!earlyAnchor && !sufficientlyDistinctive) score *= 0.62;

  return {
    subjectId: subject.id,
    name: subject.name,
    score: Math.min(1, score),
    evidenceScore: Math.min(1, score),
    curriculumStatus: subject.curriculumStatus,
    curriculumCourses: subject.curriculumCourses,
    evidence: {
      titleMatch: titleInText,
      headingMatch: titleInEarlyHeading || titleInLaterHeading,
      filenameMatch: titleInFilename,
      matchedTopics: matchedPhrases.slice(0, 12),
      matchedHeadings: [...matchedEarlyHeadings, ...matchedLaterHeadings].slice(0, 8),
      primaryTitleMatch: titleInEarlyHeading || titleInFrontMatter || titleInFilename,
      courseCodeMatch,
      laterSectionTitleMatch: titleInLaterHeading,
      conflictingTitles,
    },
  };
}

function scoreCourse(course, document, profile = {}) {
  const text = String(document.text || document.content || document.extractedText || "");
  const filename = String(document.filename || document.name || "");
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const opening = `${filename} ${lines.slice(0, 14).join(" ")}`;
  const title = String(course.title || "");
  const codeMatch = includesPhrase(opening, course.code);
  const titleMatch = includesPhrase(opening, title);
  const filenameTitleMatch = includesPhrase(filename, title);
  const topics = OAU_PHARMD_COURSE_KNOWLEDGE[course.code]?.topics || [];
  const matchedTopics = topics.filter((topic) => includesPhrase(text, topic));
  let score = 0;
  if (codeMatch) score += 0.72;
  if (filenameTitleMatch) score += 0.22;
  else if (titleMatch) score += 0.48;
  score += Math.min(0.34, matchedTopics.length * 0.025);
  const selected = new Set(Array.isArray(profile.selectedCourseIds) ? profile.selectedCourseIds : []);
  if (selected.has(course.id)) score += 0.025;
  if (Number(profile.level) === Number(course.level)) score += 0.008;
  if (profile.semester && profile.semester === course.semester) score += 0.008;
  return {
    courseId: course.id,
    courseCode: course.code,
    courseTitle: course.title,
    score: Math.min(1, score),
    evidenceScore: Math.min(1, score),
    evidence: { codeMatch, titleMatch, filenameTitleMatch, matchedTopics: matchedTopics.slice(0, 16) },
  };
}

const ACADEMIC_DOMAIN_TERMS = new Set([
  "biology", "biochemistry", "microbiology", "pharmacology", "pharmacokinetics",
  "pharmacognosy", "pharmaceutics", "pharmacy", "pharmaceutical", "pathology",
  "toxicology", "immunology", "therapeutics", "genetics", "genomics", "biotechnology",
  "botany", "epidemiology", "statistics", "biostatistics", "radiopharmacy",
  "molecular", "histology", "histopathology", "virology", "parasitology",
  "haematology", "hematology", "oncology", "dermatology", "cardiology",
  "nephrology", "neurology", "endocrinology", "veterinary", "radiology",
]);

function externalSubjectCandidate(document) {
  const filename = String(document.filename || document.name || "")
    .replace(/\.[a-z0-9]{1,8}$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b(lecture notes?|class notes?|notes?|handout|slides?|textbook|document|chapter|material)\b/gi, " ")
    .replace(/\s+/g, " ").trim();
  const lines = String(document.text || document.content || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[PDF_PAGE\s+\d+\]\s*/i, "").trim())
    .filter((line) => line.length >= 4 && line.length <= 80);
  const heading = lines.find((line) =>
    !/^(contents|table of contents|chapter \d+|introduction|references|index)$/i.test(line) &&
    !/\b[A-Z]{2,5}\s*\d{3}\b/i.test(line),
  ) || "";
  const candidates = [
    { value: heading, anchored: true },
    { value: filename, anchored: true },
  ];
  for (const candidate of candidates) {
    const cleaned = candidate.value.replace(/\s+/g, " ").trim();
    if (!cleaned || cleaned.length > 64) continue;
    const words = normalize(cleaned).split(" ").filter(Boolean);
    if (!words.length || words.length > 6) continue;
    const domainSignal = words.some((word) => ACADEMIC_DOMAIN_TERMS.has(word));
    if (!domainSignal) continue;
    const slug = words.join("-");
    return {
      subjectId: `external-${slug}`,
      name: words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" "),
      score: 0.82,
      evidenceScore: 0.82,
      curriculumStatus: "external-reference",
      curriculumCourses: [],
      evidence: {
        titleMatch: true,
        headingMatch: candidate.value === heading && Boolean(heading),
        filenameMatch: candidate.value === filename && Boolean(filename),
        externalSubjectCandidate: true,
        matchedTopics: [],
        matchedHeadings: [],
        source: candidate.value === heading ? "document-heading" : "filename",
      },
    };
  }
  return null;
}

export function recognizeSubject(document, profile = {}) {
  const visualEvidence = document.visualEvidence || document.evidence || {};
  const evidenceText = [
    ...(Array.isArray(visualEvidence.titles) ? visualEvidence.titles : []),
    ...(Array.isArray(visualEvidence.topics) ? visualEvidence.topics : []),
    visualEvidence.summary || "",
  ].filter(Boolean).join("\n");
  const enrichedDocument = {
    ...document,
    text: [document.text || document.content || document.extractedText || "", evidenceText].filter(Boolean).join("\n"),
  };
  // Programme scope is a hard boundary for course assignment. PharmD is the
  // safe default so a missing/legacy profile can never receive a BPharm code.
  const programmeCourses = String(profile.programme || "PharmD").toLowerCase() === "bpharm"
    ? OAU_BPHARM_COURSES
    : OAU_PHARMD_COURSES;
  const courseCandidates = programmeCourses
    .map((course) => scoreCourse(course, enrichedDocument, profile))
    .sort((a, b) => b.score - a.score);
  const candidateMap = new Map(
    (Array.isArray(visualEvidence.subjectCandidates) ? visualEvidence.subjectCandidates : [])
      .map((candidate) => {
        const name = normalize(candidate?.name || candidate?.subject || "");
        const id = String(candidate?.subjectId || candidate?.id || "").trim();
        const subject = RXCT_SUBJECTS.find((item) => item.id === id || normalize(item.name) === name);
        return subject ? [subject.id, Math.max(0, Math.min(1, Number(candidate.confidence) > 1
          ? Number(candidate.confidence) / 100
          : Number(candidate.confidence) || 0))] : null;
      })
      .filter(Boolean),
  );
  const candidates = RXCT_SUBJECTS
    .map((subject) => {
      const result = scoreSubject(subject, enrichedDocument);
      const candidateConfidence = candidateMap.get(subject.id) || 0;
      const evidenceScore = Math.min(0.98, Math.max(result.evidenceScore, candidateConfidence * 0.92));
      const profilePrior = getSubjectProfilePrior(subject, profile, evidenceScore);
      return {
        ...result,
        evidenceScore,
        profilePrior,
        score: Math.min(1, evidenceScore + profilePrior),
        evidence: candidateConfidence > result.evidenceScore
          ? { ...result.evidence, modelSubjectCandidate: true }
          : result.evidence,
      };
    });
  const evidenceRanked = [...candidates].sort((a, b) => b.evidenceScore - a.evidenceScore);
  const strongestEvidence = evidenceRanked[0]?.evidenceScore || 0;
  const nearTieIds = new Set(evidenceRanked
    .filter((candidate) => strongestEvidence - candidate.evidenceScore <= 0.12)
    .map((candidate) => candidate.subjectId));
  const ranked = [
    ...evidenceRanked.filter((candidate) => nearTieIds.has(candidate.subjectId))
      .sort((a, b) => b.score - a.score),
    ...evidenceRanked.filter((candidate) => !nearTieIds.has(candidate.subjectId)),
  ];
  const bestKnown = ranked[0] || null;
  const best = bestKnown && bestKnown.score >= 0.2
    ? bestKnown
    : externalSubjectCandidate(document);
  const second = bestKnown && best === bestKnown ? ranked[1] || null : bestKnown;
  const evidenceGap = best && second
    ? best.evidenceScore - second.evidenceScore
    : best?.evidenceScore || 0;
  const clearExternalSubject = Boolean(best?.evidence?.externalSubjectCandidate && (best.evidence.headingMatch || best.evidence.filenameMatch));
  const hasExplicitAnchor = Boolean(
    best?.evidence?.primaryTitleMatch || best?.evidence?.filenameMatch || best?.evidence?.courseCodeMatch,
  );
  const highConfidence = Boolean(
    best && best.evidenceScore >= 0.58 &&
    (hasExplicitAnchor || evidenceGap >= 0.09 || clearExternalSubject) &&
    (hasExplicitAnchor || best.evidence.matchedTopics.length >= 4 ||
      (best.evidence.modelSubjectCandidate && best.evidenceScore >= 0.72) || clearExternalSubject),
  );
  const suggestions = (best && bestKnown !== best
    ? [best, ...ranked.filter((candidate) => candidate.score >= 0.22)]
    : ranked.filter((candidate) => candidate.score >= 0.22))
    .slice(0, 5);
  return {
    best: best && best.score >= 0.2 ? best : null,
    suggestions,
    confidence: best ? Math.round(best.evidenceScore * 100) : 0,
    highConfidence,
    ambiguous: Boolean(best && second && second.evidenceScore >= 0.3 && evidenceGap < 0.09),
    noMatch: !best || best.score < 0.2,
    bestCourse: courseCandidates[0] || null,
    courseCandidates: courseCandidates.slice(0, 8),
  };
}

export function buildSubjectCatalog(subjects = RXCT_SUBJECTS) {
  const catalog = new Map();
  for (const subject of subjects || []) {
    const id = String(subject?.id || "").trim();
    const name = String(subject?.name || "").trim();
    if (id && name && !catalog.has(id)) catalog.set(id, { id, name });
  }
  return [...catalog.values()];
}

export function buildGeminiBatchSubjectPayload(documents = []) {
  return {
    subjects: buildSubjectCatalog((documents || []).flatMap((document) => document?.subjects || [])),
  };
}

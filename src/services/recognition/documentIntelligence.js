import { OAU_PHARMD_COURSE_KNOWLEDGE } from "../../data/oauPharmdCourseKnowledge.js";

const STOP_WORDS = new Set([
  "and", "the", "for", "with", "from", "into", "this", "that",
  "course", "study", "introduction", "general", "basic", "part",
  "semester", "department", "university", "lecture", "notes",
  "document", "pdf", "pharmacy", "science"
]);
const COURSE_CODE_PATTERN = /\b[a-z]{2,5}\s*\d{3}[a-z]?\b/gi;
const IMMEDIATE_TEXT_LIMIT = 12_000;
const PROFILE_FINGERPRINT_VERSION = "profiles-v1";

const normalize = (value = "") =>
  String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

function canonicalToken(value) {
  const token = String(value || "");
  if (token.length < 5) return token;
  if (token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ses")) return `${token.slice(0, -3)}sis`;
  if (token.endsWith("s") && !/(ss|us|is)$/.test(token)) return token.slice(0, -1);
  return token;
}

const normalizeForMatching = (value = "") => normalize(value)
  .split(/\s+/)
  .filter(Boolean)
  .map(canonicalToken)
  .join(" ");

const tokens = (value = "") =>
  [...new Set(
    normalize(value)
      .split(/\s+/)
      .map(canonicalToken)
      .filter((word) => word.length > 2 && !STOP_WORDS.has(word))
  )];

const tokensFromNormalized = (value = "") =>
  [...new Set(
    String(value)
      .split(/\s+/)
      .map(canonicalToken)
      .filter((word) => word.length > 2 && !STOP_WORDS.has(word))
  )];

const asArray = (value) =>
  Array.isArray(value) ? value : value ? [value] : [];

const courseProfilesCache = new WeakMap();

function getCourseCode(course) {
  return course.code || course.courseCode || course.course_code || "";
}

function getCourseTitle(course) {
  return course.title || course.name || course.courseTitle ||
    course.course_title || "";
}

function getCourseTopics(course) {
  const code = getCourseCode(course).toUpperCase().trim();
  const verifiedKnowledge =
    OAU_PHARMD_COURSE_KNOWLEDGE[code]?.topics || [];

  return [
    ...asArray(course.keywords),
    ...asArray(course.aliases),
    ...asArray(course.topics),
    ...asArray(course.description),
    ...asArray(course.courseContents),
    ...asArray(course.course_contents),
    ...asArray(course.learningOutcomes),
    ...asArray(course.learning_outcomes),
    ...verifiedKnowledge,
  ].join(" ");
}

function getCourseTopicPhrases(course) {
  const code = getCourseCode(course).toUpperCase().trim();
  const verifiedKnowledge = OAU_PHARMD_COURSE_KNOWLEDGE[code]?.topics || [];
  return [
    ...asArray(course.keywords),
    ...asArray(course.aliases),
    ...asArray(course.topics),
    ...asArray(course.description),
    ...asArray(course.courseContents),
    ...asArray(course.course_contents),
    ...asArray(course.learningOutcomes),
    ...asArray(course.learning_outcomes),
    ...verifiedKnowledge,
  ]
    .map((phrase) => normalizeForMatching(phrase))
    .filter((phrase) => phrase.split(" ").length >= 2);
}

function getCourseAliases(course) {
  return asArray(course.aliases || course.abbreviations || course.alternateTitles);
}

function containsCode(text, code) {
  return containsNormalizedCode(normalize(text), code);
}

function containsNormalizedCode(normalizedText, code) {
  const normalizedCode = normalize(code);
  if (!normalizedCode) return false;

  const pattern = normalizedCode
    .split(" ")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s\\-/]+");

  return new RegExp(`(^|[^a-z0-9])${pattern}($|[^a-z0-9])`, "i")
    .test(String(normalizedText || "").replace(/[_]/g, " "));
}

function matchesCourseCodeVariant(sourceText, code) {
  const parts = normalize(code).split(" ");
  if (parts.length !== 2) return false;
  const letters = parts[0].replace(/[^a-z]/gi, "");
  const digits = parts[1].replace(/[^0-9a-z]/gi, "");
  if (!letters || !digits) return false;
  const separators = "[\\s_\\-/]*";
  const pattern = `${letters}${separators}${[...digits].join(separators)}`;
  return new RegExp(`(^|[^a-z0-9])${pattern}($|[^a-z0-9])`, "i").test(sourceText);
}

function containsNormalizedPhrase(normalizedText, phrase) {
  if (!normalizedText || !phrase) return false;
  return ` ${normalizedText} `.includes(` ${phrase} `);
}

function overlapScore(documentTokens, referenceTokens) {
  if (!referenceTokens.length) return 0;

  const matches = referenceTokens.filter((word) =>
    documentTokens.has(word)
  );

  return {
    score: matches.length / referenceTokens.length,
    matches,
  };
}

function buildCourseProfiles(courses = []) {
  if (Array.isArray(courses) && courseProfilesCache.has(courses)) {
    return courseProfilesCache.get(courses);
  }

  const profiles = courses.map((course) => {
    const title = getCourseTitle(course);
    const aliases = getCourseAliases(course);
    const topicTokens = tokens(getCourseTopics(course));
    const topicPhrases = [...new Set(getCourseTopicPhrases(course))];
    return {
      course,
      code: getCourseCode(course),
      normalizedCode: normalize(getCourseCode(course)),
      title,
      aliases,
      normalizedTitle: normalizeForMatching(title),
      normalizedAliases: aliases.map((alias) => normalizeForMatching(alias)),
      titleTokens: tokens(title),
      topicTokens,
      topicPhrases,
    };
  });

  const frequencies = new Map();
  profiles.forEach((profile) => {
    [...new Set(profile.topicTokens)].forEach((token) => {
      frequencies.set(token, (frequencies.get(token) || 0) + 1);
    });
  });

  const phraseFrequencies = new Map();
  profiles.forEach((profile) => {
    profile.topicPhrases.forEach((phrase) => {
      phraseFrequencies.set(phrase, (phraseFrequencies.get(phrase) || 0) + 1);
    });
  });

  const totalCourses = Math.max(1, profiles.length);
  const result = profiles.map((profile) => {
    const weights = new Map(profile.topicTokens.map((token) => [
      token,
      Math.log((totalCourses + 1) / ((frequencies.get(token) || 0) + 1)) + 1,
    ]));
    const phraseWeights = new Map(profile.topicPhrases.map((phrase) => [
      phrase,
      Math.log((totalCourses + 1) / ((phraseFrequencies.get(phrase) || 0) + 1)) + 1,
    ]));
    return { ...profile, topicWeights: weights, phraseWeights };
  });

  if (Array.isArray(courses)) courseProfilesCache.set(courses, result);
  return result;
}

function compactHash(value, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function getCourseProfileFingerprint(courses = []) {
  const profiles = buildCourseProfiles(courses)
    .map((profile) => [
      profile.course.id || "",
      profile.normalizedCode,
      profile.normalizedTitle,
      profile.normalizedAliases,
      profile.topicTokens,
      profile.course.level || profile.course.academicLevel || "",
      profile.course.semester || "",
    ])
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  const serialized = `${PROFILE_FINGERPRINT_VERSION}|${JSON.stringify(profiles)}`;
  return `${serialized.length}:${compactHash(serialized)}:${compactHash(serialized, 2654435761)}`;
}

function extractDocumentText(document = {}) {
  return [
    document.text,
    document.content,
    document.extractedText,
    document.extracted_text,
  ].filter(Boolean).join("\n");
}

function splitDocumentPages(text) {
  const markedPages = [...String(text || "").matchAll(/\[PDF_PAGE\s+(\d+)\]([\s\S]*?)(?=\[PDF_PAGE\s+\d+\]|$)/gi)]
    .map((match) => match[2].trim())
    .filter(Boolean);
  return markedPages.length ? markedPages : [String(text || "")];
}

function buildDocumentFeatures(document = {}, courses = [], options = {}) {
  const sourceText = extractDocumentText(document);
  const textLimit = Number(options.textLimit) > 0
    ? Math.min(IMMEDIATE_TEXT_LIMIT, Number(options.textLimit))
    : sourceText.length;
  const text = sourceText.slice(0, textLimit);
  const normalizedText = normalizeForMatching(text);
  const pageSections = splitDocumentPages(text);
  const lines = text.split(/\r?\n/).filter(Boolean).slice(0, 60);
  const metadataText = lines
    .filter((line) => /^\[pdf_title\]/i.test(line))
    .join(" ")
    .replace(/^\[pdf_title\]\s*/i, "");
  const headingText = pageSections
    .flatMap((page) => page.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 6))
    .filter((line) => line.length < 180)
    .slice(0, 40)
    .join(" ");
  const frontMatterText = pageSections.slice(0, 3).join(" ");
  const filename = normalize(document.filename || document.name || "");
  const identityText = `${normalizedText} ${normalizeForMatching(filename)}`;
  const documentCodes = new Set(
    (identityText.match(COURSE_CODE_PATTERN) || []).map((code) => normalize(code)),
  );
  const courseCodeMatches = new Set(courses.filter((course) =>
    documentCodes.has(normalize(getCourseCode(course))) ||
    matchesCourseCodeVariant(`${sourceText}\n${document.filename || document.name || ""}`, getCourseCode(course)),
  ));

  return {
    text,
    normalizedText,
    documentTokens: new Set(tokensFromNormalized(normalizedText)),
    headingTokens: new Set(tokens(headingText)),
    normalizedHeadingText: normalizeForMatching(headingText),
    normalizedFrontMatterText: normalizeForMatching(frontMatterText),
    pageSections,
    metadataTokens: new Set(tokens(metadataText)),
    normalizedMetadataText: normalizeForMatching(metadataText),
    filenameTokens: new Set(tokensFromNormalized(normalizeForMatching(filename))),
    courseCodeMatches,
    sourceTextLength: sourceText.length,
    analyzedTextLength: text.length,
  };
}

function scoreCourseCandidate(document, course, context = {}) {
  const features = context.documentFeatures || buildDocumentFeatures(document, context.courses || []);
  const {
    normalizedText,
    documentTokens,
    headingTokens,
    normalizedHeadingText,
    normalizedFrontMatterText,
    pageSections,
    metadataTokens,
    normalizedMetadataText,
    filenameTokens,
    courseCodeMatches,
  } = features;

  const profile = context.profile || buildCourseProfiles([course])[0];
  const {
    titleTokens,
    topicTokens,
    topicPhrases,
    topicWeights,
    phraseWeights,
    normalizedTitle,
    normalizedAliases,
  } = profile;

  const codeMatch = context.documentFeatures
    ? courseCodeMatches.has(course)
    : containsNormalizedCode(normalizedText, profile.code);
  const titleEvidence = overlapScore(documentTokens, titleTokens);
  const titlePhraseMatch = containsNormalizedPhrase(normalizedText, normalizedTitle);
  const headingTitleMatch = containsNormalizedPhrase(normalizedHeadingText, normalizedTitle);
  const frontMatterTitleMatch = containsNormalizedPhrase(normalizedFrontMatterText, normalizedTitle);
  const metadataTitleMatch = containsNormalizedPhrase(normalizedMetadataText, normalizedTitle);
  const aliasPhraseMatch = normalizedAliases.some((alias) =>
    containsNormalizedPhrase(normalizedText, alias),
  );

  const matchedTopicTokens = topicTokens.filter((token) => documentTokens.has(token));
  const metadataTopicTokens = matchedTopicTokens.filter((token) => metadataTokens.has(token));
  const totalTopicWeight = topicTokens.reduce(
    (sum, token) => sum + (topicWeights.get(token) || 1),
    0,
  );
  const matchedTopicWeight = matchedTopicTokens.reduce(
    (sum, token) => sum + (topicWeights.get(token) || 1),
    0,
  );
  const topicScore = totalTopicWeight ? matchedTopicWeight / totalTopicWeight : 0;
  const hasComparisonCorpus = (context.courses || []).length > 1;
  const distinctiveTopicTokens = matchedTopicTokens.filter(
    (token) => !hasComparisonCorpus || (topicWeights.get(token) || 1) >= 1.35,
  );
  const distinctiveTopicScore = topicTokens.length
    ? Math.min(1, distinctiveTopicTokens.length / Math.max(4, Math.min(12, topicTokens.length * 0.35)))
    : 0;
  // Profile coverage measures completeness, which is useful for assignment but
  // too conservative for partial real-world notes. Evidence strength measures
  // how much distinctive material was actually observed, with diminishing
  // returns so repeated generic words cannot inflate a result.
  const distinctiveTopicWeight = distinctiveTopicTokens.reduce(
    (sum, token) => sum + (topicWeights.get(token) || 1),
    0,
  );
  const topicEvidenceScore = Math.min(1, matchedTopicWeight / 7);
  const distinctiveEvidenceScore = Math.min(1, distinctiveTopicWeight / 5);
  const distinctivePageHits = pageSections.filter((page) => {
    const pageTokens = new Set(tokensFromNormalized(normalizeForMatching(page)));
    return distinctiveTopicTokens.filter((token) => pageTokens.has(token)).length >= 2;
  }).length;
  const distinctivePageCoverage = pageSections.length
    ? Math.min(1, distinctivePageHits / Math.max(2, Math.min(4, pageSections.length)))
    : 0;

  const matchedTopicPhrases = topicPhrases.filter((phrase) =>
    containsNormalizedPhrase(normalizedText, phrase),
  );
  const distinctiveTopicPhrases = matchedTopicPhrases.filter((phrase) =>
    (phraseWeights.get(phrase) || 1) >= 1.35,
  );
  const totalPhraseWeight = topicPhrases.reduce(
    (sum, phrase) => sum + (phraseWeights.get(phrase) || 1),
    0,
  );
  const matchedPhraseWeight = matchedTopicPhrases.reduce(
    (sum, phrase) => sum + (phraseWeights.get(phrase) || 1),
    0,
  );
  const phraseScore = totalPhraseWeight ? matchedPhraseWeight / totalPhraseWeight : 0;
  const phraseEvidenceScore = Math.min(1, matchedPhraseWeight / 3.5);
  const topicCombinationScore = Math.min(1, distinctiveTopicPhrases.length / 3);
  const headingTopicPhrases = matchedTopicPhrases.filter((phrase) =>
    containsNormalizedPhrase(normalizedHeadingText, phrase),
  );

  // A small number of isolated matches is not enough to call a subject
  // meaningful. This prevents generic textbook passages (for example,
  // endocrine terms appearing in embryology) from becoming plausible course
  // suggestions without a real topic cluster.
  const subjectSpecificSignal = Boolean(
    codeMatch ||
    titlePhraseMatch ||
    metadataTitleMatch ||
    aliasPhraseMatch ||
    metadataTopicTokens.length >= 1 ||
    (titleEvidence.matches.length >= 1 && matchedTopicTokens.length >= 1) ||
    (distinctiveTopicTokens.length >= 2 && topicEvidenceScore >= 0.55) ||
    distinctiveTopicTokens.length >= 3 ||
    distinctiveTopicPhrases.length >= 2 ||
    topicCombinationScore >= 0.66
  );

  const headingEvidence = overlapScore(
    headingTokens,
    titleTokens
  );

  const filenameEvidence = overlapScore(
    filenameTokens,
    titleTokens
  );

  const otherCourseCodes = [...courseCodeMatches]
    .filter((candidate) => candidate !== course)
    .map((candidate) => getCourseCode(candidate));

  const documentLevel = Number(
    document.level || document.academicLevel || context.level || 0
  );
  const courseLevel = Number(course.level || course.academicLevel || 0);

  const levelMatch = Boolean(
    documentLevel && courseLevel && documentLevel === courseLevel
  );

  const documentSemester = normalize(
    document.semester || context.semester || ""
  );
  const courseSemester = normalize(course.semester || "");

  const semesterMatch = Boolean(
    documentSemester &&
    courseSemester &&
    documentSemester === courseSemester
  );

  const contextLevel = Number(context.profileLevel || 0);
  const contextSemester = normalize(context.profileSemester || "");
  const profileLevelMatch = Boolean(contextLevel && courseLevel && contextLevel === courseLevel);
  const profileSemesterMatch = Boolean(contextSemester && courseSemester && contextSemester === courseSemester);

  const contradictionPenalty = otherCourseCodes.length ? 0.65 : 0;
  // Identity evidence is deliberately stronger than generic vocabulary.
  // Shared terms such as microscopy or chemistry cannot win by themselves.
  const score = Math.max(0, Math.min(1,
    (codeMatch ? 0.52 : 0) +
    (titlePhraseMatch ? 0.34 : titleEvidence.score * 0.16) +
    (headingTitleMatch ? 0.08 : 0) +
    (frontMatterTitleMatch ? 0.08 : 0) +
    (metadataTitleMatch ? 0.10 : 0) +
    Math.min(0.08, metadataTopicTokens.length * 0.04) +
    (aliasPhraseMatch ? 0.28 : 0) +
    topicScore * 0.16 +
    topicEvidenceScore * 0.16 +
    distinctiveEvidenceScore * 0.16 +
    phraseScore * 0.08 +
    phraseEvidenceScore * 0.14 +
    topicCombinationScore * 0.12 +
    distinctivePageCoverage * 0.06 +
    Math.min(0.08, headingTopicPhrases.length * 0.04) +
    headingEvidence.score * 0.12 +
    filenameEvidence.score * 0.06 +
    (levelMatch ? 0.025 : 0) +
    (semesterMatch ? 0.025 : 0) +
    (profileLevelMatch ? 0.035 : 0) +
    (profileSemesterMatch ? 0.025 : 0) -
    contradictionPenalty
  ));

  const academicEvidenceScore = Math.max(0, Math.min(1,
    (titlePhraseMatch ? 0.34 : titleEvidence.score * 0.16) +
    (headingTitleMatch ? 0.08 : 0) +
    (frontMatterTitleMatch ? 0.08 : 0) +
    (metadataTitleMatch ? 0.10 : 0) +
    Math.min(0.08, metadataTopicTokens.length * 0.04) +
    (aliasPhraseMatch ? 0.28 : 0) +
    topicScore * 0.16 +
    topicEvidenceScore * 0.16 +
    distinctiveEvidenceScore * 0.16 +
    phraseScore * 0.08 +
    phraseEvidenceScore * 0.14 +
    topicCombinationScore * 0.12 +
    distinctivePageCoverage * 0.06 +
    Math.min(0.08, headingTopicPhrases.length * 0.04) +
    headingEvidence.score * 0.12 +
    filenameEvidence.score * 0.06
  ));

  const distinctiveCluster = distinctiveTopicPhrases.length >= 1 &&
    matchedTopicTokens.length >= 2 &&
    topicCombinationScore >= 0.33;
  const topicClusterSignal =
    (matchedTopicPhrases.length >= 2 && phraseEvidenceScore >= 0.40) ||
    (distinctiveTopicTokens.length >= 4 && distinctiveEvidenceScore >= 0.55) ||
    distinctiveCluster;
  const topicCoverageSignal = topicEvidenceScore >= 0.40 || topicScore >= 0.22;

  const independentSignals = [
    codeMatch,
    titlePhraseMatch || aliasPhraseMatch || titleEvidence.score >= 0.55,
    metadataTitleMatch || metadataTopicTokens.length >= 1,
    topicClusterSignal,
    topicCoverageSignal,
    headingEvidence.score >= 0.4,
  ].filter(Boolean).length;

  const strongContentEvidence =
    topicClusterSignal && topicCoverageSignal;

  const corroboratedTopicEvidence = matchedTopicPhrases.length >= 1 || matchedTopicTokens.length >= 3;
  const suggestionStrength = !subjectSpecificSignal
    ? "weak"
    : (academicEvidenceScore >= 0.35 && independentSignals >= 2) ||
    (corroboratedTopicEvidence && distinctiveEvidenceScore >= 0.42 &&
      (topicEvidenceScore >= 0.28 || phraseEvidenceScore >= 0.24)) ||
    distinctiveCluster
    ? "promising"
    : academicEvidenceScore >= 0.18 &&
      corroboratedTopicEvidence
      ? "possible"
      : "weak";

  return {
    course,
    score,
    codeMatch,
    titlePhraseMatch,
    headingTitleMatch,
    frontMatterTitleMatch,
    metadataTitleMatch,
    metadataTopicMatches: metadataTopicTokens,
    aliasPhraseMatch,
    titleCoverage: titleEvidence.score,
    topicCoverage: topicScore,
    topicEvidenceScore,
    distinctiveEvidenceScore,
    phraseCoverage: phraseScore,
    phraseEvidenceScore,
    topicCombinationScore,
    headingTopicPhrases,
    distinctiveTopicScore,
    distinctivePageCoverage,
    headingCoverage: headingEvidence.score,
    filenameCoverage: filenameEvidence.score,
    levelMatch,
    semesterMatch,
    profileLevelMatch,
    profileSemesterMatch,
    independentSignals,
    topicClusterSignal,
    topicCoverageSignal,
    strongContentEvidence,
    subjectSpecificSignal,
    suggestionStrength,
    academicEvidenceScore,
    strongAcademicEvidence: Boolean(
      (titlePhraseMatch || aliasPhraseMatch || titleEvidence.score >= 0.6 || strongContentEvidence) &&
      matchedTopicTokens.length >= 3 &&
      (topicEvidenceScore >= 0.34 || phraseEvidenceScore >= 0.26) &&
      (distinctiveEvidenceScore >= 0.40 || distinctiveTopicScore >= 0.35) &&
      academicEvidenceScore >= 0.52
    ),
    contradictionPenalty,
    contradictoryCourseCodes: otherCourseCodes,
    evidence: {
      matchedTitleTerms: titleEvidence.matches,
      matchedTopicTerms: matchedTopicTokens,
      matchedTopicPhrases,
      distinctiveTopicPhrases,
      distinctiveTopicTerms: distinctiveTopicTokens,
    },
  };
}

function rankRankedCandidates(document, courses, profiles, documentFeatures, context = {}) {
  const initial = profiles
    .map((profile) => scoreCourseCandidate(document, profile.course, {
      ...context,
      courses,
      profile,
      documentFeatures,
    }))
  const hasMetadataAnchor = initial.some((candidate) =>
    candidate.metadataTitleMatch || candidate.metadataTopicMatches.length >= 1,
  );
  const ranked = initial
    .map((candidate) => ({
      ...candidate,
      score: hasMetadataAnchor &&
        !candidate.metadataTitleMatch &&
        candidate.metadataTopicMatches.length === 0
        ? Math.max(0, candidate.score - 0.18)
        : candidate.score,
    }))
    .sort((a, b) => b.score - a.score);

  const best = ranked[0];
  const second = ranked[1];

  if (!best) {
    return {
      candidates: [],
      recommendation: null,
      confidence: "none",
      shouldAutoAssign: false,
      reason: "No courses available for comparison.",
    };
  }

  const gap = best.score - (second?.score || 0);

  const codedCandidate = ranked.find((candidate) => candidate.codeMatch);
  const contradictoryAcademicCandidates = codedCandidate
    ? ranked.filter((candidate) =>
      candidate.course !== codedCandidate.course &&
      candidate.strongAcademicEvidence &&
      candidate.academicEvidenceScore >= 0.52 &&
      (!codedCandidate.strongAcademicEvidence ||
        candidate.academicEvidenceScore >= codedCandidate.academicEvidenceScore + 0.25)
    )
    : [];
  const hasAcademicConflict = Boolean(
    codedCandidate && contradictoryAcademicCandidates.length
  );

  // High confidence requires multiple independent signals.
  const strongContentMatch =
    best.strongContentEvidence &&
    best.topicCoverage >= 0.22;

  // A student's level is context, not identity. It can resolve a close tie
  // between sibling course profiles only when the document itself is already
  // strongly subject-specific and the top candidate is a course offered at
  // that level. This prevents broad pharmacognosy textbooks from being
  // auto-assigned for everyone while allowing a 200-level PCG 201 note with
  // a narrow 201/301/302 tie to organize automatically.
  const profileSupportedAuto =
    best.profileLevelMatch &&
    gap >= 0.02 &&
    ((best.codeMatch && best.score >= 0.78 && best.academicEvidenceScore >= 0.35) ||
      (best.score >= 0.82 && best.strongAcademicEvidence));

  // A course title is a useful identity anchor, but title text alone is not
  // enough: textbooks, references and mixed notes can quote a course title.
  // Require independent, distinctive subject content and a real lead over
  // the next candidate before using the title to auto-organize.
  const titleAnchoredContentMatch = Boolean(
    (best.titlePhraseMatch || best.aliasPhraseMatch || best.headingTitleMatch) &&
    best.evidence?.matchedTopicTerms?.length >= 2 &&
    best.distinctiveEvidenceScore >= 0.40 &&
    (best.topicEvidenceScore >= 0.28 || best.phraseEvidenceScore >= 0.24) &&
    best.score >= 0.52 &&
    gap >= 0.08
  );

  const shouldAutoAssign = profileSupportedAuto || titleAnchoredContentMatch || (
    best.score >= 0.60 &&
    gap >= 0.12 &&
    best.independentSignals >= 2 &&
    !best.contradictionPenalty &&
    (best.codeMatch || strongContentMatch || best.distinctiveTopicScore >= 0.5 ||
      (best.titlePhraseMatch && best.strongAcademicEvidence && gap >= 0.05))
  );

  const meaningfulBest = (
    best.score >= 0.18 ||
    (best.suggestionStrength === "promising" && best.score >= 0.14)
  ) && best.suggestionStrength !== "weak";
  const confidence = hasAcademicConflict
    ? "ambiguous"
    : shouldAutoAssign
    ? "high"
    : !meaningfulBest
      ? "insufficient"
      : second && second.score >= 0.38 && gap < 0.12
        ? "ambiguous"
        : best.score >= 0.46
          ? "good"
          : "insufficient";

  return {
    candidates: ranked,
    recommendation: meaningfulBest ? best.course : null,
    confidence,
    shouldAutoAssign: shouldAutoAssign && !hasAcademicConflict,
    score: best.score,
    gap,
    hasAcademicConflict,
    suggestionQuality: best.suggestionStrength,
    autoAssignmentEvidence: {
      profileSupported: profileSupportedAuto,
      titleAnchoredContent: titleAnchoredContentMatch,
      strongContent: strongContentMatch,
      independentSignals: best.independentSignals,
      score: best.score,
      margin: gap,
    },
    contradictoryAcademicCandidates: contradictoryAcademicCandidates.map((candidate) => candidate.course),
    reason: hasAcademicConflict
      ? "Course identity conflicts with strong academic evidence from another course. Manual confirmation is required."
      : shouldAutoAssign
      ? "Multiple independent signals support this course."
      : confidence === "ambiguous"
        ? "Two or more courses have similar supporting evidence."
        : confidence === "good"
          ? "A likely course was found, but manual confirmation is appropriate."
          : "Evidence is insufficient for a safe course assignment.",
  };
}

function rankCourseCandidates(document, courses = [], context = {}) {
  const profiles = buildCourseProfiles(courses);
  const suppliedFeatures = context.documentFeatures;
  const immediateFeatures = suppliedFeatures || buildDocumentFeatures(document, courses, {
    textLimit: IMMEDIATE_TEXT_LIMIT,
  });
  const immediate = rankRankedCandidates(
    document,
    courses,
    profiles,
    immediateFeatures,
    context,
  );

  if (context.stage === "immediate" || immediate.shouldAutoAssign || suppliedFeatures) {
    return {
      ...immediate,
      recognitionStage: "immediate",
      documentFeatures: immediateFeatures,
    };
  }

  // Stage B reuses the already extracted text. It does not touch the PDF or
  // perform another extraction; it only expands the bounded local analysis.
  const deepFeatures = buildDocumentFeatures(document, courses);
  const deep = rankRankedCandidates(document, courses, profiles, deepFeatures, context);
  return {
    ...deep,
    recognitionStage: "deep",
    documentFeatures: deepFeatures,
  };
}

export {
  normalize,
  tokens,
  containsCode,
  buildDocumentFeatures,
  IMMEDIATE_TEXT_LIMIT,
  getCourseProfileFingerprint,
  scoreCourseCandidate,
  rankCourseCandidates,
};

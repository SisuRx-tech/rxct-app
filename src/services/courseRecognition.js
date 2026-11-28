import {
  getCourseProfileFingerprint,
  normalize as normalizeRecognitionText,
  rankCourseCandidates,
} from "./recognition/documentIntelligence.js";

const STOP_WORDS = new Set([
  "and", "the", "for", "with", "from", "into", "of", "in", "to",
  "a", "an", "on", "or", "by", "this", "that", "these", "those",
  "course", "courses", "lecture", "lectures", "notes", "department",
  "university", "faculty",
]);

const CODE_PATTERN = /\b[A-Z]{2,5}\s*[-/]?\s*\d{3}[A-Z]?\b/g;
const MAX_RECOGNITION_CACHE_ENTRIES = 128;
const RECOGNITION_CACHE_TTL_MS = 5 * 60 * 1000;
const RECOGNITION_ALGORITHM_VERSION = "recognition-v4";
const recognitionCache = new Map();

function normalize(value) {
  return String(value || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function meaningfulTokens(value) {
  return normalize(value)
    .split(" ")
    .filter(
      (token) =>
        token.length > 2 && !STOP_WORDS.has(token.toLowerCase()),
    );
}

function tokenSimilarity(left, right) {
  const a = new Set(left || []);
  const b = new Set(right || []);
  if (!a.size || !b.size) return 0;
  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;
  return overlap / Math.sqrt(a.size * b.size);
}

function getDocumentLines(documentText) {
  return String(documentText || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function detectExternalCourseCodes(documentText, courses) {
  const knownCodes = new Set(
    (courses || []).map((course) => normalize(course.code)),
  );

  const lines = getDocumentLines(documentText);
  const candidates = new Map();

  lines.forEach((line, index) => {
    const matches = line.toUpperCase().match(CODE_PATTERN) || [];

    for (const rawCode of matches) {
      const code = normalize(rawCode);

      if (knownCodes.has(code)) continue;

      const surroundingLines = lines.slice(
        Math.max(0, index - 1),
        Math.min(lines.length, index + 2),
      );

      const surroundingText = surroundingLines.join(" ");
      const hasHeaderContext =
        /\b(COURSE CODE|COURSE TITLE|SUBJECT|COURSE|MODULE|LECTURE|NOTES|TOPIC)\b/i
          .test(surroundingText);

      const hasDescriptiveText =
        meaningfulTokens(surroundingText).length >= 2;

      // Preserve plausible external identities, but do not assign them
      // to this catalogue or invent a course title.
      const contextual =
        hasHeaderContext ||
        (index < 8 && hasDescriptiveText);

      if (!contextual) continue;

      const existing = candidates.get(code);

      candidates.set(code, {
        code,
        title: null,
        status: "external-unmapped",
        contextual: true,
        occurrences: (existing?.occurrences || 0) + 1,
      });
    }
  });

  return [...candidates.values()];
}

function recognitionCacheKey(cacheKey, courses, adaptivePatterns) {
  const normalizedText = normalizeRecognitionText(cacheKey?.documentText || "");
  if (!normalizedText) return null;
  const contentFingerprint = `${normalizedText.length}:${compactHash(normalizedText)}:${compactHash(normalizedText, 2654435761)}:${normalizedText.slice(0, 96)}:${normalizedText.slice(-96)}`;
  const courseKey = getCourseProfileFingerprint(courses || []);
  const adaptiveKey = (adaptivePatterns || [])
    .filter((pattern) => pattern.status === "active" && pattern.evidenceCount >= 3)
    .map((pattern) => `${pattern.id || pattern.courseId}:${pattern.updatedAt || pattern.evidenceCount}:${pattern.status}:${(pattern.tokens || []).join(" ")}`)
    .join(",");
  return `${RECOGNITION_ALGORITHM_VERSION}|${cacheKey.accountId || "anonymous"}|${contentFingerprint}|${courseKey}|${adaptiveKey}`;
}

function compactHash(value, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function recognizeCourse(documentText, courses, adaptivePatterns = [], options = {}) {
  const availableCourses = Array.isArray(courses) ? courses : [];
  const cacheKey = recognitionCacheKey({
    documentText,
    accountId: options.accountId,
  }, availableCourses, adaptivePatterns);
  const cached = cacheKey ? recognitionCache.get(cacheKey) : null;
  if (cached) {
    if (Date.now() - cached.createdAt <= RECOGNITION_CACHE_TTL_MS) {
      return cached.result;
    }
    recognitionCache.delete(cacheKey);
  }

  const intelligence = rankCourseCandidates(
    { text: documentText },
    availableCourses,
  );

  const adaptiveByCourse = new Map(
    (adaptivePatterns || [])
      .filter((pattern) => pattern.status === "active" && pattern.evidenceCount >= 3)
      .map((pattern) => [pattern.courseId, pattern]),
  );
  const documentTokens = intelligence.documentFeatures?.documentTokens || new Set(meaningfulTokens(documentText));

  const ranked = intelligence.candidates
    .map((inferred) => {
      const course = inferred.course;
      const adaptive = adaptiveByCourse.get(course.id);
      const adaptiveMatch = adaptive
        ? tokenSimilarity(documentTokens, adaptive.tokens || [])
        : 0;
      const adaptiveBonus = adaptiveMatch >= 0.72
        ? Math.min(0.10, (adaptiveMatch - 0.72) * 0.35)
        : 0;

      return {
        ...inferred,
        score: Math.min(1, inferred.score + adaptiveBonus),
        adaptiveMatch,
        intelligence: inferred,
      };
    })
    .filter((candidate) => candidate.score >= 0.14 && candidate.suggestionStrength !== "weak")
    .sort((a, b) => b.score - a.score);

  const best = ranked[0] || null;
  const second = ranked[1] || null;

  const highConfidence = Boolean(best && intelligence.shouldAutoAssign && intelligence.recommendation === best.course);

  const externalCandidates = detectExternalCourseCodes(
    documentText,
    availableCourses,
  );

  const recognizedIdentity = best
    ? {
        code: best.course.code,
        title: best.course.title,
        status: "in-catalogue",
        confidence: Math.round(best.score * 100),
      }
    : externalCandidates[0] || null;

  const result = {
    best,
    suggestions: ranked.slice(0, 5),
    confidence: best ? Math.round(best.score * 100) : 0,
    highConfidence,
    ambiguous: Boolean(best && intelligence.confidence === "ambiguous"),
    noMatch: !best || !intelligence.recommendation,
    secondConfidence: second
      ? Math.round(second.score * 100)
      : 0,

    // Additional identity information for later import-flow integration.
    recognizedIdentity,
    externalCandidates,
    curriculumStatus: best
      ? "in-catalogue"
      : externalCandidates.length
        ? "outside-catalogue"
        : "unresolved",
    recognitionStage: intelligence.recognitionStage,
    suggestionQuality: best?.suggestionStrength || "weak",
    suggestionReason: intelligence.reason,
  };

  if (cacheKey) {
    if (recognitionCache.size >= MAX_RECOGNITION_CACHE_ENTRIES) {
      recognitionCache.delete(recognitionCache.keys().next().value);
    }
    recognitionCache.set(cacheKey, { createdAt: Date.now(), result });
  }

  return result;
}

export function formatConfidence(confidence) {
  return `${Math.round(confidence)}% match`;
}

export function getRecognitionFailureSignals(documentText, recognition) {
  const signals = [];
  const tokens = meaningfulTokens(documentText);

  if (!tokens.length || tokens.length < 8) signals.push("sparse-document-text");
  if (recognition?.noMatch) {
    signals.push("no-course-match", "missing-course-terminology");
  } else if (recognition?.ambiguous) {
    signals.push("ambiguous-academic-context", "overlapping-course-terminology");
  }
  if (recognition?.externalCandidates?.length) signals.push("external-or-unmapped-course-code");
  if (recognition && recognition.confidence < 60) signals.push("low-evidence-match");

  return [...new Set(signals)];
}

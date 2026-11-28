import { OAU_PHARMD_COURSES } from "../../data/oauPharmdCourses.js";
import {
  extractPdfText,
  getAdaptivePatterns,
} from "../resourceLibrary.js";
import { recognizeCourse } from "../courseRecognition.js";
import { rankCourseCandidates } from "./documentIntelligence.js";

function labelFor(file, labels) {
  if (labels instanceof Map) return labels.get(file.name) || labels.get(file) || null;
  return labels?.[file.name] || null;
}

function candidateSummary(candidate, bestScore = 0) {
  return {
    courseId: candidate.course.id || null,
    code: candidate.course.code || null,
    title: candidate.course.title || null,
    score: candidate.score,
    marginFromBest: bestScore - candidate.score,
    codeMatch: Boolean(candidate.codeMatch),
    suggestionStrength: candidate.suggestionStrength,
    topicCoverage: candidate.topicCoverage,
    topicEvidenceScore: candidate.topicEvidenceScore,
    distinctiveEvidenceScore: candidate.distinctiveEvidenceScore,
    phraseEvidenceScore: candidate.phraseEvidenceScore,
    independentSignals: candidate.independentSignals,
    evidence: candidate.evidence,
  };
}

/**
 * Replays labeled PDFs through the same bounded extraction and recognition
 * path used by local imports. It deliberately stores only compact evidence,
 * not extracted document text, so a diagnostic run remains memory-bounded.
 *
 * This is diagnostic-only and does not write IndexedDB, corrections or
 * assignments.
 */
export async function diagnoseRecognitionFiles({
  files = [],
  labels = {},
  courses = OAU_PHARMD_COURSES,
  accountId = null,
  progressiveStop = true,
} = {}) {
  const adaptivePatterns = accountId ? getAdaptivePatterns(accountId) : [];
  const results = [];

  for (const file of files) {
    const label = labelFor(file, labels);
    const startedAt = Date.now();

    try {
      const extraction = await extractPdfText(file, null, {
        shouldStop: progressiveStop
          ? ({ text }) => rankCourseCandidates(
            { text },
            courses,
            { stage: "immediate" },
          ).shouldAutoAssign
          : undefined,
      });
      const recognition = recognizeCourse(
        extraction.text,
        courses,
        adaptivePatterns,
        { accountId: accountId || "diagnostic" },
      );
      const bestScore = recognition.best?.score || 0;
      const candidates = recognition.suggestions.map((candidate) =>
        candidateSummary(candidate, bestScore)
      );
      const correctTopCandidate = Boolean(
        label && recognition.best?.course?.id === label.courseId,
      );
      const automaticAssignmentCorrect = Boolean(
        recognition.highConfidence && correctTopCandidate,
      );

      results.push({
        fileName: file.name,
        label,
        extraction: {
          pageCount: extraction.pageCount,
          sampledPages: extraction.sampledPages,
          sampledPageCount: extraction.sampledPages?.length || 0,
          textLength: extraction.text.length,
          truncated: extraction.truncated,
          status: extraction.extractionStatus,
        },
        recognition: {
          topCandidate: candidates[0] || null,
          candidates,
          confidence: recognition.confidence,
          secondConfidence: recognition.secondConfidence,
          margin: recognition.best && recognition.suggestions[1]
            ? recognition.best.score - recognition.suggestions[1].score
            : recognition.best?.score || 0,
          highConfidence: recognition.highConfidence,
          ambiguous: recognition.ambiguous,
          suggestionQuality: recognition.suggestionQuality,
          suggestionReason: recognition.suggestionReason,
          recognitionStage: recognition.recognitionStage,
        },
        evaluation: {
          labeled: Boolean(label),
          correctTopCandidate: label ? correctTopCandidate : null,
          automaticAssignmentCorrect: label ? automaticAssignmentCorrect : null,
          outcome: !label
            ? "unlabeled"
            : automaticAssignmentCorrect
              ? "correct-automatic"
              : correctTopCandidate
                ? "correct-suggestion-needs-confirmation"
                : recognition.best
                  ? "incorrect-top-candidate"
                  : "no-useful-suggestion",
        },
        elapsedMs: Date.now() - startedAt,
      });
    } catch (error) {
      results.push({
        fileName: file.name,
        label,
        extraction: null,
        recognition: null,
        evaluation: {
          labeled: Boolean(label),
          correctTopCandidate: false,
          automaticAssignmentCorrect: false,
          outcome: "extraction-failed",
        },
        elapsedMs: Date.now() - startedAt,
        error: error.message || "Recognition diagnostic failed.",
      });
    }
  }

  const labeled = results.filter((result) => result.evaluation.labeled);
  const automatic = labeled.filter((result) => result.recognition?.highConfidence);
  const correctAutomatic = automatic.filter((result) => result.evaluation.automaticAssignmentCorrect);

  return {
    generatedAt: new Date().toISOString(),
    totalDocuments: results.length,
    labeledDocuments: labeled.length,
    automaticAssignments: automatic.length,
    automaticAssignmentPrecision: automatic.length
      ? correctAutomatic.length / automatic.length
      : null,
    automaticAssignmentCoverage: labeled.length
      ? automatic.length / labeled.length
      : null,
    correctTopCandidates: labeled.filter((result) => result.evaluation.correctTopCandidate).length,
    results,
  };
}


const normalize = (value = "") => String(value)
  .toLowerCase()
  .replace(/[^a-z0-9?\-–—]+/g, " ")
  .replace(/\s+/g, " ")
  .trim();

function splitPages(text) {
  const source = String(text || "");
  const pages = [...source.matchAll(/\[PDF_PAGE\s+\d+\]([\s\S]*?)(?=\[PDF_PAGE\s+\d+\]|$)/gi)]
    .map((match) => match[1].trim())
    .filter(Boolean);
  return pages.length ? pages : [source];
}

const QUESTION_LINE = /(?:^|\s)(?:\d{1,3}[.)]|q(?:uestion)?\s*\d{1,3}[.)]?)[\s:–-]+/i;
const OPTION_LINE = /^\s*[a-d][.)]\s+/i;
const QUESTION_LANGUAGE = /\?|\b(true\s*\/\s*false|true or false|calculate|compute|determine|show your working|fill(?:ing)? in the blanks?|complete the statement|state|define|explain|discuss|describe|list|which|what|how|why|compare|mention|outline|identify|write short notes?)\b/i;
const EXAM_STRUCTURE = /\b(mcq|multiple choice|objective test|choose the correct answer|answer all|answer any|attempt all|examination|exam paper|test paper|quiz|mid[- ]?semester|past questions?|time allowed|duration|section [a-z]|instructions)\b/i;

function substantiveLines(text) {
  return String(text || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\[PDF_PAGE\s+\d+\]\s*/i, "").trim())
    .filter((line) => line.length >= 8);
}

function getQuestionCoverage(text) {
  const lines = substantiveLines(text);
  const numberedQuestionLines = lines.filter((line) => QUESTION_LINE.test(line));
  const optionLines = lines.filter((line) => OPTION_LINE.test(line));
  const questionMarkLines = lines.filter((line) => /\?\s*$/.test(line));
  const questionLines = lines.filter((line) =>
    OPTION_LINE.test(line) ||
    QUESTION_LINE.test(line) ||
    QUESTION_LANGUAGE.test(line) ||
    EXAM_STRUCTURE.test(line)
  );
  const questionCharacters = questionLines.reduce((total, line) => total + line.length, 0);
  const totalCharacters = lines.reduce((total, line) => total + line.length, 0);
  const questionLineRatio = questionLines.length / Math.max(1, lines.length);
  const questionCharacterRatio = questionCharacters / Math.max(1, totalCharacters);
  return {
    substantiveLines: lines.length,
    questionLines: questionLines.length,
    numberedQuestionLines: numberedQuestionLines.length,
    optionLines: optionLines.length,
    questionMarkLines: questionMarkLines.length,
    questionLineRatio,
    questionCharacterRatio,
    coverage: (questionLineRatio + questionCharacterRatio) / 2,
  };
}

export function detectDocumentType({ text = "", filename = "" } = {}) {
  const extractedText = String(text || "").replace(/\[PDF_PAGE\s+\d+\]/gi, " ").trim();
  // A clear filename can identify a past-question document even when a
  // scanned/cover-page document yields very little local text.
  const filenameSignalsPastQuestions = /\b(?:past\s+questions?|p\s*\.?\s*q\.?|exam(?:ination)?\s+papers?|test\s+papers?)\b/i.test(String(filename || ""));
  if (extractedText.length < 120) {
    return {
      type: filenameSignalsPastQuestions ? "past-question" : "unsupported",
      confidence: filenameSignalsPastQuestions ? 65 : 0,
      assessmentScore: 0,
      learningScore: filenameSignalsPastQuestions ? 1 : 0,
      evidence: { pages: splitPages(text).length, questionCoverage: 0, questionLines: 0, substantiveLines: 0, examStructure: filenameSignalsPastQuestions, reason: filenameSignalsPastQuestions ? "past-question-filename" : "insufficient-text" },
    };
  }

  const coverage = getQuestionCoverage(text);
  const fullText = normalize(`${filename} ${text}`);
  const examStructure = EXAM_STRUCTURE.test(fullText);
  const questionPageCount = splitPages(text).filter((page) => getQuestionCoverage(page).coverage >= 0.55).length;
  // The detector is deliberately conservative: a document must be mostly
  // substantive question content, not merely contain assessment vocabulary.
  // Exam papers commonly contain a cover/header and instructions that
  // lower the overall question ratio. Require explicit exam structure plus
  // repeated question evidence, rather than an unrealistically high 80% ratio.
  const strongPastQuestionEvidence = (
    examStructure &&
    coverage.coverage >= 0.42 &&
    coverage.questionLines >= 3
  ) || (
    coverage.coverage >= 0.72 &&
    coverage.questionLines >= 3 &&
    (coverage.questionLineRatio >= 0.65 || questionPageCount >= 2)
  ) || (
    // Many OAU papers have no "past questions" heading. Repeated numbered
    // prompts plus answer options or several question-marked prompts are a
    // strong document-type signal even without an exam cover page.
    coverage.coverage >= 0.42 &&
    coverage.numberedQuestionLines >= 4 &&
    (coverage.optionLines >= 2 || coverage.questionMarkLines >= 2)
  ) || (
    coverage.coverage >= 0.50 &&
    coverage.numberedQuestionLines >= 6 &&
    coverage.questionLineRatio >= 0.45
  );

  return {
    type: strongPastQuestionEvidence ? "past-question" : "course",
    confidence: Math.round(coverage.coverage * 100),
    assessmentScore: Number(coverage.coverage.toFixed(3)),
    learningScore: Number((1 - coverage.coverage).toFixed(3)),
    evidence: {
      pages: splitPages(text).length,
      questionCoverage: Number(coverage.coverage.toFixed(3)),
      questionLineRatio: Number(coverage.questionLineRatio.toFixed(3)),
      questionCharacterRatio: Number(coverage.questionCharacterRatio.toFixed(3)),
      questionLines: coverage.questionLines,
      substantiveLines: coverage.substantiveLines,
      examStructure,
      questionPageCount,
    },
  };
}

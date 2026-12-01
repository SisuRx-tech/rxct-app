// OCR is the expensive fallback. Three representative pages are enough to
// identify most course scans while preventing a long textbook from blocking
// the entire import queue.
const OCR_PAGE_LIMIT = 3;

function normalizeForComparison(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function selectOcrPages(extraction) {
  const sampledPages = extraction?.sampledPages || [];
  const lengths = extraction?.pageTextLengths || {};
  const textLength = String(extraction?.text || "")
    .replace(/\[PDF_PAGE \d+\]/g, "")
    .trim().length;
  const sparsePages = sampledPages.filter((pageNumber) => Number(lengths[pageNumber] || 0) < 80);
  const sparseRatio = sampledPages.length ? sparsePages.length / sampledPages.length : 1;
  const needsFallback = textLength < 180 || sparseRatio >= 0.4;
  const pageCount = Math.max(0, Number(extraction?.pageCount) || 0);
  const representativePages = pageCount > 0
    ? [...new Set([1, Math.ceil(pageCount / 2), pageCount])]
    : (sparsePages.length ? sparsePages : sampledPages);
  return {
    needsFallback,
    // Keep the visual sample representative and deterministic: first,
    // middle, last. The OCR loop can stop early when the first page is enough.
    pages: (needsFallback ? representativePages : []).slice(0, OCR_PAGE_LIMIT),
    reason: textLength < 180 ? "little-extractable-text" : sparseRatio >= 0.4 ? "incomplete-page-coverage" : "sufficient-text",
  };
}

export function mergeReliableOcrText(existingText, ocrText) {
  if (!ocrText) return existingText;
  const existing = normalizeForComparison(existingText);
  const additions = ocrText.split(/\n\n+/).filter((block) => {
    const content = normalizeForComparison(block.replace(/^\[[^\]]+\]\s*/i, ""));
    return content && !existing.includes(content);
  });
  return additions.length ? `${existingText.trim()}\n\n${additions.join("\n\n")}`.trim() : existingText;
}

export function getOcrConfidence(pages = []) {
  const values = pages.map((page) => Number(page.confidence)).filter(Number.isFinite);
  return values.length ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : 0;
}

const MIN_AUTO_CLASSIFICATION_CONFIDENCE = 70;

export function getOcrEvidencePolicy({ existingText = "", ocrPages = [], ocrText = "" } = {}) {
  const existingLength = String(existingText || "").trim().length;
  const reliablePages = ocrPages.filter((page) =>
    String(page?.text || "").trim().length >= 12 && Number(page?.confidence) >= 45,
  );
  const confidence = getOcrConfidence(reliablePages);
  const hasReliableOcr = Boolean(String(ocrText || "").trim() && reliablePages.length);
  const ocrOnly = existingLength < 30;

  return {
    confidence,
    hasReliableOcr,
    ocrOnly,
    canAutoClassify: !ocrOnly || (hasReliableOcr && confidence >= MIN_AUTO_CLASSIFICATION_CONFIDENCE),
  };
}

export const HANDWRITING_SUPPORT = {
  supported: false,
  status: "unsupported",
  reason: "The bundled printed-text engine is not a reliable handwriting recognizer.",
};

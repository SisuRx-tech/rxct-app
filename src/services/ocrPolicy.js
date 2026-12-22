// Visual analysis is deliberately limited to two representative pages per document.
const OCR_PAGE_LIMIT = 2;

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
  const pageCount = Math.max(0, Number(extraction?.pageCount) || 0);
  const representativePages = pageCount > 0
    ? [...new Set([1, Math.max(1, Math.ceil(pageCount / 2))])]
    : (sparsePages.length ? sparsePages : sampledPages);
  // The import preflight samples more pages than the single-document Retry
  // path. A global sparse-page ratio can therefore hide a scanned opening or
  // middle page when the remaining sampled pages contain selectable text.
  // Always inspect the same first/middle pages that Gemini will receive.
  const representativePagesSampled = representativePages.filter((pageNumber) =>
    Object.prototype.hasOwnProperty.call(lengths, pageNumber),
  );
  const representativePageIsSparse = representativePagesSampled.some((pageNumber) =>
    Number(lengths[pageNumber] || 0) < 80,
  );
  const needsFallback = textLength < 180 || sparseRatio >= 0.4 || representativePageIsSparse;
  return {
    needsFallback,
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

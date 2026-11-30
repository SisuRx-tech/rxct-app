export const MAX_PDF_BYTES = 100 * 1024 * 1024;
export const MAX_EXTRACTED_TEXT_CHARS = 80_000;
export const MAX_EXTRACTED_PAGES = 10;

export function getPdfPageSample(pageCount, maxPages = MAX_EXTRACTED_PAGES) {
  const total = Math.max(0, Number(pageCount) || 0);
  if (!total) return [];

  // Keep the same hard page budget, but reserve four early positions for a
  // title/contents/heading block before sampling the middle and end. This is
  // especially important for textbooks whose subject appears only in the
  // front matter while the final pages contain generic references.
  const candidates = [1, 2, 3, 4, 5, Math.ceil(total / 2), Math.ceil(total * 0.75), total]
    .filter((pageNumber) => pageNumber >= 1 && pageNumber <= total);
  return [...new Set(candidates)].slice(0, Math.max(1, maxPages));
}

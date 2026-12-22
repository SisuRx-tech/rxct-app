/**
 * Organize-time evidence sampling.
 *
 * Upload only takes a tiny glimpse (page 1 / first paragraph / first slide) so
 * it stays fast. Organizing has time to read more, so it samples across the
 * whole document instead. This module holds the pure sampling rules so the
 * worker and the eval harness use exactly the same logic.
 */

// Native text sent to the local organizer is deliberately bounded. Visual/OCR
// evidence is handled separately and is not reduced to this text budget.
export const ORGANIZE_SAMPLE_MAX_CHARS = 15_000;
export const ORGANIZE_SAMPLE_PAGE_CHARS = 1_400;
export const ORGANIZE_SAMPLE_MAX_PAGES = 12;
export const ORGANIZE_SAMPLE_HEAD_PAGES = 3;

const PAGE_HAS_TEXT_CHARS = 50;
const PDF_MIN_TOTAL_CHARS = 180;
// Same rule the upload glimpse already uses for Office/text files: any readable
// text means it is a text document. Only an empty extraction is treated as visual.
const OFFICE_MIN_TOTAL_CHARS = 1;

/** First few pages, then pages spread evenly through the rest, capped. */
export function pickSamplePages(
  pageCount,
  max = ORGANIZE_SAMPLE_MAX_PAGES,
  head = ORGANIZE_SAMPLE_HEAD_PAGES,
) {
  const total = Math.max(1, Math.floor(Number(pageCount) || 1));
  if (total <= max) return Array.from({ length: total }, (_, index) => index + 1);
  const pages = new Set(Array.from({ length: head }, (_, index) => index + 1));
  const remaining = max - head;
  const span = total - head;
  for (let step = 1; step <= remaining; step += 1) {
    pages.add(head + Math.ceil((step * span) / remaining));
  }
  return [...pages].sort((a, b) => a - b);
}

/** Head, middle and tail of a long text, so the sample spans the document. */
export function sampleText(text, max = ORGANIZE_SAMPLE_MAX_CHARS) {
  // Keep line breaks: slide titles and headings are what the recognizer
  // anchors on, and flattening them into one line hides every heading.
  const clean = String(text || "")
    .replace(/[^\S\r\n]+/g, " ")
    .replace(/\s*\r?\n\s*/g, "\n")
    .trim();
  if (clean.length <= max) return clean;
  const head = Math.floor(max * 0.5);
  const quarter = Math.floor(max * 0.25);
  const middleStart = Math.floor(clean.length / 2 - quarter / 2);
  return [
    clean.slice(0, head),
    clean.slice(middleStart, middleStart + quarter),
    clean.slice(clean.length - quarter),
  ].join("\n");
}

/** Join per-page text with a per-page cap so no single page dominates. */
export function buildPdfSample(pageTexts = []) {
  return pageTexts
    .map((text) => String(text || "").replace(/\s+/g, " ").trim().slice(0, ORGANIZE_SAMPLE_PAGE_CHARS))
    .filter(Boolean)
    .join("\n")
    .slice(0, ORGANIZE_SAMPLE_MAX_CHARS);
}

/**
 * A PDF is "text" when native extraction returns a substantial amount of
 * readable text. Lecture notes often have a cover, contents, or image pages,
 * so requiring text on a fixed fraction of sampled pages wrongly sends them
 * to the slow visual/Gemini path. The total-text guard keeps empty scans and
 * watermark-only PDFs visual.
 */
export function classifyPdfSampleKind(pageTexts = []) {
  const pages = pageTexts.map((text) => String(text || "").replace(/\s+/g, " ").trim());
  if (!pages.length) return "scanned";
  const total = pages.reduce((sum, text) => sum + text.length, 0);
  const textPages = pages.filter((text) => text.length >= PAGE_HAS_TEXT_CHARS).length;
  return total >= PDF_MIN_TOTAL_CHARS && textPages > 0
    ? "text"
    : "scanned";
}

export function classifyOfficeSampleKind(text) {
  return String(text || "").trim().length >= OFFICE_MIN_TOTAL_CHARS ? "text" : "scanned";
}

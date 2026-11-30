const MAX_SIGNATURE_SHINGLES = 128;

export function normalizeDocumentContent(value = "") {
  return String(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\d{1,4}$/.test(line))
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function hasMeaningfulDocumentText(value = "", minimumLength = 80) {
  const withoutStructureMarkers = String(value || "")
    .replace(/\[(?:PDF_TITLE|PDF_PAGE|OCR_PAGE|OCR_UNCERTAIN_PAGE|OCR_IMAGE|OCR_UNCERTAIN_IMAGE)[^\]]*\]/gi, " ");
  return normalizeDocumentContent(withoutStructureMarkers).length >= minimumLength;
}

function compactHash(value, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function buildContentSignature(value = "") {
  const normalized = normalizeDocumentContent(value);
  const words = normalized ? normalized.split(" ") : [];
  const shingles = new Set();

  for (let index = 0; index <= words.length - 5; index += 1) {
    if (shingles.size >= MAX_SIGNATURE_SHINGLES) break;
    // A deterministic stride keeps the signature bounded while retaining
    // evidence from throughout a long document.
    if (index % Math.max(1, Math.ceil(words.length / MAX_SIGNATURE_SHINGLES)) !== 0) continue;
    shingles.add(compactHash(words.slice(index, index + 5).join(" ")));
  }

  const segmentWindow = Math.min(
    80,
    Math.max(16, Math.floor(words.length / 10 / 16) * 16),
  );
  const segmentStarts = [
    0,
    segmentWindow,
    segmentWindow * 2,
    segmentWindow * 3,
    Math.max(0, words.length - segmentWindow),
  ];
  const segments = segmentStarts.map((start) =>
    words.length ? compactHash(words.slice(start, start + segmentWindow).join(" ")) : "",
  );

  return {
    normalizedLength: normalized.length,
    tokenCount: words.length,
    segments,
    shingles: [...shingles],
  };
}

export function isCautiousNearDuplicate(left, right) {
  if (!left || !right) return false;
  if (left.tokenCount < 40 || right.tokenCount < 40) return false;

  const lengthRatio = Math.min(left.normalizedLength, right.normalizedLength) /
    Math.max(left.normalizedLength, right.normalizedLength, 1);
  if (lengthRatio < 0.90) return false;

  const rightShingles = new Set(right.shingles || []);
  const sharedShingles = (left.shingles || []).filter((item) => rightShingles.has(item)).length;
  const unionSize = new Set([...(left.shingles || []), ...(right.shingles || [])]).size;
  const jaccard = unionSize ? sharedShingles / unionSize : 0;
  const sharedSegments = (left.segments || []).filter((item, index) => item && item === right.segments?.[index]).length;

  return jaccard >= 0.82 && sharedSegments >= 3;
}

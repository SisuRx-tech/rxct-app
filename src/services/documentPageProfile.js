export const PAGE_PROFILE_CLASSES = Object.freeze({
  TEXT: "text",
  MIXED: "mixed",
  IMAGE: "image",
  EMPTY: "empty",
});

const JUNK_RE = /[^a-z0-9\s.,;:'"!?%()\-/]/gi;

export function textQuality(text = "") {
  const value = String(text || "").trim();
  if (!value) return 0;
  const compact = value.replace(/\s+/g, "");
  if (!compact) return 0;
  const useful = compact.replace(JUNK_RE, "").length;
  const words = value.split(/\s+/).filter((word) => /[a-z]{2,}/i.test(word)).length;
  return Math.max(0, Math.min(1, (useful / compact.length) * Math.min(1, words / 8)));
}

export function classifyPageProfile({ text = "", imageCount = 0 } = {}) {
  const chars = String(text || "").trim().length;
  const quality = textQuality(text);
  const images = Math.max(0, Number(imageCount) || 0);
  if (!chars && !images) return PAGE_PROFILE_CLASSES.EMPTY;
  if (images && (!chars || quality < 0.45)) return PAGE_PROFILE_CLASSES.IMAGE;
  if (images && chars >= 40 && quality >= 0.45) return PAGE_PROFILE_CLASSES.MIXED;
  return PAGE_PROFILE_CLASSES.TEXT;
}

export function summarizePageProfiles(profiles = []) {
  const counts = Object.fromEntries(Object.values(PAGE_PROFILE_CLASSES).map((key) => [key, 0]));
  for (const profile of profiles) {
    const pageClass = profile?.pageClass;
    if (pageClass in counts) counts[pageClass] += 1;
  }
  const total = profiles.length;
  const textPages = counts.text + counts.mixed;
  const imagePages = counts.image + counts.mixed;
  return {
    sampledPages: total,
    counts,
    textPageRatio: total ? textPages / total : 0,
    imagePageRatio: total ? imagePages / total : 0,
    dominantKind: textPages && imagePages ? "mixed" : textPages ? "text" : imagePages ? "visual" : "empty",
  };
}

function asDataUrl(page) {
  if (page?.imageData) return page.imageData;
  if (!page?.data) return null;
  const bytes = page.data instanceof Uint8Array ? page.data : new Uint8Array(page.data);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return `data:${page.mimeType || "image/png"};base64,${btoa(binary)}`;
}

export function buildGeminiRequest({ filename, contentHash, pages, existingText = "", profile = {} }) {
  return {
    action: "understand",
    filename: String(filename || "document").slice(0, 255),
    content_hash: String(contentHash || ""),
    existing_text: String(existingText || "").slice(0, 20_000),
    profile: {
      level: profile.level || null,
      semester: profile.semester || null,
    },
    pages: (pages || []).map((page) => ({
      page_number: page.pageNumber,
      image_data: asDataUrl(page),
    })).filter((page) => page.image_data).slice(0, 3),
  };
}


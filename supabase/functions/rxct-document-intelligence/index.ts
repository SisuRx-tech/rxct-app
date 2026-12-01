import { createClient } from "npm:@supabase/supabase-js@2.118.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX_PAGES = 8;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const MAX_ENCODED_REQUEST_BYTES = 28 * 1024 * 1024;

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, "Content-Type": "application/json" },
});

async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("Authentication required.");
  const client = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_ANON_KEY")!,
    { auth: { persistSession: false } },
  );
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw new Error("Authentication required.");
  return data.user;
}

function decodeImage(value: unknown) {
  const text = String(value || "");
  const match = text.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error("Visual analysis received an invalid page image.");
  const bytes = Uint8Array.from(atob(match[2]), (character) => character.charCodeAt(0));
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("Visual analysis page image is too large.");
  return { mimeType: match[1], data: match[2], bytes: bytes.byteLength };
}

function parseModelJson(value: string) {
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1] || value;
  try { return JSON.parse(fenced); } catch { return null; }
}

async function understand(body: any) {
  const key = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GEMINI_API_KEYS") || Deno.env.get("GOOGLE_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY");
  const model = (Deno.env.get("GEMINI_MODEL") || "gemini-3.8-flash").trim();
  if (!key) throw new Error("Gemini API key is missing from this Supabase project. Add GEMINI_API_KEY (or GOOGLE_API_KEY) under Edge Function Secrets.");
  const pages = Array.isArray(body.pages) ? body.pages.slice(0, MAX_PAGES) : [];
  if (!pages.length) throw new Error("No visual pages were provided.");
  let requestBytes = 0;
  const parts: any[] = [{ text: `You are a document-evidence extractor for an academic organizer. Do not assign a course. Read the supplied pages and return JSON only with this shape: {"text":"page-preserving transcription","confidence":0,"evidence":{"courseCodes":[],"titles":[],"topics":[],"isQuestionHeavy":false}}. Preserve uncertainty with [unclear] instead of inventing words. Mention handwriting only in evidence. Existing local text is context, not proof. Filename: ${String(body.filename || "document").slice(0, 255)}. Existing text: ${String(body.existing_text || "").slice(0, 12000)}` }];
  for (const page of pages) {
    const image = decodeImage(page.image_data);
    requestBytes += image.bytes;
    if (requestBytes > MAX_REQUEST_BYTES) throw new Error("Visual analysis request is too large.");
    parts.push({ text: `Page ${page.page_number}:` });
    parts.push({ inline_data: { mime_type: image.mimeType, data: image.data } });
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const requestBody = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", thinkingConfig: { thinkingLevel: "LOW" } } });
  let response: Response | null = null;
  let payload: any = {};
  let providerError: any = {};
  let providerMessage = "";
  // Google documents temporary 503 high-demand responses; retry transient failures
  // with bounded exponential backoff rather than failing the student's import immediately.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: requestBody,
        signal: AbortSignal.timeout(90_000),
      });
      payload = await response.json().catch(() => ({}));
      providerError = payload?.error || {};
      providerMessage = String(providerError.message || "No provider message returned.").replace(/(?:key|token|authorization)[^,;]*/gi, "[redacted]").slice(0, 360);
      if (response.ok || ![429, 500, 502, 503, 504].includes(response.status) || attempt === 2) break;
      const retryAfter = Number(response.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 10_000)
        : 1200 * (2 ** attempt);
      console.warn("Gemini transient response; retrying", { httpStatus: response.status, model, attempt: attempt + 1, waitMs });
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    } catch (error) {
      if (attempt === 2) throw new Error("Gemini request timed out or the provider connection failed after 3 attempts. The original remains saved locally; retry analysis.");
      const waitMs = 1200 * (2 ** attempt);
      console.warn("Gemini request failed transiently; retrying", { model, attempt: attempt + 1, waitMs });
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
  if (!response) throw new Error("Gemini did not return a response after 3 attempts. The original remains saved locally; retry analysis.");
  if (!response.ok) {
    console.error("Gemini generateContent rejected request", {
      httpStatus: response.status,
      model,
      providerStatus: String(providerError.status || ""),
      providerCode: Number(providerError.code) || response.status,
      message: providerMessage,
    });
    if (response.status === 429 || response.status === 503) {
      throw new Error(`Gemini is temporarily unavailable after 3 attempts (HTTP ${response.status}, ${String(providerError.status || "provider busy")}). The original remains saved locally; retry analysis shortly.`);
    }
    throw new Error(`Gemini API error ${response.status}: ${providerMessage}`);
  }
  const raw = payload?.candidates?.[0]?.content?.parts?.map((part: any) => part.text || "").join(" ") || "";
  const parsed = parseModelJson(raw);
  if (!parsed || typeof parsed !== "object") throw new Error("Gemini returned an unreadable evidence response.");
  const confidence = Math.max(0, Math.min(100, Number(parsed.confidence) || 0));
  return {
    status: "completed",
    text: String(parsed.text || "").slice(0, 80_000),
    pages: pages.map((page: any) => ({ pageNumber: page.page_number })),
    confidence,
    evidence: parsed.evidence && typeof parsed.evidence === "object" ? parsed.evidence : {},
    model,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    await requireUser(req);
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_ENCODED_REQUEST_BYTES) return reply({ error: "Visual analysis request is too large." }, 413);
    const body = await req.json();
    if (body.action !== "understand") return reply({ error: "Unknown action." }, 400);
    return reply(await understand(body));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Visual document analysis failed.";
    const isProviderFailure = message.startsWith("Gemini API error ") || message.startsWith("Gemini is temporarily unavailable") || message.startsWith("Gemini request timed out") || message.startsWith("Gemini did not return a response");
    const isConfigurationFailure = message.startsWith("Gemini API key is missing");
    console.error("RxCT document intelligence failed", {
      stage: isProviderFailure ? "gemini-provider" : isConfigurationFailure ? "configuration" : "request-validation",
      message: message.slice(0, 500),
    });
    return reply({ error: message, stage: isProviderFailure ? "gemini-provider" : isConfigurationFailure ? "configuration" : "request-validation" }, isProviderFailure ? 502 : isConfigurationFailure ? 503 : 400);
  }
});


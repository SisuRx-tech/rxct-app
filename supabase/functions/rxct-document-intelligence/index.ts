import { createClient } from "npm:@supabase/supabase-js@2.118.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX_PAGES = 3;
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
  if (!match) throw new Error("A document page image is invalid.");
  const bytes = Uint8Array.from(atob(match[2]), (character) => character.charCodeAt(0));
  if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("A document page image is too large.");
  return { mimeType: match[1], data: match[2], bytes: bytes.byteLength };
}

function parseModelJson(value: string) {
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1] || value;
  try { return JSON.parse(fenced); } catch { return null; }
}

async function understand(body: any) {
  const key = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GEMINI_API_KEYS") || Deno.env.get("GOOGLE_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY");
  // Use the lighter stable model by default: Gemini 3.8 Flash has been returning provider-side 503 capacity errors on the free tier.
  const model = "gemini-3.5-flash-lite";
  if (!key) throw new Error("Document analysis credentials are not configured.");
  const pages = Array.isArray(body.pages) ? body.pages.slice(0, MAX_PAGES) : [];
  if (!pages.length) throw new Error("No visual pages were provided.");
  let requestBytes = 0;
  const parts: any[] = [{ text: `You are a document-evidence extractor for an academic organizer. Do not assign a course. Read the supplied pages and return JSON only with this shape: {"text":"page-preserving transcription","confidence":0,"evidence":{"courseCodes":[],"titles":[],"topics":[],"isQuestionHeavy":false}}. Preserve uncertainty with [unclear] instead of inventing words. Mention handwriting only in evidence. Existing local text is context, not proof. Filename: ${String(body.filename || "document").slice(0, 255)}. Existing text: ${String(body.existing_text || "").slice(0, 12000)}` }];
  for (const page of pages) {
    const image = decodeImage(page.image_data);
    requestBytes += image.bytes;
    if (requestBytes > MAX_REQUEST_BYTES) throw new Error("The document analysis request is too large.");
    parts.push({ text: `Page ${page.page_number}:` });
    parts.push({ inline_data: { mime_type: image.mimeType, data: image.data } });
  }
  // Reserve a project-wide slot before calling Google. This serializes all
  // student requests against the shared free-tier RPM instead of letting
  // simultaneous uploads and retries create bursts.
  console.info("[RxCT document intelligence]", { traceId, event: "batch.images-decoded", imageBytes: totalBytes, pageCount: parts.filter((part) => Boolean(part.inline_data)).length });
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) throw new Error("RxCT document analysis scheduler is not configured.");
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: reservation, error: reservationError } = await admin.rpc("rxct_reserve_gemini_slot");
  if (reservationError || !Array.isArray(reservation) || !reservation[0]) {
    console.error("Document analysis slot reservation failed", { message: reservationError?.message || "No reservation returned." });
    throw new Error("RxCT could not schedule document analysis safely. Please retry shortly.");
  }
  const waitMs = Math.max(0, Number(reservation[0].wait_ms) || 0);
  if (reservation[0].accepted !== true) {
    throw new Error(`Document analysis is busy with other RxCT requests. Please retry in about ${Math.ceil(waitMs / 1000)} seconds. Your original remains saved locally.`);
  }
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  const requestBody = JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 4096, temperature: 0.1 } });
  let response: Response;
  let payload: any = {};
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestBody,
      signal: AbortSignal.timeout(90_000),
    });
    payload = await response.json().catch(() => ({}));
  } catch {
    throw new Error("The document analysis service could not be reached. Your original remains saved locally; retry analysis shortly.");
  }

  const providerError = payload?.error || {};
  const providerMessage = String(providerError.message || "No provider message returned.")
    .replace(/(?:key|token|authorization)[^,;]*/gi, "[redacted]")
    .slice(0, 360);

  if (!response.ok) {
    console.error("Document analysis provider rejected request", {
      httpStatus: response.status,
      model,
      providerStatus: String(providerError.status || ""),
      providerCode: Number(providerError.code) || response.status,
      message: providerMessage,
    });
    if (response.status === 429) {
      const retryAfter = Math.max(30, Number(response.headers.get("retry-after")) || 60);
      throw new Error(`Document analysis is temporarily rate-limited. RxCT has paused automatic retries to protect the shared quota. Try again in about ${retryAfter} seconds; your original remains saved locally.`);
    }
    if (response.status === 503 || response.status === 500 || response.status === 502 || response.status === 504) {
      throw new Error("Document analysis is temporarily busy. RxCT has not repeated the request; retry analysis in a little while. Your original remains saved locally.");
    }
    throw new Error(`Document analysis service error ${response.status}: ${providerMessage}`);
  }
  const candidate = payload?.candidates?.[0] || {};
  const finishReason = String(candidate.finishReason || "");
  if (finishReason === "MAX_TOKENS") {
    console.error("Document analysis response was truncated", {
      model,
      finishReason,
      requestedPages: pages.length,
      outputTokenLimit: 4096,
    });
    throw new Error("The document analysis response was truncated. Your files are saved locally; retry with a smaller batch.");
  }
  const raw = candidate?.content?.parts?.map((part: any) => part.text || "").join(" ") || "";
  const parsed = parseModelJson(raw);
  if (!parsed || typeof parsed !== "object") throw new Error("The document analysis service returned an unreadable result.");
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


async function understandBatch(body: any, traceId: string) {
  const startedAt = Date.now();
  console.info("[RxCT document intelligence]", { traceId, event: "batch.start", documentCount: Array.isArray(body.documents) ? body.documents.length : 0 });
  const key = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GEMINI_API_KEYS") || Deno.env.get("GOOGLE_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY");
  const model = "gemini-3.5-flash-lite";
  if (!key) throw new Error("Document analysis credentials are not configured.");
  const documents = Array.isArray(body.documents) ? body.documents.slice(0, 20) : [];
  console.info("[RxCT document intelligence]", { traceId, event: "batch.validated", documentCount: documents.length });
  if (!documents.length) throw new Error("No documents were provided for batch analysis.");
  let totalBytes = 0;
  const parts: any[] = [{
    text: `You are RxCT's academic document triage engine for OAU pharmacy materials. Analyze each document independently using its filename, short extracted text and up to three representative images (first, middle and last pages). Review images in order: use the first page alone when it contains enough reliable identifying evidence; consult the middle and last pages only when the first page is insufficient or ambiguous. Treat page numbers as context and do not assume page one is representative. Do not invent illegible text. Identify whether it is a past-question/exam paper (PQ), lecture notes, slides, textbook/chapter, handout, or other. Extract only useful evidence: visible course code/title/topic and question-heavy signal. Return JSON only: {"results":[{"id":"exact input id","text":"brief readable transcription of useful identifying evidence; may be empty if image is unclear","confidence":0-100,"evidence":{"courseCodes":[],"titles":[],"topics":[],"isQuestionHeavy":false,"documentType":"past-question|lecture-notes|slides|textbook|handout|other|uncertain"}}]}. Include exactly one result for every supplied id, even when evidence is uncertain. Keep each document's evidence attached to its exact id. Never assign a course code from profile context alone. Filename and extracted text are evidence, not proof.`
  }];
  for (const doc of documents) {
    const id = String(doc.id || "").slice(0, 100);
    if (!id) continue;
    parts.push({ text: `DOCUMENT id=${id}; filename=${String(doc.filename || "").slice(0, 255)}; extracted_text=${String(doc.existing_text || "").slice(0, 2500)}` });
    const pages = Array.isArray(doc.pages) ? doc.pages.slice(0, 3) : [];
    for (const page of pages) {
      const image = decodeImage(page.image_data);
      totalBytes += image.bytes;
      if (totalBytes > 18 * 1024 * 1024) throw new Error("Batch visual evidence is too large; reduce image sizes and retry.");
      parts.push({ inline_data: { mime_type: image.mimeType, data: image.data } });
    }
  }
  console.info("[RxCT document intelligence]", { traceId, event: "batch.images-decoded", imageBytes: totalBytes, pageCount: parts.filter((part) => Boolean(part.inline_data)).length });
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) throw new Error("RxCT document analysis scheduler is not configured.");
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: reservation, error: reservationError } = await admin.rpc("rxct_reserve_gemini_slot");
  if (reservationError || !Array.isArray(reservation) || !reservation[0]) throw new Error("RxCT could not schedule document analysis safely. Please retry shortly.");
  const waitMs = Math.max(0, Number(reservation[0].wait_ms) || 0);
  console.info("[RxCT document intelligence]", { traceId, event: "batch.slot-reserved", accepted: reservation[0].accepted === true, waitMs });
  if (reservation[0].accepted !== true) throw new Error(`Document analysis is busy with other RxCT requests. Please retry in about ${Math.ceil(waitMs / 1000)} seconds.`);
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  let response: Response;
  let payload: any = {};
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: 4096, temperature: 0.1 } }),
      signal: AbortSignal.timeout(90_000),
    });
    payload = await response.json().catch(() => ({}));
  } catch {
    throw new Error("The document analysis service could not be reached. The originals remain saved locally.");
  }
  console.info("[RxCT document intelligence]", { traceId, event: "batch.provider-response", status: response.status, durationMs: Date.now() - startedAt, model, promptDocumentCount: documents.length });
  if (!response.ok) {
    const message = String(payload?.error?.message || "Provider request failed").replace(/(?:key|token|authorization)[^,;]*/gi, "[redacted]").slice(0, 300);
    console.error("Document analysis provider rejected the batch", { status: response.status, model, message });
    if (response.status === 429) throw new Error("Document analysis is temporarily rate-limited. The batch is saved locally; retry after the quota window.");
    if ([500, 502, 503, 504].includes(response.status)) throw new Error("Document analysis is temporarily busy. The batch is saved locally; retry shortly.");
    throw new Error(`Document analysis service error ${response.status}. Please retry shortly; your original remains saved locally.`);
  }
  const candidate = payload?.candidates?.[0] || {};
  const finishReason = String(candidate.finishReason || "");
  if (finishReason === "MAX_TOKENS") {
    console.error("Document analysis batch response was truncated", {
      model,
      finishReason,
      requestedDocuments: documents.length,
      outputTokenLimit: 4096,
    });
    throw new Error("The document analysis batch response was truncated. Your files are saved locally; retry with a smaller batch.");
  }
  const raw = candidate?.content?.parts?.map((part: any) => part.text || "").join(" ") || "";
  const parsed = parseModelJson(raw);
  if (!parsed || !Array.isArray(parsed.results)) {
    console.error("[RxCT document intelligence]", { traceId, event: "batch.response-parse-failed", finishReason, responseChars: raw.length, durationMs: Date.now() - startedAt });
    throw new Error("The document analysis service returned an unreadable batch result.");
  }
  const allowed = new Set(documents.map((doc: any) => String(doc.id)));
  const results = parsed.results.filter((item: any) => allowed.has(String(item.id))).map((item: any) => ({
    id: String(item.id),
    text: String(item.text || "").slice(0, 6000),
    confidence: Math.max(0, Math.min(100, Number(item.confidence) || 0)),
    evidence: item.evidence && typeof item.evidence === "object" ? item.evidence : {},
    pages: Array.isArray(documents.find((doc: any) => String(doc.id) === String(item.id))?.pages)
      ? documents.find((doc: any) => String(doc.id) === String(item.id)).pages.slice(0, 3).map((page: any) => ({ pageNumber: Number(page.page_number) || 1 }))
      : [{ pageNumber: 1 }],
  }));
  console.info("[RxCT document intelligence]", { traceId, event: "batch.complete", requestedDocuments: documents.length, returnedDocuments: results.length, omittedDocuments: documents.length - results.length, durationMs: Date.now() - startedAt });
  return { status: "completed", model, results };
}

async function readRequestBody(req: Request) {
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("multipart/form-data")) return await req.json();

  const form = await req.formData();
  const payloadText = form.get("payload");
  if (typeof payloadText !== "string") throw new Error("The visual analysis payload is missing.");
  const body = JSON.parse(payloadText);
  const documents = Array.isArray(body.documents) ? body.documents : [];
  for (const doc of documents) {
    const pages = Array.isArray(doc.pages) ? doc.pages : [];
    for (const page of pages) {
      const key = String(page.file_key || "");
      const file = form.get(key);
      if (!(file instanceof File)) throw new Error("A visual page image is missing from the upload.");
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = "";
      const chunkSize = 0x8000;
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
      }
      page.image_data = `data:${file.type || "image/jpeg"};base64,${btoa(binary)}`;
      delete page.file_key;
    }
  }
  return body;
}


function sanitizeDiagnosticEvent(event: any) {
  const allowed = [
    "scope", "event", "importId", "at", "stage", "index", "documentId",
    "sizeBytes", "type", "durationMs", "itemCount", "valid", "failed",
    "unique", "duplicates", "validationFailures", "documentCount", "contexts",
    "stored", "imported", "candidateDocuments", "cachedDocuments", "uncachedDocuments",
    "chunks", "oversizedDocuments", "chunkIndex", "chunkCount", "pageCount",
    "imageBytes", "transport", "status", "returnedDocuments", "omittedDocuments",
    "results", "aborted", "elapsedMs", "outcome", "reason", "limit", "completed",
    "total", "jobId", "hasProcessingError", "subjectAssigned", "documentType",
    "publicationStatus", "resultsSoFar", "traceId",
  ];
  const safe: Record<string, unknown> = {};
  for (const key of allowed) {
    const value = event?.[key];
    if (["string", "number", "boolean"].includes(typeof value)) {
      safe[key] = typeof value === "string" ? value.slice(0, 160) : value;
    }
  }
  if (event?.error && typeof event.error === "object") {
    safe.error = {
      name: String(event.error.name || "Error").slice(0, 80),
      message: String(event.error.message || "Unknown error")
        .replace(/(?:Bearer\\s+)[A-Za-z0-9._-]+/gi, "Bearer [redacted]")
        .slice(0, 300),
      code: event.error.code ? String(event.error.code).slice(0, 80) : undefined,
    };
  }
  return safe;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const traceId = crypto.randomUUID();
  const requestStartedAt = Date.now();
  try {
    console.info("[RxCT document intelligence]", { traceId, event: "request.received", method: req.method, contentType: req.headers.get("content-type")?.split(";")[0] || "unknown", contentLength: Number(req.headers.get("content-length") || 0) });
    await requireUser(req);
    console.info("[RxCT document intelligence]", { traceId, event: "request.authenticated", durationMs: Date.now() - requestStartedAt });
    const contentLength = Number(req.headers.get("content-length") || 0);
    if (contentLength > MAX_ENCODED_REQUEST_BYTES) return reply({ error: "The document analysis request is too large." }, 413);
    const body = await readRequestBody(req);
    console.info("[RxCT document intelligence]", { traceId, event: "request.body-parsed", action: String(body.action || "unknown"), documentCount: Array.isArray(body.documents) ? body.documents.length : undefined, durationMs: Date.now() - requestStartedAt });
    if (body.action === "understand_batch") {
      const result = await understandBatch(body, traceId);
      console.info("[RxCT document intelligence]", { traceId, event: "request.complete", status: 200, durationMs: Date.now() - requestStartedAt });
      return reply({ ...result, traceId });
    }
    if (body.action !== "understand") return reply({ error: "Unknown action." }, 400);
    return reply(await understand(body));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Visual document analysis failed.";
    console.error("[RxCT document intelligence]", { traceId, event: "request.failed", durationMs: Date.now() - requestStartedAt, errorName: error instanceof Error ? error.name : "UnknownError", message: message.replace(/(?:key|token|authorization)[^,;]*/gi, "[redacted]").slice(0, 400) });
    const isProviderFailure = message.startsWith("Document analysis service error ")
      || message.startsWith("Document analysis is temporarily rate-limited")
      || message.startsWith("Document analysis is temporarily busy")
      || message.startsWith("The document analysis service could not be reached")
      || message.startsWith("RxCT could not schedule document analysis")
      || message.startsWith("Document analysis is busy with other RxCT requests");
    const isConfigurationFailure = message.startsWith("Document analysis credentials are not configured");
    console.error("RxCT document intelligence failed", {
      stage: isProviderFailure ? "gemini-provider" : isConfigurationFailure ? "configuration" : "request-validation",
      message: message.slice(0, 500),
    });
    const status = message.startsWith("Document analysis is temporarily rate-limited") || message.startsWith("Document analysis is busy with other RxCT requests") ? 429
      : message.startsWith("Document analysis is temporarily busy") ? 503
      : isProviderFailure ? 502 : isConfigurationFailure ? 503 : 400;
    return reply({ error: message, stage: isProviderFailure ? "gemini-provider" : isConfigurationFailure ? "configuration" : "request-validation", traceId }, status);
  }
});


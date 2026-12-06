import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { assertGeminiBatchNotTruncated, assertGeminiBatchComplete, buildBatchIdAliases, normalizeBatchResultIds, GEMINI_BATCH_MAX_OUTPUT_TOKENS } from "../_shared/geminiBatchResponse.js";
import { buildClassificationCacheVersion, buildClassificationCacheRows, isValidContentHash, sanitizeClassificationForCache, isCacheableClassification } from "../_shared/documentClassificationCache.js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const MAX_PAGES = 2;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MAX_REQUEST_BYTES = 20 * 1024 * 1024;
const MAX_ENCODED_REQUEST_BYTES = 28 * 1024 * 1024;

const reply = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { ...cors, "Content-Type": "application/json", ...extraHeaders },
});

class DocumentIntelligenceError extends Error {
  code: string;
  retryAfterMs: number;
  status: number;
  constructor(message: string, code: string, retryAfterMs = 0, status = 503) {
    super(message);
    this.name = "DocumentIntelligenceError";
    this.code = code;
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
    this.status = status;
  }
}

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
    throw new DocumentIntelligenceError("The shared document-analysis queue is busy.", "busy", waitMs, 429);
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
      const retryAfter = Math.max(1000, Number(response.headers.get("retry-after")) * 1000 || 10_500);
      throw new DocumentIntelligenceError("The document-analysis provider is rate limited.", "rate_limited", retryAfter, 429);
    }
    if ([500, 502, 503, 504].includes(response.status)) {
      throw new DocumentIntelligenceError("The document-analysis provider is temporarily busy.", "provider_error", 10_500, 503);
    }
    throw new Error(`Document analysis service error ${response.status}: ${providerMessage}`);
  }
  const candidate = payload?.candidates?.[0] || {};
  const finishReason = String(candidate.finishReason || "");
  if (finishReason === "MAX_TOKENS") throw new Error("The document analysis batch response was truncated.");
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
  const key = Deno.env.get("GEMINI_API_KEY") || Deno.env.get("GEMINI_API_KEYS") || Deno.env.get("GOOGLE_API_KEY") || Deno.env.get("GOOGLE_GEMINI_API_KEY");
  const model = "gemini-3.5-flash-lite";
  if (!key) throw new Error("Document analysis credentials are not configured.");
  const documents = Array.isArray(body.documents) ? body.documents.slice(0, 10) : [];
  if (!documents.length) throw new Error("No documents were provided for batch analysis.");
  const subjectCatalog = Array.isArray(body.subjects) ? body.subjects.slice(0, 120) : [];
  const PROMPT_VERSION = "rxct-classifier-v4";
  const subjectBytes = new TextEncoder().encode(JSON.stringify(subjectCatalog));
  const subjectDigest = await crypto.subtle.digest("SHA-256", subjectBytes);
  const subjectVersion = [...new Uint8Array(subjectDigest)].map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 20);
  // The web client sends camelCase; accept snake_case for older callers too.
  const passLevel = String(body.passLevel || body.pass_level || "pass1").toLowerCase() === "pass2" ? "pass2" : "pass1";
  const cacheVersion = buildClassificationCacheVersion(PROMPT_VERSION, subjectVersion, passLevel);
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!serviceRoleKey) throw new Error("RxCT document analysis scheduler is not configured.");
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

  // Classification cache lookup happens before reserving a shared Gemini slot.
  // Only content hashes and classification metadata are stored; never images,
  // extracted text, filenames, account IDs, or other identifying information.
  const validHashes = [...new Set(documents
    .map((doc: any) => String(doc.content_hash || "").toLowerCase())
    .filter((hash: string) => isValidContentHash(hash)))];
  const cacheByHash = new Map<string, any>();
  if (validHashes.length) {
    const { data: cachedRows, error: cacheReadError } = await admin.rpc("rxct_get_document_classification_cache", {
      p_hashes: validHashes,
      p_cache_version: cacheVersion,
    });
    if (cacheReadError) {
      console.error("[RxCT document intelligence]", { traceId, event: "classification-cache.read-failed", message: cacheReadError.message });
    } else {
      for (const row of cachedRows || []) cacheByHash.set(String(row.content_hash), row);
    }
  }
  const resultsById = new Map<string, any>();
  const misses = documents.filter((doc: any) => {
    const hash = String(doc.content_hash || "").toLowerCase();
    const cached = cacheByHash.get(hash);
    if (!cached || !isCacheableClassification(cached.classification || {})) return true;
    const classification = cached.classification || {};
    resultsById.set(String(doc.id), {
      id: String(doc.id),
      text: "",
      confidence: Math.max(0, Math.min(100, Number(classification.confidence) || 0)),
      evidence: classification,
      pages: Array.isArray(doc.pages) ? doc.pages.slice(0, 4).map((page: any) => ({ pageNumber: Number(page.page_number) || 1 })) : [],
      model: cached.model || model,
      cacheHit: true,
    });
    return false;
  });
  console.info("[RxCT document intelligence]", { traceId, event: "classification-cache.checked", requested: documents.length, hits: resultsById.size, misses: misses.length, cacheVersion });
  if (!misses.length) {
    return { status: "completed", model, results: [...resultsById.values()], cacheHits: resultsById.size, cacheMisses: 0 };
  }

  let totalBytes = 0;
  const parts: any[] = [{
    text: `You are RxCT's academic document classifier for OAU pharmacy materials. Classify each supplied document independently. Do NOT transcribe pages or reproduce document text. Use only visible/extracted evidence; never invent evidence or infer a course code from profile context. RxCT taxonomy rule: all PCT (Pharmaceutics) material belongs to Pharmaceutics, including ethical dispensing, dispensing procedures, weighing, product presentation, formulation, preparation, and related pharmaceutical product topics. Do not classify these as a separate Pharmacy Practice subject; Pharmacy Practice is not a separate subject in this taxonomy. Distinguish subjects using the document's actual evidence, not isolated generic words. The allowed subject catalog is: ${JSON.stringify(subjectCatalog)}. Determine pharmaceutical relevance separately from course matching. Use "pharmaceutical" for pharmacy and pharmaceutical-sciences teaching, "non-pharmaceutical" only when the document is unmistakably unrelated to pharmaceutical study, and "uncertain" for interdisciplinary, prerequisite, mixed, or insufficient evidence. Never use the student's profile alone to infer relevance. Return compact JSON only, keep results in exactly the same order as the supplied documents, copy each literal DOCUMENT id exactly (for example d1), and return exactly one result per input id: {"results":[{"id":"exact input id","documentType":"past-question|lecture-notes|slides|textbook|handout|other|uncertain","pharmaceuticalRelevance":"pharmaceutical|non-pharmaceutical|uncertain","pharmaceuticalRelevanceConfidence":0,"titles":["max 3 short exact titles/headings"],"topics":["max 5 short visible topics"],"courseCodes":["only explicitly visible codes"],"subjectCandidates":[{"name":"one of the supplied subject names","confidence":0}],"isQuestionHeavy":false,"isHandwritten":false,"confidence":0,"evidence":"about 300 characters of literal identifying evidence"}]}. Subject candidates must be selected only from the supplied subject catalog; return at most 3 and use exact subject ids and names when possible. Return [] if none fits. Keep evidence brief and specific.`,
  }];
  // Send short aliases instead of 36-char UUIDs: the model was returning altered ids,
  // which made every batch fail validation and discarded good results.
  const idAliases = buildBatchIdAliases(misses.map((doc: any) => String(doc.id)));
  const aliasFor = new Map(idAliases.map((entry) => [entry.id, entry.alias]));
  for (const doc of misses) {
    const id = aliasFor.get(String(doc.id)) || "";
    if (!id) continue;
    parts.push({ text: `DOCUMENT id=${id}; filename=${String(doc.filename || "").slice(0, 255)}; extracted_text=${String(doc.existing_text || "").slice(0, 12000)}` });
    const pages = Array.isArray(doc.pages) ? doc.pages.slice(0, 4) : [];
    for (const page of pages) {
      const image = decodeImage(page.image_data);
      totalBytes += image.bytes;
      if (totalBytes > 18 * 1024 * 1024) throw new Error("Batch visual evidence is too large; reduce image sizes and retry.");
      parts.push({ inline_data: { mime_type: image.mimeType, data: image.data } });
    }
  }

  // Reserve only when at least one document missed the cache. The slot-gate
  // RPC and its 10.5s/45s policy are intentionally unchanged.
  const { data: reservation, error: reservationError } = await admin.rpc("rxct_reserve_gemini_slot");
  if (reservationError || !Array.isArray(reservation) || !reservation[0]) throw new Error("RxCT could not schedule document analysis safely. Please retry shortly.");
  const waitMs = Math.max(0, Number(reservation[0].wait_ms) || 0);
  console.info("[RxCT document intelligence]", { traceId, event: "batch.slot-reserved", accepted: reservation[0].accepted === true, waitMs, missCount: misses.length });
  if (reservation[0].accepted !== true) throw new DocumentIntelligenceError("The shared document-analysis queue is busy.", "busy", waitMs, 429);
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`;
  let response: Response;
  let payload: any = {};
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", maxOutputTokens: GEMINI_BATCH_MAX_OUTPUT_TOKENS, temperature: 0.1 } }),
      signal: AbortSignal.timeout(85_000),
    });
    payload = await response.json().catch(() => ({}));
  } catch {
    throw new Error("The document analysis service could not be reached. The originals remain saved locally.");
  }
  if (!response.ok) {
    const message = String(payload?.error?.message || "Provider request failed").replace(/(?:key|token|authorization)[^,;]*/gi, "[redacted]").slice(0, 300);
    console.error("Document analysis provider rejected the batch", { status: response.status, model, message });
    if (response.status === 429) {
      const retryAfter = Math.max(1000, Number(response.headers.get("retry-after")) * 1000 || 10_500);
      throw new DocumentIntelligenceError("The document-analysis provider is rate limited.", "rate_limited", retryAfter, 429);
    }
    if ([500, 502, 503, 504].includes(response.status)) {
      throw new DocumentIntelligenceError("The document-analysis provider is temporarily busy.", "provider_error", 10_500, 503);
    }
    throw new Error(`Document analysis service error ${response.status}. Please retry shortly; your original remains saved locally.`);
  }
  const candidate = payload?.candidates?.[0] || {};
  assertGeminiBatchNotTruncated(candidate);
  const finishReason = String(candidate.finishReason || "");
  const raw = candidate?.content?.parts?.map((part: any) => part.text || "").join(" ") || "";
  let parsed = parseModelJson(raw);
  if (!parsed || !Array.isArray(parsed.results)) {
    console.error("[RxCT document intelligence]", { traceId, event: "batch.response-parse-failed", finishReason, responseChars: raw.length, durationMs: Date.now() - startedAt });
    throw new Error("The document analysis service returned an unreadable batch result.");
  }
  parsed = normalizeBatchResultIds(parsed, idAliases);
  try {
    assertGeminiBatchComplete(parsed, misses.map((doc: any) => String(doc.id)));
  } catch (error) {
    console.error("[RxCT document intelligence]", {
      traceId,
      event: "batch.response-incomplete",
      expectedDocuments: misses.length,
      returnedDocuments: parsed.results.length,
      message: error instanceof Error ? error.message : "Incomplete batch response.",
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
  const allowed = new Set(misses.map((doc: any) => String(doc.id)));
  const missResults = parsed.results.filter((item: any) => allowed.has(String(item.id))).map((item: any) => {
    const source = misses.find((doc: any) => String(doc.id) === String(item.id));
    const classification = sanitizeClassificationForCache({
      documentType: item.documentType,
      pharmaceuticalRelevance: item.pharmaceuticalRelevance,
      pharmaceuticalRelevanceConfidence: item.pharmaceuticalRelevanceConfidence,
      titles: item.titles,
      topics: item.topics,
      courseCodes: item.courseCodes,
      subjectCandidates: item.subjectCandidates,
      isQuestionHeavy: item.isQuestionHeavy,
      isHandwritten: item.isHandwritten,
      confidence: item.confidence,
      evidence: item.evidence,
    });
    const result = {
      id: String(item.id),
      status: "completed",
      text: "",
      confidence: classification.confidence,
      evidence: classification,
      pages: Array.isArray(source?.pages) ? source.pages.slice(0, 4).map((page: any) => ({ pageNumber: Number(page.page_number) || 1 })) : [{ pageNumber: 1 }],
      model,
      cacheHit: false,
    };
    resultsById.set(result.id, result);
    return result;
  });
  const cacheRows = buildClassificationCacheRows(missResults, misses, cacheVersion, model);
  if (cacheRows.length) {
    const { error: cacheWriteError } = await admin.rpc("rxct_upsert_document_classification_cache", { p_rows: cacheRows });
    if (cacheWriteError) console.error("[RxCT document intelligence]", { traceId, event: "classification-cache.write-failed", message: cacheWriteError.message });
  }
  const merged = [...resultsById.values(), ...missResults.filter((item) => !resultsById.has(item.id))];
  console.info("[RxCT document intelligence]", { traceId, event: "batch.complete", requestedDocuments: documents.length, returnedDocuments: merged.length, cacheHits: documents.length - misses.length, cacheMisses: misses.length, durationMs: Date.now() - startedAt });
  return { status: "completed", model, results: merged, cacheHits: documents.length - misses.length, cacheMisses: misses.length };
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
    if (contentLength > MAX_ENCODED_REQUEST_BYTES) return reply({ error: "The document analysis request is too large.", traceId }, 413);
    const body = await readRequestBody(req);
    console.info("[RxCT document intelligence]", { traceId, event: "request.body-parsed", action: String(body.action || "unknown"), documentCount: Array.isArray(body.documents) ? body.documents.length : undefined, durationMs: Date.now() - requestStartedAt });
    if (body.action === "diagnostics") {
      const events = Array.isArray(body.events) ? body.events.slice(0, 200).map(sanitizeDiagnosticEvent) : [];
      if (!events.length) return reply({ error: "No diagnostic events were provided.", traceId }, 400);
      console.info("[RxCT import diagnostic batch]", { traceId, eventCount: events.length, events });
      return reply({ accepted: events.length, traceId });
    }
    if (body.action === "understand_batch") {
      const result = await understandBatch(body, traceId);
      console.info("[RxCT document intelligence]", { traceId, event: "request.complete", status: 200, durationMs: Date.now() - requestStartedAt });
      return reply({ ...result, traceId });
    }
    if (body.action !== "understand") return reply({ error: "Unknown action.", traceId }, 400);
    const result = await understand(body);
    console.info("[RxCT document intelligence]", { traceId, event: "request.complete", status: 200, durationMs: Date.now() - requestStartedAt });
    return reply({ ...result, traceId });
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
    if (error instanceof DocumentIntelligenceError) {
      const retryAfterSeconds = Math.max(1, Math.ceil(error.retryAfterMs / 1000));
      return reply({
        error: message,
        code: error.code,
        retryAfterMs: error.retryAfterMs,
        stage: "gemini-provider",
        traceId,
      }, error.status, { "Retry-After": String(retryAfterSeconds) });
    }
    const status = message.startsWith("Document analysis is temporarily rate-limited") || message.startsWith("Document analysis is busy with other RxCT requests") ? 429
      : message.startsWith("Document analysis is temporarily busy") ? 503
      : isProviderFailure ? 502 : isConfigurationFailure ? 503 : 400;
    return reply({ error: message, code: "request_failed", retryAfterMs: 0, stage: isProviderFailure ? "gemini-provider" : isConfigurationFailure ? "configuration" : "request-validation", traceId }, status);
  }
});

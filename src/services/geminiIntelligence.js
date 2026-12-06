import { readAccountStorage, writeAccountStorage } from "./accountStorage";
import { supabase } from "./supabase";
import { buildGeminiRequest } from "./geminiIntelligenceCore";
import { buildGeminiBatchSubjectPayload } from "./subjectRecognition";
import { getGeminiRetryMaxAttempts } from "./geminiBatchRetry";
import { logImportEvent, logImportFailure } from "./importDiagnostics";

export const GEMINI_CONSENT_KEY = "gemini-document-intelligence-consent";
const CACHE_KEY = "gemini-document-intelligence-cache-v1";
const FUNCTION_NAME = "rxct-document-intelligence";
const GEMINI_REQUEST_LOCKS = new Map();

async function withAccountGeminiLock(accountId, task) {
  const key = String(accountId || "anonymous");
  const run = async () => {
    const previous = GEMINI_REQUEST_LOCKS.get(key) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    GEMINI_REQUEST_LOCKS.set(key, queued);
    await previous;
    try { return await task(); }
    finally {
      release();
      if (GEMINI_REQUEST_LOCKS.get(key) === queued) GEMINI_REQUEST_LOCKS.delete(key);
    }
  };
  if (globalThis.navigator?.locks?.request) {
    return globalThis.navigator.locks.request(`rxct-gemini-${key}`, { mode: "exclusive" }, run);
  }
  return run();
}

export function hasGeminiConsent(accountId) {
  return readAccountStorage(GEMINI_CONSENT_KEY, false, accountId) === true;
}

export function setGeminiConsent(accountId, enabled) {
  return writeAccountStorage(GEMINI_CONSENT_KEY, Boolean(enabled), accountId);
}

function cacheKey(contentHash) {
  return String(contentHash || "").toLowerCase();
}

export function readGeminiCache(accountId, contentHash) {
  if (!contentHash) return null;
  const cache = readAccountStorage(CACHE_KEY, {}, accountId);
  return cache?.[cacheKey(contentHash)] || null;
}

function writeGeminiCache(accountId, contentHash, value) {
  const documentType = String(value?.evidence?.documentType || "uncertain");
  const confidence = Number(value?.evidence?.confidence ?? value?.confidence) || 0;
  if (!contentHash || !value || documentType === "uncertain" || confidence < 85) return false;
  const cache = readAccountStorage(CACHE_KEY, {}, accountId);
  const entries = Object.entries(cache || {}).slice(-49);
  entries.push([cacheKey(contentHash), { ...value, cachedAt: new Date().toISOString() }]);
  return writeAccountStorage(CACHE_KEY, Object.fromEntries(entries), accountId);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new DOMException("The document intelligence request was cancelled.", "AbortError");
}

function imageDataUrlToBlob(value) {
  const match = String(value || "").match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) throw new Error("A visual page image is invalid.");
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: match[1] });
}

async function invokeBinaryBatch(payload, signal) {
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;
  if (sessionError || !token) throw new Error("Your session expired. Sign in again to analyze these documents.");

  const form = new FormData();
  const metadata = { action: "understand_batch", pass_level: payload.passLevel || "pass1", documents: [] };
  payload.documents.forEach((doc, docIndex) => {
    const pages = [];
    doc.pages.forEach((page, pageIndex) => {
      const key = `page_${docIndex}_${pageIndex}`;
      form.append(key, imageDataUrlToBlob(page.image_data), `${key}.jpg`);
      pages.push({ page_number: page.page_number, file_key: key });
    });
    metadata.documents.push({ ...doc, pages });
  });
  form.append("payload", JSON.stringify(metadata));

  const requestStartedAt = Date.now();
  logImportEvent("gemini.transport.start", { documentCount: payload.documents.length, pageCount: payload.documents.reduce((sum, doc) => sum + doc.pages.length, 0), transport: "multipart" });
  const response = await fetch(`${supabase.supabaseUrl}/functions/v1/${FUNCTION_NAME}`, {
    method: "POST",
    headers: {
      apikey: supabase.supabaseKey,
      Authorization: `Bearer ${token}`,
    },
    body: form,
    signal,
  });
  const data = await response.json().catch(() => ({}));
  logImportEvent("gemini.transport.response", { status: response.status, durationMs: Date.now() - requestStartedAt, returnedDocuments: Array.isArray(data?.results) ? data.results.length : 0, traceId: data?.traceId || undefined });
  if (!response.ok) {
    const error = new Error(data?.error || `Batch document analysis failed (${response.status}).`);
    error.code = String(data?.code || (response.status === 429 ? "busy" : "request_failed"));
    error.retryAfterMs = Math.max(0, Number(data?.retryAfterMs) || Number(response.headers.get("Retry-After")) * 1000 || 0);
    throw error;
  }
  return data;
}

function waitForRetry(ms, signal) {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, Math.max(0, ms));
    function abort() {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      reject(new DOMException("The document intelligence request was cancelled.", "AbortError"));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function invokeBinaryBatchWithRetry(payload, signal, maxRetryWaitMs = Number.POSITIVE_INFINITY) {
  let attempt = 0;
  while (true) {
    attempt += 1;
    throwIfAborted(signal);
    try {
      return await invokeBinaryBatch(payload, signal);
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      const code = String(error?.code || "");
      const maxAttempts = getGeminiRetryMaxAttempts(code);
      if (attempt >= maxAttempts) throw error;
      const serverWait = Math.max(0, Number(error.retryAfterMs) || 10_500);
      if (serverWait > maxRetryWaitMs) {
        error.code = "budget_exhausted";
        error.retryAfterMs = serverWait;
        throw error;
      }
      const jitter = Math.floor(Math.random() * Math.max(1, serverWait * 0.15));
      const waitMs = serverWait + jitter;
      logImportEvent("gemini.chunk.auto-retry", { attempt, maxAttempts, retryAfterMs: waitMs, code }, "warn");
      await waitForRetry(waitMs, signal);
    }
  }
}

export async function requestGeminiEvidence({
  accountId,
  contentHash,
  filename,
  pages,
  existingText,
  profile,
  signal,
  onProgress,
}) {
  if (!hasGeminiConsent(accountId)) return { status: "consent-required", pages: [], text: "", confidence: 0 };
  const cached = readGeminiCache(accountId, contentHash);
  if (cached) return { ...cached, status: "cached" };
  const body = buildGeminiRequest({ filename, contentHash, pages, existingText, profile });
  if (!body.pages.length) return { status: "not-needed", pages: [], text: "", confidence: 0 };
  throwIfAborted(signal);
  onProgress?.({ stage: "visual-analysis", completed: 0, total: body.pages.length });
  const { data, error } = await supabase.functions.invoke(FUNCTION_NAME, { body });
  throwIfAborted(signal);
  if (error) {
    // Supabase FunctionsHttpError stores the Edge Function response in context.
    // Read it so Google validation errors survive instead of becoming generic SDK errors.
    let detail = "";
    try {
      const context = error.context;
      if (context && typeof context.clone === "function") {
        const payload = await context.clone().json();
        detail = String(payload?.error || payload?.message || "");
      }
    } catch { /* keep the SDK message when the response isn't JSON */ }
    throw new Error(detail || error.message || "Document analysis is unavailable.");
  }
  if (data?.error) throw new Error(data.error);
  const result = {
    status: data?.status || "completed",
    text: String(data?.text || "").trim(),
    pages: Array.isArray(data?.pages) ? data.pages : [],
    confidence: Number(data?.confidence) || 0,
    evidence: data?.evidence || {},
    model: data?.model || null,
  };
  writeGeminiCache(accountId, contentHash, result);
  onProgress?.({ stage: "visual-analysis", completed: body.pages.length, total: body.pages.length });
  return result;
}

export async function requestGeminiBatchEvidence({ accountId, documents, signal, onProgress, maxRetryWaitMs = Number.POSITIVE_INFINITY }) {
  if (!hasGeminiConsent(accountId)) throw new Error("Visual document analysis consent is required.");
  const batchStartedAt = Date.now();
  logImportEvent("gemini.batch.start", { candidateDocuments: (documents || []).length });
  const pending = (documents || []).filter((doc) => doc?.id && ((Array.isArray(doc.pages) && doc.pages.length > 0) || String(doc.existingText || "").trim()));
  const results = new Map();
  // Batch classifications are always checked by the server so prompt/subject
  // cache-version changes can invalidate old results for every student.
  const uncached = [...pending];
  throwIfAborted(signal);

  // Keep each request comfortably below the Edge Function's 18 MiB decoded
  // image budget. Never silently drop later documents from a large batch.
  const MAX_BATCH_IMAGE_BYTES = 16 * 1024 * 1024;
  const chunks = [];
  let currentChunk = [];
  let currentBytes = 0;
  for (const doc of uncached) {
    const pages = (Array.isArray(doc.pages) ? doc.pages : []).slice(0, Math.max(1, Number(doc.maxPages) || 2));
    let pageBytes = pages.reduce((sum, page) =>
      sum + Math.ceil(String(page?.imageData || "").length * 0.75), 0);
    let boundedPages = pages;
    if (pageBytes > MAX_BATCH_IMAGE_BYTES) {
      boundedPages = pages.slice(0, 1);
      pageBytes = boundedPages.reduce((sum, page) =>
        sum + Math.ceil(String(page?.imageData || "").length * 0.75), 0);
    }
    if (pageBytes > MAX_BATCH_IMAGE_BYTES) {
      results.set(doc.id, {
        status: "failed",
        text: "",
        pages: [],
        confidence: 0,
        evidence: {},
        error: "This document's representative image is too large to analyze safely.",
      });
      continue;
    }
    // Keep model output bounded: a single 20-document response can be
    // truncated even when the image payload fits. Small independent chunks
    // let every document receive its own result and isolate failures.
    if (currentChunk.length >= 4 || (currentChunk.length && currentBytes + pageBytes > MAX_BATCH_IMAGE_BYTES)) {
      chunks.push(currentChunk);
      currentChunk = [];
      currentBytes = 0;
    }
    currentChunk.push({ ...doc, pages: boundedPages });
    currentBytes += pageBytes;
  }
  if (currentChunk.length) chunks.push(currentChunk);
  logImportEvent("gemini.batch.chunked", { candidateDocuments: pending.length, uncachedDocuments: uncached.length, cachedDocuments: results.size, chunks: chunks.length, oversizedDocuments: results.size - (pending.length - uncached.length) });

  let completedDocuments = results.size;
  for (const [chunkIndex, chunk] of chunks.entries()) {
    throwIfAborted(signal);
    logImportEvent("gemini.chunk.start", { chunkIndex, chunkCount: chunks.length, documentCount: chunk.length, pageCount: chunk.reduce((sum, doc) => sum + doc.pages.length, 0) });
    const payload = {
      action: "understand_batch",
      passLevel: chunk.some((doc) => doc.passLevel === "pass2") ? "pass2" : "pass1",
      ...buildGeminiBatchSubjectPayload(chunk),
      documents: chunk.map((doc) => ({
        id: String(doc.id),
        filename: String(doc.filename || "document").slice(0, 255),
        content_hash: String(doc.contentHash || ""),
        existing_text: String(doc.existingText || "").slice(0, 12_000),
        pages: doc.pages.slice(0, Number(doc.maxPages) || 2).map((page) => ({
          page_number: page.pageNumber || 1,
          image_data: page.imageData || (page.data
            ? `data:${page.mimeType || "image/jpeg"};base64,${btoa(Array.from(page.data, (byte) => String.fromCharCode(byte)).join(""))}`
            : null),
        })).filter((page) => page.image_data),
      })),
    };
    try {
      // Multipart binary transport avoids the ~33% base64 JSON expansion.
      const data = await withAccountGeminiLock(accountId, () => invokeBinaryBatchWithRetry(payload, signal, maxRetryWaitMs));
      throwIfAborted(signal);
      if (data?.error) throw new Error(data.error);
      const returnedIds = new Set();
      for (const item of data?.results || []) {
        const source = chunk.find((doc) => doc.id === item.id);
        if (!source) continue;
        returnedIds.add(source.id);
        const result = {
          status: "completed",
          text: String(item.text || "").trim(),
          pages: Array.isArray(item.pages) ? item.pages : [],
          confidence: Number(item.confidence) || 0,
          evidence: item.evidence || {},
          model: data.model || null,
        };
        if (result.text || Object.keys(result.evidence).length || result.confidence > 0) {
          results.set(source.id, result);
        } else {
          results.set(source.id, {
            ...result,
            status: "failed",
            error: "No usable visual evidence was returned for this document.",
          });
        }
      }
      for (const doc of chunk) {
        if (!returnedIds.has(doc.id)) {
          results.set(doc.id, {
            status: "failed",
            text: "",
            pages: [],
            confidence: 0,
            evidence: {},
            error: "The visual analysis service omitted this document from its response.",
          });
        }
      }
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      logImportFailure("gemini.chunk.failed", error, { chunkIndex, chunkCount: chunks.length, documentCount: chunk.length });
      for (const doc of chunk) results.set(doc.id, {
        status: "queued",
        text: "",
        pages: [],
        confidence: 0,
        evidence: {},
        retryAfterMs: Math.max(10_500, Number(error?.retryAfterMs) || 30_000),
        error: String(error?.message || "Visual analysis is queued for background processing.").slice(0, 240),
      });
    }
    logImportEvent("gemini.chunk.complete", { chunkIndex, chunkCount: chunks.length, chunkDocuments: chunk.length, resultsSoFar: results.size });
    completedDocuments += chunk.length;
    onProgress?.({
      stage: "visual-analysis",
      completed: Math.min(completedDocuments, pending.length),
      total: pending.length,
    });
  }
  logImportEvent("gemini.batch.complete", { candidateDocuments: pending.length, results: results.size, failed: [...results.values()].filter((item) => item.status === "failed").length, durationMs: Date.now() - batchStartedAt });
  return results;
}

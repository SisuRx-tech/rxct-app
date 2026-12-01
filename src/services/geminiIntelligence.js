import { readAccountStorage, writeAccountStorage } from "./accountStorage";
import { supabase } from "./supabase";
import { buildGeminiRequest } from "./geminiIntelligenceCore";

export const GEMINI_CONSENT_KEY = "gemini-document-intelligence-consent";
const CACHE_KEY = "gemini-document-intelligence-cache-v1";
const FUNCTION_NAME = "rxct-document-intelligence";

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
  if (!contentHash || !value) return false;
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
  const metadata = { action: "understand_batch", documents: [] };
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
  if (!response.ok) throw new Error(data?.error || `Batch document analysis failed (${response.status}).`);
  return data;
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

export async function requestGeminiBatchEvidence({ accountId, documents, signal, onProgress }) {
  if (!hasGeminiConsent(accountId)) throw new Error("Visual document analysis consent is required.");
  const pending = (documents || []).filter((doc) => doc?.id && Array.isArray(doc.pages) && doc.pages.length);
  const results = new Map();
  const uncached = [];
  for (const doc of pending) {
    const cached = readGeminiCache(accountId, doc.contentHash);
    if (cached) results.set(doc.id, { ...cached, status: "cached" });
    else uncached.push(doc);
  }
  if (!uncached.length) return results;
  throwIfAborted(signal);
  onProgress?.({ stage: "visual-preparing", completed: 0, total: uncached.length });
  let encodedBytes = 0;
  const bounded = [];
  for (const doc of uncached) {
    const pages = doc.pages.slice(0, 3);
    const estimatedBytes = pages.reduce((sum, page) =>
      sum + Math.ceil(String(page?.imageData || "").length * 0.75), 0);
    if (encodedBytes + estimatedBytes > 19 * 1024 * 1024) continue;
    encodedBytes += estimatedBytes;
    bounded.push({ ...doc, pages });
  }
  if (!bounded.length) return results;
  const payload = {
    action: "understand_batch",
    documents: bounded.map((doc) => ({
      id: String(doc.id),
      filename: String(doc.filename || "document").slice(0, 255),
      content_hash: String(doc.contentHash || ""),
      existing_text: String(doc.existingText || "").slice(0, 2500),
      pages: doc.pages.slice(0, 3).map((page) => ({
        page_number: page.pageNumber || 1,
        image_data: page.imageData || (page.data ? `data:${page.mimeType || "image/jpeg"};base64,${btoa(Array.from(page.data, (byte) => String.fromCharCode(byte)).join(""))}` : null),
      })).filter((page) => page.image_data),
    })),
  };
  // Page images travel as binary multipart parts instead of base64 JSON.
  // This avoids the ~33% payload expansion on mobile connections.
  const data = await invokeBinaryBatch(payload, signal);
  throwIfAborted(signal);
  if (data?.error) throw new Error(data.error);
  for (const item of data?.results || []) {
    const result = {
      status: "completed",
      text: String(item.text || "").trim(),
      pages: Array.isArray(item.pages) ? item.pages : [],
      confidence: Number(item.confidence) || 0,
      evidence: item.evidence || {},
      model: data.model || null,
    };
    const source = bounded.find((doc) => doc.id === item.id);
    // Structured classification is useful even when transcription is empty.
    // Never discard a valid evidence-only response and trigger per-file fallback.
    if (source && (result.text || Object.keys(result.evidence).length || result.confidence > 0)) {
      results.set(source.id, result);
      writeGeminiCache(accountId, source.contentHash, result);
    }
  }
  onProgress?.({ stage: "visual-analysis", completed: uncached.length, total: uncached.length });
  return results;
}

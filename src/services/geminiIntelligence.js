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
    throw new Error(detail || error.message || "Visual document analysis is unavailable.");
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

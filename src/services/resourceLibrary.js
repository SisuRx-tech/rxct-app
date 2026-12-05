import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { readAccountStorage, writeAccountStorage } from "./accountStorage";
import { validatePdfBytes, readAndValidatePdf } from "./resourceValidation";
import {
  getPdfPageSample,
  MAX_EXTRACTED_PAGES,
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_PDF_BYTES,
} from "./pdfProcessing";
import {
  buildContentSignature,
  isCautiousNearDuplicate,
  normalizeDocumentContent,
} from "./documentIdentity";
import { getDocumentFormat, readDocumentBytes } from "./documentExtraction";
import { createDocumentGlimpseFromBlob } from "./documentGlimpse";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

const DB_NAME = "rxct-resources";
const DB_VERSION = 3;
const STORE_NAME = "documents";
const CORRECTIONS_KEY = "resource-course-corrections";
const STOP_WORDS = new Set([
  "and", "the", "for", "with", "from", "into", "of", "in", "to",
  "a", "an", "on", "or", "by", "this", "that", "these", "those",
  "lecture", "notes", "note", "slides", "slide", "document", "pdf",
]);

function requireAccount(accountId) {
  if (!accountId) throw new Error("A signed-in account is required.");
  return String(accountId);
}

let databasePromise;

function openDatabase() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("This browser does not support local document storage."));
  }

  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const database = request.result;
      const store = database.objectStoreNames.contains(STORE_NAME)
        ? request.transaction.objectStore(STORE_NAME)
        : database.createObjectStore(STORE_NAME, { keyPath: "id" });

      if (!store.indexNames.contains("accountId")) {
        store.createIndex("accountId", "accountId", { unique: false });
      }
      if (!store.indexNames.contains("updatedAt")) {
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
      if (!store.indexNames.contains("contentHash")) {
        store.createIndex("contentHash", "contentHash", { unique: false });
      }
      if (!store.indexNames.contains("accountContentHash")) {
        store.createIndex("accountContentHash", ["accountId", "contentHash"], { unique: false });
      }
      if (!store.indexNames.contains("normalizedContentHash")) {
        store.createIndex("normalizedContentHash", "normalizedContentHash", { unique: false });
      }
      if (!store.indexNames.contains("accountNormalizedContentHash")) {
        store.createIndex("accountNormalizedContentHash", ["accountId", "normalizedContentHash"], { unique: false });
      }
    };

    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => {
      databasePromise = null;
      reject(request.error || new Error("Could not open local document storage."));
    };
  });

  return databasePromise;
}

function transactionRequest(mode, callback) {
  return openDatabase().then((database) => new Promise((resolve, reject) => {
    const transaction = database.transaction(STORE_NAME, mode);
    let result;
    try {
      result = callback(transaction.objectStore(STORE_NAME), transaction);
    } catch (error) {
      transaction.abort();
      reject(error);
      return;
    }
    transaction.oncomplete = () => {
      if (result && typeof result.then === "function") {
        result.then(resolve, reject);
      } else if (result && typeof result.onsuccess !== "undefined") {
        resolve(result.result);
      } else {
        resolve(result);
      }
    };
    transaction.onerror = () => {
      reject(transaction.error || new Error("Local document storage failed."));
    };
    transaction.onabort = () => {
      reject(transaction.error || new Error("Local document storage was aborted."));
    };
  }));
}

export function getResources(accountId) {
  const id = requireAccount(accountId);

  return transactionRequest("readonly", (store) =>
    store.index("accountId").getAll(id),
  ).then((resources) =>
    resources.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)),
  );
}

export async function recoverProcessingResources(accountId) {
  const resources = await getResources(accountId);
  const interrupted = resources
    .filter((resource) => ["processing", "staged", "analysing"].includes(resource.recognitionStatus))
    .map((resource) => ({
      ...resource,
      assignmentStatus: "unassigned",
      recognitionStatus: "awaiting-classification",
      publicationStatus: "staged",
      processingError: resource.processingError || "Import was interrupted before document understanding completed.",
      updatedAt: new Date().toISOString(),
    }));

  if (interrupted.length) await saveResources(interrupted);

  // An upload may be interrupted after its original is stored but before its
  // page/format glimpse finishes. Resume that local-only preparation on the
  // next app load; never leave an uploaded document hidden indefinitely.
  const pendingUploads = resources.filter((resource) =>
    resource.publicationStatus === "staged" &&
    resource.recognitionStatus === "unorganized" &&
    resource.blob &&
    resource.glimpseStatus !== "ready",
  );
  const recoveredUploads = await Promise.all(pendingUploads.map(async (resource) => {
    try {
      const glimpse = await createDocumentGlimpseFromBlob(resource);
      return await updateResource(accountId, resource.id, {
        glimpse,
        pageCount: glimpse.pageCount || resource.pageCount || 0,
        glimpseStatus: "ready",
        publicationStatus: "published",
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      return updateResource(accountId, resource.id, {
        glimpseStatus: "failed",
        publicationStatus: "published",
        processingError: "Document page details could not be prepared. You can still organize this file.",
        updatedAt: new Date().toISOString(),
      });
    }
  }));
  return [...interrupted, ...recoveredUploads];
}

function validateResource(resource) {
  if (!resource || !resource.id) throw new Error("This document is missing its storage ID.");
  requireAccount(resource.accountId);
  if (resource.mimeType && !resource.name) throw new Error("A stored document must include its filename.");
  if (resource.name || resource.mimeType) getDocumentFormat({ name: resource.name, type: resource.mimeType });
}

export async function saveResource(resource) {
  validateResource(resource);
  const id = String(resource.accountId);
  const existing = await transactionRequest("readonly", (store) => store.get(resource.id));
  if (existing && String(existing.accountId) !== id) {
    throw new Error("This document does not belong to the signed-in account.");
  }

  return transactionRequest("readwrite", (store) => store.put({
    ...resource,
    accountId: id,
    updatedAt: resource.updatedAt || new Date().toISOString(),
  }));
}

export async function saveResources(resources) {
  if (!Array.isArray(resources) || !resources.length) return [];
  resources.forEach(validateResource);
  const accountIds = new Set(resources.map((resource) => String(resource.accountId)));
  if (accountIds.size !== 1) throw new Error("A bulk save must contain one account.");

  const accountId = [...accountIds][0];
  const ids = resources.map((resource) => resource.id);
  const existing = await transactionRequest("readonly", (store) =>
    store.index("accountId").getAll(accountId),
  );
  const existingById = new Map(existing.map((resource) => [resource.id, resource]));
  const conflicting = ids
    .map((id) => existingById.get(id))
    .filter(Boolean);
  if (conflicting.some((resource) => String(resource.accountId) !== accountId)) {
    throw new Error("A document in this batch does not belong to the signed-in account.");
  }

  return transactionRequest("readwrite", (store) => {
    resources.forEach((resource) => store.put({
      ...resource,
      accountId,
      updatedAt: resource.updatedAt || new Date().toISOString(),
    }));
    return resources;
  });
}

/* Kept separate from saveResource so callers can make the ownership boundary
 * explicit when updating metadata without touching the stored Blob. */
export async function updateResource(accountId, resourceId, changes) {
  const id = requireAccount(accountId);
  const existing = await transactionRequest("readonly", (store) => store.get(resourceId));
  if (!existing || String(existing.accountId) !== id) {
    throw new Error("This document does not belong to the signed-in account.");
  }
  const updated = { ...existing, ...changes, id: existing.id, accountId: id };
  await saveResource(updated);
  // IndexedDB put resolves without returning the stored record. Return the
  // committed value so upload subscribers can publish staged resources with
  // their completed page-count and format metadata without a refresh.
  return updated;
}

/* Legacy single-record API. */
export function saveResourceLegacy(resource) {
  requireAccount(resource.accountId);
  if (!resource.id) throw new Error("This document is missing its storage ID.");
  return transactionRequest("readwrite", (store) => store.put(resource));
}

export async function removeResource(accountId, resourceId) {
  const id = requireAccount(accountId);
  const existing = await transactionRequest("readonly", (store) =>
    store.get(resourceId),
  );

  if (!existing || String(existing.accountId) !== id) {
    throw new Error("This document does not belong to the signed-in account.");
  }

  return transactionRequest("readwrite", (store) => store.delete(resourceId));
}

function readCorrections(accountId) {
  const value = readAccountStorage(CORRECTIONS_KEY, {}, requireAccount(accountId));
  return value && typeof value === "object" ? value : {};
}

function normalizeTokens(value) {
  return [...new Set(
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((token) => token.length > 3 && !STOP_WORDS.has(token)),
  )].slice(0, 180);
}

function tokenSimilarity(left, right) {
  const a = new Set(left || []);
  const b = new Set(right || []);
  if (!a.size || !b.size) return 0;

  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;

  return overlap / Math.sqrt(a.size * b.size);
}

export function getRememberedCorrection(accountId, documentFingerprint, documentText = "") {
  const corrections = readCorrections(accountId);
  const exact = corrections.exact?.[documentFingerprint] || corrections[documentFingerprint];

  if (exact) return { courseId: exact, source: "exact", confidence: 1 };

  const tokens = normalizeTokens(documentText);
  if (tokens.length < 8) return null;

  const adaptive = (corrections.patterns || [])
    .filter((pattern) => pattern.status === "active" && pattern.evidenceCount >= 3)
    .map((pattern) => ({
      ...pattern,
      confidence: tokenSimilarity(tokens, pattern.tokens),
    }))
    .filter((pattern) => pattern.confidence >= 0.72)
    .sort((a, b) => b.confidence - a.confidence)[0];

  if (adaptive) {
    return {
      courseId: adaptive.courseId,
      source: "adaptive",
      patternId: adaptive.id,
      confidence: Math.min(0.97, adaptive.confidence * adaptive.ruleConfidence),
      evidenceCount: adaptive.evidenceCount,
    };
  }

  const matches = (corrections.examples || [])
    .map((example) => ({
      ...example,
      confidence: tokenSimilarity(tokens, example.tokens),
    }))
    .filter((example) => example.confidence >= 0.78)
    .sort((a, b) => b.confidence - a.confidence);

  const best = matches[0];
  const secondDifferentCourse = matches.find(
    (match) => match.courseId !== best?.courseId,
  );

  if (!best) return null;
  if (secondDifferentCourse && best.confidence - secondDifferentCourse.confidence < 0.12) {
    return null;
  }

  return {
    courseId: best.courseId,
    source: "learned",
    confidence: best.confidence,
  };
}

function promotePatterns(corrections) {
  const examples = corrections.examples || [];
  const groups = [];

  for (const example of examples) {
    let group = groups.find((candidate) =>
      candidate.courseId === example.courseId &&
      tokenSimilarity(candidate.tokens, example.tokens) >= 0.68,
    );

    if (!group) {
      group = {
        courseId: example.courseId,
        tokens: [...example.tokens],
        fingerprints: new Set(),
        examples: [],
      };
      groups.push(group);
    }

    group.fingerprints.add(example.fingerprint);
    group.examples.push(example);
    // Keep the representative vocabulary compact and evidence-based.
    group.tokens = [...new Set([...group.tokens, ...example.tokens])].slice(0, 80);
  }

  const previous = new Map((corrections.patterns || []).map((pattern) => [pattern.id, pattern]));
  corrections.patterns = groups
    .filter((group) => group.fingerprints.size >= 3)
    .map((group) => {
      const id = `course:${group.courseId}:${[...group.tokens].slice(0, 8).join("-")}`;
      const old = previous.get(id);
      return {
        id,
        courseId: group.courseId,
        tokens: group.tokens,
        evidenceCount: group.fingerprints.size,
        ruleConfidence: Math.min(1, 0.78 + group.fingerprints.size * 0.04),
        scope: "account",
        status: old?.status === "retired" &&
          group.fingerprints.size <= (old.evidenceCount || 0)
          ? "retired"
          : "active",
        evidenceFingerprints: [...group.fingerprints],
        origin: "verified-account-corrections",
        createdAt: old?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        history: [
          ...(old?.history || []),
          {
            evidenceCount: group.fingerprints.size,
            updatedAt: new Date().toISOString(),
          },
        ].slice(-20),
      };
    });

  return corrections.patterns;
}

export function rememberCorrection(
  accountId,
  documentFingerprint,
  courseId,
  documentText = "",
  metadata = {},
) {
  const id = requireAccount(accountId);
  if (!documentFingerprint || !courseId) return false;

  const corrections = readCorrections(id);
  const evidenceLevel = metadata.evidenceLevel || "strong";
  corrections.exact = corrections.exact || {};
  corrections.events = corrections.events || [];
  corrections.events.unshift({
    type: "course-correction",
    fingerprint: documentFingerprint,
    courseId,
    previousCourseId: metadata.previousCourseId || null,
    previousConfidence: metadata.previousConfidence || null,
    evidenceLevel,
    source: "user-confirmed",
    validated: evidenceLevel === "strong",
    observedAt: new Date().toISOString(),
  });
  corrections.events = corrections.events.slice(0, 200);

  // A placement made while the document is unclassified is useful context,
  // but it is not enough evidence to teach a reusable recognition rule.
  if (evidenceLevel !== "strong") return writeAccountStorage(CORRECTIONS_KEY, corrections, id);

  corrections.exact[documentFingerprint] = courseId;

  const tokens = normalizeTokens(documentText);
  if (tokens.length >= 8) {
    corrections.examples = (corrections.examples || []).filter(
      (example) => example.fingerprint !== documentFingerprint,
    );

    corrections.examples.unshift({
      fingerprint: documentFingerprint,
      courseId,
      tokens,
      updatedAt: new Date().toISOString(),
    });

    // Keep a small, account-local learning set.
    corrections.examples = corrections.examples.slice(0, 80);
  }

  promotePatterns(corrections);

  return writeAccountStorage(CORRECTIONS_KEY, corrections, id);
}

export function recordRecognitionObservation(accountId, observation = {}) {
  const id = requireAccount(accountId);
  const corrections = readCorrections(id);
  corrections.events = corrections.events || [];
  corrections.events.unshift({
    type: "recognition-observation",
    fingerprint: observation.fingerprint || null,
    failureSignals: observation.failureSignals || [],
    confidence: Number(observation.confidence) || 0,
    candidateCourseId: observation.candidateCourseId || null,
    observedAt: new Date().toISOString(),
  });
  corrections.events = corrections.events.slice(0, 200);
  return writeAccountStorage(CORRECTIONS_KEY, corrections, id);
}

export function getAdaptivePatterns(accountId) {
  return readCorrections(requireAccount(accountId)).patterns || [];
}

export function rollbackAdaptivePattern(accountId, patternId) {
  const id = requireAccount(accountId);
  const corrections = readCorrections(id);
  const pattern = (corrections.patterns || []).find((item) => item.id === patternId);
  if (!pattern) return false;
  pattern.status = "retired";
  pattern.retiredAt = new Date().toISOString();
  pattern.history = [
    ...(pattern.history || []),
    { status: "retired", updatedAt: pattern.retiredAt },
  ].slice(-20);
  return writeAccountStorage(CORRECTIONS_KEY, corrections, id);
}

async function fingerprint(file, text) {
  const source = `${file.name}:${file.size}:${file.lastModified}:${text.slice(0, 2000)}`;

  if (globalThis.crypto?.subtle) {
    const bytes = new TextEncoder().encode(source);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  return source;
}

export async function extractPdfText(file, existingBytes = null, options = {}) {
  if (!file || typeof file.arrayBuffer !== "function") {
    throw new Error("A valid PDF file is required for document analysis.");
  }
  if (Number(file.size || 0) > MAX_PDF_BYTES) {
    throw new Error(`${file.name || "This PDF"} is too large to analyse safely (maximum ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB).`);
  }

  // PDF.js may detach the ArrayBuffer it receives. Keep the validation/hash
  // buffer intact because OCR may need the same bytes immediately afterward.
  const data = existingBytes
    ? existingBytes.slice()
    : new Uint8Array(await file.arrayBuffer());
  const maxPages = Math.max(1, Math.min(MAX_EXTRACTED_PAGES, Number(options.maxPages) || MAX_EXTRACTED_PAGES));
  const maxChars = Math.max(1000, Math.min(MAX_EXTRACTED_TEXT_CHARS, Number(options.maxChars) || MAX_EXTRACTED_TEXT_CHARS));
  const loadingTask = pdfjsLib.getDocument({ data });
  let document;
  let text = "";
  let truncated = false;
  const pageTextLengths = {};

  try {
    document = await loadingTask.promise;
    // PDF metadata is a bounded identity cue, not a second extraction pass.
    // Many textbooks place their only useful subject title in document
    // metadata while sampled page text begins with copyright/front matter.
    try {
      const metadata = await document.getMetadata?.();
      const metadataText = [metadata?.info?.Title, metadata?.info?.Subject]
        .map((value) => String(value || "").trim())
        .filter(Boolean)
        .join("\n")
        .slice(0, 500);
      if (metadataText) text = `[PDF_TITLE] ${metadataText}\n`;
    } catch {
      // Metadata is optional and must never make an otherwise readable PDF
      // fail recognition.
    }
    const pageNumbers = getPdfPageSample(document.numPages, maxPages);

    for (const pageNumber of pageNumbers) {
      if (text.length >= maxChars) {
        truncated = true;
        break;
      }

      let page;
      try {
        page = await document.getPage(pageNumber);
        const content = await page.getTextContent();
        const pageMarker = `[PDF_PAGE ${pageNumber}]\n`;
        if (text.length + pageMarker.length <= maxChars) text += pageMarker;
        for (const item of content.items || []) {
          const value = String(item.str || "").trim();
          if (!value) continue;
          // Preserve lightweight PDF layout cues for recognition. PDF.js
          // exposes line endings on text items; page breaks also help the
          // recognizer distinguish headings from body text without retaining
          // the full document or rendering pages.
          const separator = text
            ? (item.hasEOL ? "\n" : " ")
            : "";
          const remaining = maxChars - text.length - separator.length;
          if (remaining <= 0) {
            truncated = true;
            break;
          }
          text += separator + value.slice(0, remaining);
          if (value.length > remaining) {
            truncated = true;
            break;
          }
        }
        pageTextLengths[pageNumber] = content.items
          ?.map((item) => String(item.str || "").trim())
          .filter(Boolean)
          .join(" ").length || 0;
        if (text && !text.endsWith("\n") && text.length < maxChars) text += "\n";
      } catch (pageError) {
        // A damaged or image-only page must not turn an otherwise valid PDF
        // into a failed import. Keep its page slot empty so OCR can target it.
        pageTextLengths[pageNumber] = 0;
        if (text.length + 20 <= maxChars) text += `[PDF_PAGE ${pageNumber}]\n`;
        if (pageError?.name === "PasswordException") throw pageError;
      } finally {
        page?.cleanup?.();
      }

      if (options.allowEarlyStop && await options.shouldStop?.({
        text,
        pageNumber,
        pageCount: document.numPages,
        sampledPages: pageNumbers.slice(0, pageNumbers.indexOf(pageNumber) + 1),
      })) {
        truncated = pageNumber !== pageNumbers.at(-1);
        break;
      }
    }

    return {
      text,
      pageCount: document.numPages,
      sampledPages: pageNumbers,
      pageTextLengths,
      truncated,
      extractionStatus: text.trim() ? "text" : "scanned-or-empty",
    };
  } catch (error) {
    const name = error?.name || "";
    if (/password/i.test(name) || /password/i.test(error?.message || "")) {
      throw new Error("This PDF is password-protected and cannot be analysed automatically.", { cause: error });
    }
    if (/invalid|format|missing|corrupt/i.test(error?.message || "")) {
      throw new Error("This PDF appears to be corrupt or unreadable.", { cause: error });
    }
    throw new Error(`PDF analysis failed${file.name ? ` for ${file.name}` : ""}.`, { cause: error });
  } finally {
    try {
      document?.cleanup?.();
    } finally {
      try {
        await document?.destroy?.();
      } finally {
        await loadingTask.destroy?.();
      }
    }
  }
}


export { fingerprint };

export async function hashPdfContent(file, existingBytes = null) {
  if (!file || typeof file.arrayBuffer !== "function") {
    throw new Error("A valid document file is required to calculate its content hash.");
  }

  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure PDF duplicate detection is unavailable in this browser.");
  }

  const bytes = existingBytes || await file.arrayBuffer();
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);

  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

// Kept as a separate generic name for the multi-format importer while the
// PDF-specific export remains available to existing integrations.
export const hashDocumentContent = hashPdfContent;

export async function hashNormalizedContent(text) {
  const normalized = normalizeDocumentContent(text);
  if (!normalized) return "";
  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure document identity is unavailable in this browser.");
  }
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(normalized),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function findDuplicateResource(accountId, contentHash) {
  const id = requireAccount(accountId);
  if (!contentHash) return null;

  const indexed = await transactionRequest("readonly", (store) =>
    store.index("accountContentHash").getAll([id, contentHash]),
  );
  if (indexed[0]) return indexed[0];

  const resources = await getResources(id);

  for (const resource of resources) {
    let existingHash = resource.contentHash;

    // Older documents predate content hashes. Fingerprint their stored
    // PDF once, then cache the hash without changing their other metadata.
    if (!existingHash && resource.blob) {
      existingHash = await hashPdfContent(resource.blob);
      await saveResource({ ...resource, contentHash: existingHash });
    }

    if (existingHash === contentHash) return resource;
  }

  return null;
}

export async function findDuplicateResources(accountId, contentHashes) {
  const id = requireAccount(accountId);
  const hashes = [...new Set((contentHashes || []).filter(Boolean))];
  if (!hashes.length) return new Map();
  const result = new Map();
  const matches = await Promise.all(hashes.map((contentHash) =>
    transactionRequest("readonly", (store) =>
      store.index("accountContentHash").getAll([id, contentHash]),
    ),
  ));
  matches.flat().forEach((resource) => result.set(resource.contentHash, resource));

  // Older records may not have a contentHash index entry. Only scan and hash
  // when the indexed lookup did not find every requested hash.
  if (result.size < hashes.length) {
    const resources = await getResources(id);
    for (const resource of resources) {
      if (result.has(resource.contentHash) || !resource.blob) continue;
      const existingHash = await hashPdfContent(resource.blob);
      if (hashes.includes(existingHash)) {
        const updated = { ...resource, contentHash: existingHash };
        await saveResource(updated);
        result.set(existingHash, updated);
      }
    }
  }

  return result;
}

export async function findDuplicateResourceByNormalizedHash(accountId, normalizedContentHash, excludeId = null) {
  const id = requireAccount(accountId);
  if (!normalizedContentHash) return null;
  const matches = await transactionRequest("readonly", (store) =>
    store.index("accountNormalizedContentHash").getAll([id, normalizedContentHash]),
  );
  const indexedMatch = matches.find((resource) => resource.id !== excludeId);
  if (indexedMatch) return indexedMatch;

  // Backfill older local records lazily. Records imported before normalized
  // identity existed may still have bounded extracted text but no index entry.
  const resources = await getResources(id);
  for (const resource of resources) {
    if (resource.id === excludeId || resource.normalizedContentHash || !resource.text) continue;
    const existingHash = await hashNormalizedContent(resource.text);
    const updated = { ...resource, normalizedContentHash: existingHash };
    await saveResource(updated);
    if (existingHash === normalizedContentHash) return updated;
  }

  return null;
}

export async function findNearDuplicateResources(accountId, signature, excludeId = null) {
  const resources = await getResources(accountId);
  const matches = [];
  for (const resource of resources) {
    if (resource.id === excludeId) continue;
    let existingSignature = resource.contentSignature;
    if (!existingSignature && resource.text) {
      existingSignature = buildContentSignature(resource.text);
      await saveResource({ ...resource, contentSignature: existingSignature });
    }
    if (isCautiousNearDuplicate(signature, existingSignature)) matches.push(resource);
  }
  return matches;
}

export { buildContentSignature };

export async function validatePdfFile(file, existingBytes = null) {
  if (!file || typeof file.arrayBuffer !== "function") {
    throw new Error("A valid PDF file is required.");
  }
  if (Number(file.size || 0) > MAX_PDF_BYTES) {
    throw new Error(`${file.name || "This PDF"} is too large (maximum ${Math.round(MAX_PDF_BYTES / (1024 * 1024))} MB).`);
  }
  const bytes = existingBytes || await readAndValidatePdf(file);
  if (!validatePdfBytes(bytes)) throw new Error(`${file.name || "The file"} is not a valid PDF.`);
  let document;
  let loadingTask;
  try {
    // Validate the PDF container, not its text layer. Scanned PDFs commonly
    // have zero text items and are still valid documents for OCR.
    // PDF.js may transfer and detach the supplied ArrayBuffer. Validate a
    // private copy so the original bytes remain usable by hashing, storage,
    // text extraction, and OCR later in the same import.
    loadingTask = pdfjsLib.getDocument({ data: bytes.slice() });
    document = await loadingTask.promise;
    if (!document.numPages) throw new Error("The PDF contains no pages.");
  } catch (error) {
    throw new Error(`${file.name || "This PDF"} is corrupt or cannot be opened as a PDF.`, { cause: error });
  } finally {
    try {
      document?.cleanup?.();
    } finally {
      try {
        await document?.destroy?.();
      } finally {
        await loadingTask?.destroy?.();
      }
    }
  }
  return bytes;
}

export async function validateDocumentFile(file, existingBytes = null) {
  const format = getDocumentFormat(file);
  const bytes = existingBytes || await readDocumentBytes(file);
  if (format.key === "pdf") return validatePdfFile(file, bytes);
  if (!bytes.length) throw new Error(`${file.name || "This document"} is empty.`);
  return bytes;
}

export async function renameDuplicateResource(accountId, resource, newName) {
  const id = requireAccount(accountId);

  if (!resource || String(resource.accountId) !== id || !resource.id) {
    throw new Error("This document does not belong to the signed-in account.");
  }

  const cleanName = String(newName || "").trim();
  if (!cleanName) throw new Error("A valid document name is required.");

  // Preserve the existing blob, ID, course, progress, and timestamps.
  return saveResource({ ...resource, name: cleanName });
}

const COURSE_INFO_KEY = "resource-course-descriptions";

export function getCourseDescriptions(accountId) {
  const value = readAccountStorage(
    COURSE_INFO_KEY,
    {},
    requireAccount(accountId),
  );
  return value && typeof value === "object" ? value : {};
}

export function saveCourseDescription(accountId, courseId, description) {
  const id = requireAccount(accountId);
  if (!courseId) return false;

  const descriptions = getCourseDescriptions(id);
  const cleanDescription = String(description || "")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 160);

  if (cleanDescription) descriptions[courseId] = cleanDescription;
  else delete descriptions[courseId];

  return writeAccountStorage(COURSE_INFO_KEY, descriptions, id);
}

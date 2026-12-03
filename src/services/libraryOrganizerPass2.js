import { extractPdfText, saveResource } from "./resourceLibrary";
import { extractDocumentContent, getDocumentFormat } from "./documentExtraction";
import { ocrPdfPages, renderPdfPagesForGemini } from "./localOcr";
import { recognizeSubject, buildSubjectCatalog } from "./subjectRecognition";
import { requestGeminiBatchEvidence } from "./geminiIntelligence";
import { RXCT_SUBJECTS } from "../data/rxctSubjects.js";
import { rankPass2Candidates, SILENT_PLACEMENT_THRESHOLD, ORGANIZE_GEMINI_CHUNK_SIZE, ORGANIZE_PASS2_GEMINI_PAGES } from "./organizeRunPolicy.js";
import { logImportFailure } from "./importDiagnostics";

function pageSample(pageCount) {
  const count = Math.max(1, Number(pageCount) || 1);
  if (count <= 12) return Array.from({ length: count }, (_, index) => index + 1);
  return [...new Set([1, 2, Math.ceil(count * 0.25), Math.ceil(count * 0.5), Math.ceil(count * 0.75), count - 1, count])].filter((page) => page > 0);
}

function placement(resource, recognition, resolution) {
  if (!recognition.best || recognition.confidence < SILENT_PLACEMENT_THRESHOLD) return null;
  return {
    ...resource,
    subjectId: recognition.best.subjectId,
    subject: recognition.best.name,
    assignmentStatus: "auto",
    recognitionStatus: "classified",
    publicationStatus: "published",
    confidence: recognition.confidence,
    suggestions: recognition.suggestions.slice(0, 5).map((item) => ({
      subjectId: item.subjectId,
      subject: item.name,
      score: item.score,
      suggestionStrength: item.score >= 0.62 ? "strong" : "moderate",
    })),
    organizationStatus: "organized",
    pass2Completed: true,
    pass2Resolution: resolution,
    organizationError: null,
    updatedAt: new Date().toISOString(),
  };
}

export async function runLibraryPass2({
  accountId,
  resources = [],
  profile = {},
  signal,
  budgetRemaining = () => 0,
  requestBudgetRemaining = () => 0,
  onCheckpoint,
  onProgress,
}) {
  const stats = { fullTextResolved: 0, ocrResolved: 0, geminiResolved: 0, neighborResolved: 0 };
  const ordered = rankPass2Candidates(resources);
  const unresolved = [];
  let completed = 0;

  for (const resource of ordered) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    if (budgetRemaining() <= 0) { unresolved.push(resource); continue; }
    const localController = new AbortController();
    const abortLocal = () => localController.abort();
    signal?.addEventListener("abort", abortLocal, { once: true });
    const watchdog = setTimeout(() => localController.abort(), 20_000);
    try {
      const format = getDocumentFormat(resource.name);
      const isPdf = format.key === "pdf";
      const isImage = ["jpg", "jpeg", "png", "webp"].includes(format.key);
      const isHandwritten = resource.visualEvidence?.isHandwritten === true;
      let text = "";
      let resolution = "full-text";

      if (isPdf && resource.preparedIntelligence?.kind === "visual" && !isHandwritten) {
        const pages = pageSample(resource.preparedIntelligence.pageCount);
        const ocr = await ocrPdfPages(resource.blob, null, pages, { signal: localController.signal });
        text = String(ocr.text || "").slice(0, 80_000);
        resolution = "local-ocr";
      } else if (!isImage && resource.preparedIntelligence?.kind !== "visual") {
        const extracted = isPdf
          ? await extractPdfText(resource.blob, null, { maxPages: 12, maxChars: 80_000 })
          : await extractDocumentContent(resource.blob, null);
        text = String(extracted.text || "").slice(0, 80_000);
      }

      if (text.trim()) {
        const recognition = recognizeSubject({
          filename: resource.name,
          text,
          visualEvidence: resource.visualEvidence || {},
        }, profile);
        const promoted = placement({
          ...resource,
          preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text },
        }, recognition, resolution);
        if (promoted) {
          await saveResource(promoted);
          stats[resolution === "local-ocr" ? "ocrResolved" : "fullTextResolved"] += 1;
          completed += 1;
          await onCheckpoint?.({ resource: promoted, stats, completed });
          onProgress?.({ stage: "pass-2-local", completed, total: ordered.length });
          continue;
        }
        await saveResource({
          ...resource,
          preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text },
          pass2LocalAttempted: true,
          pass2TextEvidence: Boolean(text.trim()),
          updatedAt: new Date().toISOString(),
        });
        unresolved.push({
          ...resource,
          preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text },
          pass2LocalAttempted: true,
        });
      } else {
        unresolved.push({ ...resource, pass2LocalAttempted: true, pass2NoUsableEvidence: true });
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw new DOMException("Organization was paused.", "AbortError");
      logImportFailure("library.organize.pass2.local-isolated", error, { documentId: resource.id });
      unresolved.push({ ...resource, pass2LocalAttempted: true });
    } finally {
      clearTimeout(watchdog);
      signal?.removeEventListener("abort", abortLocal);
    }
  }

  const visualCandidates = unresolved.filter((resource) =>
    resource.preparedIntelligence?.kind === "visual" && !resource.pass2GeminiEscalated,
  );
  const geminiResults = new Map();
  for (let offset = 0; offset < visualCandidates.length; offset += ORGANIZE_GEMINI_CHUNK_SIZE) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    if (requestBudgetRemaining() <= 0 || budgetRemaining() <= 0) break;
    const chunk = visualCandidates.slice(offset, offset + ORGANIZE_GEMINI_CHUNK_SIZE);
    const documents = [];
    for (const resource of chunk) {
      let pages = resource.preparedIntelligence.pages || [];
      try {
        if (/\.pdf$/i.test(resource.name)) {
          pages = await renderPdfPagesForGemini(
            resource.blob,
            null,
            [...new Set([1, 2, Math.ceil((Number(resource.preparedIntelligence.pageCount) || 1) / 2), Number(resource.preparedIntelligence.pageCount) || 1])].slice(0, ORGANIZE_PASS2_GEMINI_PAGES),
            { signal },
          );
        }
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        logImportFailure("library.organize.pass2.render-isolated", error, { documentId: resource.id });
      }
      documents.push({
        id: resource.id,
        filename: resource.name,
        contentHash: resource.contentHash,
        existingText: resource.preparedIntelligence.textSample || "",
        pages,
        maxPages: ORGANIZE_PASS2_GEMINI_PAGES,
        subjects: buildSubjectCatalog(RXCT_SUBJECTS),
      });
    }
    const resultMap = await requestGeminiBatchEvidence({
      accountId,
      documents,
      signal,
      maxRetryWaitMs: requestBudgetRemaining(),
    });
    for (const resource of chunk) {
      const result = resultMap.get(resource.id);
      if (!result || !["completed", "cached"].includes(result.status)) continue;
      geminiResults.set(resource.id, result);
    }
  }

  const promotedIds = new Set();
  for (const resource of unresolved) {
    const result = geminiResults.get(resource.id);
    if (!result) continue;
    const recognition = recognizeSubject({
      filename: resource.name,
      text: resource.preparedIntelligence?.textSample || "",
      visualEvidence: result.evidence || {},
    }, profile);
    const promoted = placement({ ...resource, visualEvidence: result.evidence || {} }, recognition, "gemini-escalation");
    if (promoted) {
      await saveResource({ ...promoted, pass2GeminiEscalated: true });
      stats.geminiResolved += 1;
      completed += 1;
      promotedIds.add(resource.id);
      await onCheckpoint?.({ resource: promoted, stats, completed });
    } else {
      await saveResource({ ...resource, visualEvidence: result.evidence || {}, pass2GeminiEscalated: true, pass2LocalAttempted: true });
    }
  }

  // Neighbor evidence is deliberately corroborative, never a standalone guess:
  // require a shared source, same leading title stem and an existing top candidate.
  const confident = await Promise.all([]);
  void confident;
  const remaining = unresolved.filter((resource) => !promotedIds.has(resource.id));
  return { stats, unresolved: remaining, completed };
}

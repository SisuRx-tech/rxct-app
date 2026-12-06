import { saveResource, getResources } from "./resourceLibrary";
import { getDocumentFormat, extractDocumentContent } from "./documentExtraction";
import { ocrPdfPages, ocrImage, ocrEmbeddedImages, prepareImageForGemini, renderPdfPagesForGemini } from "./localOcr";
import { pickSamplePages } from "./organizeSample.js";
import { recognizeSubject, buildSubjectCatalog } from "./subjectRecognition";
import { requestGeminiBatchEvidence } from "./geminiIntelligence";
import { RXCT_SUBJECTS } from "../data/rxctSubjects.js";
import { rankPass2Candidates, SILENT_PLACEMENT_THRESHOLD, ORGANIZE_GEMINI_CHUNK_SIZE, ORGANIZE_PASS2_GEMINI_PAGES, ORGANIZATION_CLASSIFIER_VERSION } from "./organizeRunPolicy.js";
import { logImportFailure } from "./importDiagnostics";
import { detectDocumentType } from "./recognition/documentTypeDetection.js";
import { isConfirmedNonPharmaceutical } from "./documentDomainPolicy.js";

function pageSample(pageCount, visualPageNumbers = []) {
  const visualPages = [...new Set((visualPageNumbers || [])
    .map((page) => Math.floor(Number(page)))
    .filter((page) => page >= 1))];
  if (visualPages.length) {
    return [...new Set([visualPages[0], visualPages[Math.floor(visualPages.length / 2)]])];
  }
  const total = Math.max(1, Math.floor(Number(pageCount) || 1));
  return [...new Set([1, Math.ceil(total / 2)])];
}

function placement(resource, recognition, resolution) {
  if (resource.organizationStatus === "not-pharmaceutical" ||
      !recognition.best || !recognition.highConfidence || recognition.confidence < (recognition.placementThreshold ?? SILENT_PLACEMENT_THRESHOLD)) return null;
  return {
    ...resource,
    needsUserReview: false,
    organizationStatus: "organized",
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
      evidenceScore: item.evidenceScore ?? item.score,
      suggestionStrength: item.score >= 0.62 ? "strong" : "moderate",
    })),
    pass2Completed: true,
    organizationVersion: ORGANIZATION_CLASSIFIER_VERSION,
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
  allowGemini = true,
  requireGeminiConsent = false,
  onCheckpoint,
  onProgress,
}) {
  const stats = { fullTextResolved: 0, ocrResolved: 0, geminiResolved: 0, neighborResolved: 0 };
  const ordered = rankPass2Candidates(resources);
  const visualPagesByResource = new Map();
  const unresolved = [];
  const stageStartedAt = Date.now();
  let completed = 0;
  let processed = 0;

  for (const resource of ordered) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    if (budgetRemaining() <= 0) { unresolved.push(resource); continue; }
    const localController = new AbortController();
    const abortLocal = () => localController.abort();
    const isVisual = resource.preparedIntelligence?.kind
      ? resource.preparedIntelligence.kind === "visual"
      : resource.glimpse?.kind === "scanned";
    signal?.addEventListener("abort", abortLocal, { once: true });
    try {
      const { text, resolution, visualPages = [], visualOcrAttempted = false } = await (async () => {
        const format = getDocumentFormat(resource.name);
        const pdf = format.key === "pdf";
        const image = ["jpg", "jpeg", "png", "webp", "bmp", "gif", "tif", "tiff"].includes(format.key);
        let extractedText = String(resource.preparedIntelligence?.textSample || resource.glimpse?.text || "").slice(0, 64_000);
        let method = "native-text";
        let visualPages = [];
        let visualOcrAttempted = false;
        const reportOcrProgress = (progress) => onProgress?.({
          stage: "ocr",
          completed: processed + (progress.total ? Number(progress.completed || 0) / Number(progress.total) : 0),
          total: ordered.length,
          pageNumber: progress.pageNumber,
          pagesCompleted: progress.completed,
          pagesTotal: progress.total,
          stageElapsedMs: Date.now() - stageStartedAt,
        });

        if (pdf && isVisual && budgetRemaining() > 60_000) {
          const pages = pageSample(
            resource.preparedIntelligence?.pageCount || resource.glimpse?.pageCount,
            resource.preparedIntelligence?.visualPageNumbers,
          );
          const ocr = await ocrPdfPages(resource.blob, null, pages, {
            signal: localController.signal,
            includeImages: true,
            onProgress: reportOcrProgress,
            shouldStop: () => budgetRemaining() <= 15_000,
          });
          visualOcrAttempted = Boolean(ocr.text?.trim()) && ocr.complete === true;
          extractedText = [extractedText, ocr.text].filter(Boolean).join("\n\n").slice(0, 64_000);
          // OCR already selected the representative first and middle pages.
          // Keep those exact rendered pages for Gemini instead of re-filtering
          // them through a different page-selection scheme.
          visualPages = visualOcrAttempted
            ? ocr.pages.filter((page) => page.imageData)
              .map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData }))
            : [];
          method = "local-ocr";
        } else if (image && isVisual && budgetRemaining() > 60_000) {
          const ocr = await ocrImage(resource.blob, {
            signal: localController.signal,
            onProgress: reportOcrProgress,
            shouldStop: () => budgetRemaining() <= 15_000,
          });
          visualOcrAttempted = Boolean(ocr.text?.trim()) && ocr.complete === true;
          extractedText = [extractedText, ocr.text].filter(Boolean).join("\n\n").slice(0, 64_000);
          const selectedImages = new Set(pickSamplePages(ocr.pages.length, ORGANIZE_PASS2_GEMINI_PAGES, 2));
          visualPages = visualOcrAttempted
            ? ocr.pages.filter((page, index) => page.imageData && selectedImages.has(index + 1))
              .map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData }))
            : [];
          method = "local-ocr";
        } else if (["docx", "pptx", "xlsx", "odt", "odp", "ods", "rtf", "txt", "md"].includes(format.key)) {
          const officeFile = {
            name: resource.name,
            type: resource.mimeType || resource.blob?.type || "",
            size: resource.blob?.size || resource.size || 0,
            arrayBuffer: () => resource.blob.arrayBuffer(),
          };
          const content = await extractDocumentContent(officeFile);
          extractedText = String(content.text || extractedText).slice(0, 64_000);
          if (content.embeddedImages?.length) {
            let ocr = null;
            if (budgetRemaining() > 60_000) {
              try {
                ocr = await ocrEmbeddedImages(content.embeddedImages, {
                  signal: localController.signal,
                  onProgress: reportOcrProgress,
                  shouldStop: () => budgetRemaining() <= 15_000,
                });
              } catch (error) {
                logImportFailure("library.organize.pass2.embedded-ocr", error, { documentId: resource.id });
              }
            }
            if (ocr) {
              visualOcrAttempted = Boolean(ocr.text?.trim()) && ocr.complete === true;
              extractedText = [extractedText, ocr.text].filter(Boolean).join("\n\n").slice(0, 64_000);
              const selectedImages = new Set(pickSamplePages(ocr.pages.length, ORGANIZE_PASS2_GEMINI_PAGES, 2));
              visualPages = ocr.pages.filter((page, index) => page.imageData && selectedImages.has(index + 1))
                .map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData }));
              if (ocr.text) method = "local-ocr";
            }
            if (!visualOcrAttempted) {
              visualPages = await Promise.all(content.embeddedImages
                .slice(0, ORGANIZE_PASS2_GEMINI_PAGES)
                .map((image, index) => prepareImageForGemini({
                  data: image.data,
                  mimeType: image.mimeType,
                }, { pageNumber: index + 1 })));
            }
          }
        }
        return { isPdf: pdf, isImage: image, isVisual, text: extractedText, resolution: method, visualPages, visualOcrAttempted };
      })();

      if (visualPages.length) visualPagesByResource.set(resource.id, visualPages);
      if (isConfirmedNonPharmaceutical(resource.visualEvidence || {})) {
        const unrelated = {
          ...resource,
          subjectId: null,
          subject: null,
          documentType: "other",
          assignmentStatus: "skipped",
          recognitionStatus: "not-pharmaceutical",
          organizationStatus: "not-pharmaceutical",
          needsUserReview: false,
          nonPharmaceuticalReason: "Verified as unrelated to pharmaceutical study materials.",
          pass2Completed: true,
          organizationVersion: ORGANIZATION_CLASSIFIER_VERSION,
          updatedAt: new Date().toISOString(),
        };
        await saveResource(unrelated);
        completed += 1;
        await onCheckpoint?.({ resource: unrelated, stats, completed });
        continue;
      }

      if (text.trim()) {
        const recognition = recognizeSubject({
          filename: resource.name,
          text,
          visualEvidence: resource.visualEvidence || {},
        }, profile);
        const detectedType = detectDocumentType({ filename: resource.name, text });
        // Treat the current document evidence as authoritative. A previous
        // weak/incorrect Practice questions label must not survive re-audit.
        const documentType = resource.visualEvidence?.documentType === "past-question" ||
          resource.visualEvidence?.isQuestionHeavy === true ||
          detectedType?.type === "past-question"
          ? "past-question"
          : "lecture-material";
        const hasUsableEvidence = (recognition.suggestions || []).some((suggestion) =>
          Number(suggestion.evidenceScore ?? suggestion.score) >= 0.2,
        );
        const needsUserReview = !hasUsableEvidence;
        const promoted = placement({
          ...resource,
          documentType,
          ...(isVisual ? { preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text } } : {}),
          needsUserReview,
          organizationStatus: "unorganized",
          assignmentStatus: "unassigned",
          recognitionStatus: "unorganized",
        }, recognition, resolution);
        const needsGeminiVisualReview = isVisual && !resource.visualEvidence && !visualOcrAttempted;
        if (promoted && !needsGeminiVisualReview) {
          await saveResource(promoted);
          stats[resolution === "local-ocr" ? "ocrResolved" : "fullTextResolved"] += 1;
          completed += 1;
          await onCheckpoint?.({ resource: promoted, stats, completed });
          continue;
        }
        const unresolvedResource = {
          ...resource,
          documentType,
          ...(isVisual ? { preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text } } : {}),
          pass2LocalAttempted: true,
          pass2TextEvidence: Boolean(text.trim()),
          pass2Completed: false,
          needsUserReview,
          updatedAt: new Date().toISOString(),
        };
        await saveResource(unresolvedResource);
        unresolved.push(unresolvedResource);
        await onCheckpoint?.({ resource: unresolvedResource, stats, completed });
      } else {
        const unresolvedResource = { ...resource, pass2LocalAttempted: true, pass2NoUsableEvidence: true, pass2Completed: false, needsUserReview: true, organizationStatus: "unorganized", assignmentStatus: "unassigned", recognitionStatus: "unorganized" };
        await saveResource(unresolvedResource);
        unresolved.push(unresolvedResource);
        await onCheckpoint?.({ resource: unresolvedResource, stats, completed });
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw new DOMException("Organization was paused.", "AbortError");
      logImportFailure("library.organize.pass2.local-isolated", error, { documentId: resource.id });
      const unresolvedResource = { ...resource, pass2LocalAttempted: true, pass2Completed: false, needsUserReview: resource.needsUserReview === true, organizationStatus: "unorganized", assignmentStatus: "unassigned", recognitionStatus: "unorganized" };
      await saveResource(unresolvedResource).catch(() => {});
      unresolved.push(unresolvedResource);
      await onCheckpoint?.({ resource: unresolvedResource, stats, completed });
    } finally {
      signal?.removeEventListener("abort", abortLocal);
      processed += 1;
      onProgress?.({
        stage: "pass-2-local",
        completed: processed,
        total: ordered.length,
        stageElapsedMs: Date.now() - stageStartedAt,
      });
    }
  }

  const geminiCandidates = unresolved.filter((resource) => {
    if (resource.pass2GeminiEscalated) return false;
    const isVisual = resource.glimpse?.kind === "scanned" || resource.preparedIntelligence?.kind === "visual";
    const hasText = Boolean(String(
      resource.preparedIntelligence?.textSample || resource.glimpse?.text || ""
    ).trim());
    // Text-bearing documents can be classified without page images.
    // Image-only documents still require the existing visual-analysis route.
    return hasText || isVisual || visualPagesByResource.has(resource.id);
  });
  const geminiResults = new Map();
  const queuedIds = new Set();
  if (geminiCandidates.length && !allowGemini) {
    for (const resource of geminiCandidates) {
      const waiting = { ...resource, needsGeminiConsent: requireGeminiConsent, needsUserReview: !requireGeminiConsent };
      await saveResource(waiting);
      await onCheckpoint?.({ resource: waiting, stats, completed });
    }
    return {
      stats,
      unresolved,
      completed,
      queuedIds: [],
      consentRequired: requireGeminiConsent,
    };
  }
  for (let offset = 0; offset < geminiCandidates.length; offset += ORGANIZE_GEMINI_CHUNK_SIZE) {
    if (signal?.aborted) throw new DOMException("Organization was paused.", "AbortError");
    if (requestBudgetRemaining() <= 0 || budgetRemaining() <= 0) {
      geminiCandidates.slice(offset).forEach((item) => queuedIds.add(item.id));
      break;
    }
    const chunk = geminiCandidates.slice(offset, offset + ORGANIZE_GEMINI_CHUNK_SIZE);
    const documents = [];
    for (const resource of chunk) {
      let pages = (visualPagesByResource.get(resource.id) || []).slice(0, ORGANIZE_PASS2_GEMINI_PAGES);
      try {
        const format = getDocumentFormat(resource.name);
        const isVisual = resource.glimpse?.kind === "scanned" ||
          resource.preparedIntelligence?.kind === "visual";
        if (!pages.length && isVisual && format.key === "pdf") {
          const pageCount = Math.max(1, Number(resource.preparedIntelligence?.pageCount || resource.glimpse?.pageCount) || 1);
          const visualPageNumbers = Array.isArray(resource.preparedIntelligence?.visualPageNumbers)
            ? resource.preparedIntelligence.visualPageNumbers
            : [];
          const pageNumbers = visualPageNumbers.length
            ? pickSamplePages(visualPageNumbers.length, ORGANIZE_PASS2_GEMINI_PAGES, 2)
              .map((index) => visualPageNumbers[index - 1])
            : pickSamplePages(pageCount, ORGANIZE_PASS2_GEMINI_PAGES, 2);
          pages = await renderPdfPagesForGemini(resource.blob, null, pageNumbers, { signal });
        } else if (!pages.length && isVisual && ["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"].includes(format.key)) {
          pages = [await prepareImageForGemini(resource.blob, { pageNumber: 1 })];
        }
      } catch (error) {
        if (error?.name === "AbortError") throw error;
        logImportFailure("library.organize.pass2.render-isolated", error, { documentId: resource.id });
      }
      documents.push({
        id: resource.id,
        filename: resource.name,
        contentHash: resource.contentHash,
        passLevel: "pass2",
        existingText: resource.preparedIntelligence?.textSample || resource.glimpse?.text || "",
        pages,
        maxPages: ORGANIZE_PASS2_GEMINI_PAGES,
        subjects: buildSubjectCatalog(RXCT_SUBJECTS),
      });
    }
    try {
      const resultMap = await requestGeminiBatchEvidence({
        accountId,
        documents,
        signal,
        maxRetryWaitMs: requestBudgetRemaining(),
      });
      for (const resource of chunk) {
        const result = resultMap.get(resource.id);
        if (!result || !["completed", "cached"].includes(result.status)) {
          queuedIds.add(resource.id);
          const queuedResource = { ...resource, organizationStatus: "unorganized", assignmentStatus: "unassigned", pass2Completed: false, pass2GeminiEscalated: false };
          await saveResource(queuedResource);
          await onCheckpoint?.({ resource: queuedResource, stats, completed });
          continue;
        }
        geminiResults.set(resource.id, result);
        await onCheckpoint?.({ resource, stats, completed });
      }
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      logImportFailure("library.organize.pass2.gemini-queued", error, { documentCount: chunk.length });
      chunk.forEach((item) => queuedIds.add(item.id));
      break;
    }
  }

  const promotedIds = new Set();
  for (const resource of unresolved) {
    const result = geminiResults.get(resource.id);
    if (!result) continue;
    if (isConfirmedNonPharmaceutical(result.evidence || {})) {
      const unrelated = {
        ...resource,
        visualEvidence: result.evidence || {},
        subjectId: null,
        subject: null,
        documentType: "other",
        assignmentStatus: "skipped",
        recognitionStatus: "not-pharmaceutical",
        organizationStatus: "not-pharmaceutical",
        needsUserReview: false,
        nonPharmaceuticalReason: "Verified as unrelated to pharmaceutical study materials.",
        pass2Completed: true,
        pass2GeminiEscalated: true,
        organizationVersion: ORGANIZATION_CLASSIFIER_VERSION,
        updatedAt: new Date().toISOString(),
      };
      await saveResource(unrelated);
      completed += 1;
      promotedIds.add(resource.id);
      await onCheckpoint?.({ resource: unrelated, stats, completed });
      continue;
    }
    const recognition = recognizeSubject({
      filename: resource.name,
      text: resource.preparedIntelligence?.textSample || resource.glimpse?.text || "",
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
      const reviewedResource = { ...resource, visualEvidence: result.evidence || {}, pass2GeminiEscalated: true, pass2LocalAttempted: true, pass2Completed: true, organizationVersion: ORGANIZATION_CLASSIFIER_VERSION };
      await saveResource(reviewedResource);
      await onCheckpoint?.({ resource: reviewedResource, stats, completed });
    }
  }

  // Neighbor evidence is corroborative only: same source, same filename
  // stem, same existing top candidate, and a near-threshold score are required.
  const confident = (await getResources(accountId)).filter((item) =>
    item.organizationStatus === "organized" && item.subjectId && Number(item.confidence) >= SILENT_PLACEMENT_THRESHOLD,
  );
  for (const resource of unresolved) {
    if (signal?.aborted || budgetRemaining() <= 0 || promotedIds.has(resource.id)) continue;
    const stem = (name) => String(name || "")
      .replace(/\.[^.]+$/, "")
      .replace(/\b(?:part|vol|volume|week|lecture)?\s*\d+\b/gi, "")
      .replace(/[^a-z0-9]+/gi, " ").trim().toLowerCase();
    const sibling = confident.find((candidate) =>
      candidate.subjectId === resource.suggestions?.[0]?.subjectId &&
      candidate.source && candidate.source === resource.source &&
      stem(candidate.name) && stem(candidate.name) === stem(resource.name),
    );
    if (!sibling || Number(resource.confidence) < SILENT_PLACEMENT_THRESHOLD - 5) continue;
    const promoted = {
      ...resource,
      subjectId: sibling.subjectId,
      subject: sibling.subject,
      assignmentStatus: "auto",
      recognitionStatus: "classified",
      publicationStatus: "published",
      confidence: SILENT_PLACEMENT_THRESHOLD,
      organizationStatus: "organized",
      pass2Completed: true,
      pass2Resolution: "neighbor-corroboration",
      updatedAt: new Date().toISOString(),
    };
    await saveResource(promoted);
    stats.neighborResolved += 1;
    completed += 1;
    promotedIds.add(resource.id);
    await onCheckpoint?.({ resource: promoted, stats, completed });
  }
  const remaining = unresolved.filter((resource) => !promotedIds.has(resource.id));
  return { stats, unresolved: remaining, completed, queuedIds: [...queuedIds], consentRequired: false };
}

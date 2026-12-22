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
import { DOCUMENT_PIPELINE_STAGES } from "./documentPipeline.js";
import { ORGANIZE_SAMPLE_MAX_CHARS } from "./organizeSample.js";

function pageSample(pageCount) {
  return pickSamplePages(pageCount, 12, 3);
}

function getCachedOcrEvidence(resource) {
  const cache = resource.ocrEvidence;
  const sourceKey = resource.contentHash || resource.id;
  return cache && cache.sourceKey === sourceKey ? cache : null;
}

function placement(resource, recognition, resolution) {
  if (resource.organizationStatus === "not-pharmaceutical" ||
      !recognition.best || !recognition.highConfidence || recognition.confidence < SILENT_PLACEMENT_THRESHOLD) return null;
  const matchedCourse = recognition.bestCourse && Number(recognition.bestCourse.score) >= 0.2
    ? recognition.bestCourse
    : null;
  return {
    ...resource,
    needsUserReview: false,
    organizationStatus: "organized",
    subjectId: recognition.best.subjectId,
    subject: recognition.best.name,
    courseId: matchedCourse?.courseId || resource.courseId || null,
    courseCode: matchedCourse?.courseCode || resource.courseCode || null,
    courseTitle: matchedCourse?.courseTitle || resource.courseTitle || null,
    assignmentStatus: "auto",
    recognitionStatus: "classified",
    publicationStatus: "published",
    confidence: recognition.confidence,
    pipelineStage: DOCUMENT_PIPELINE_STAGES.ORGANIZED,
    suggestions: recognition.suggestions.slice(0, 5).map((item) => ({
      subjectId: item.subjectId,
      subject: item.name,
      score: item.score,
      evidenceScore: item.evidenceScore ?? item.score,
      suggestionStrength: item.score >= 0.62 ? "strong" : "moderate",
    })),
    courseSuggestions: (recognition.courseCandidates || []).slice(0, 5),
    organizationEvidence: {
      subject: recognition.best?.evidence || null,
      course: recognition.bestCourse?.evidence || null,
      confidence: recognition.confidence,
    },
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
  persistResource = saveResource,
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
        const { text, resolution, visualPages = [], ocrEvidence = null } = await (async () => {
          const format = getDocumentFormat(resource.name);
          const pdf = format.key === "pdf";
          const image = ["jpg", "jpeg", "png", "webp"].includes(format.key);
          let extractedText = String(resource.preparedIntelligence?.textSample || resource.glimpse?.text || "").slice(0, ORGANIZE_SAMPLE_MAX_CHARS);
          let method = "native-text";
          let visualPages = [];
          const cachedOcr = getCachedOcrEvidence(resource);
        const reportOcrProgress = (progress) => onProgress?.({
          stage: "ocr",
          completed: processed + (progress.total ? Number(progress.completed || 0) / Number(progress.total) : 0),
          total: ordered.length,
          pageNumber: progress.pageNumber,
          pagesCompleted: progress.completed,
          pagesTotal: progress.total,
          stageElapsedMs: Date.now() - stageStartedAt,
        });

        if (cachedOcr) {
          extractedText = [extractedText, cachedOcr.text].filter(Boolean).join("\n\n");
          visualPages = cachedOcr.visualPages || [];
          method = cachedOcr.resolution || "local-ocr-cache";
        } else if (pdf && isVisual) {
          const pages = pageSample(resource.glimpse?.pageCount || resource.preparedIntelligence?.pageCount);
          const ocr = await ocrPdfPages(resource.blob, null, pages, {
            signal: localController.signal,
            includeImages: true,
            onProgress: reportOcrProgress,
          });
          // OCR/visual evidence is intentionally not subject to the native
          // text-document cap; the visual pipeline may use all recovered text.
          extractedText = [extractedText, ocr.text].filter(Boolean).join("\n\n");
          const selectedPages = new Set(pickSamplePages(
            resource.glimpse?.pageCount || resource.preparedIntelligence?.pageCount,
            ORGANIZE_PASS2_GEMINI_PAGES,
            2,
          ));
          visualPages = ocr.pages.filter((page) => page.imageData && selectedPages.has(Number(page.pageNumber)))
            .map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData }));
          method = "local-ocr";
          return {
            isPdf: pdf,
            isImage: image,
            isVisual,
            text: extractedText,
            resolution: method,
            visualPages,
            ocrEvidence: {
              sourceKey: resource.contentHash || resource.id,
              text: ocr.text,
              status: ocr.status,
              resolution: method,
              pages: ocr.pages.map((page) => ({
                pageNumber: page.pageNumber,
                text: page.text,
                confidence: page.confidence,
              })),
              visualPages,
            },
          };
        } else if (image && isVisual) {
          const ocr = await ocrImage(resource.blob, { signal: localController.signal, onProgress: reportOcrProgress });
          extractedText = [extractedText, ocr.text].filter(Boolean).join("\n\n");
          const selectedImages = new Set(pickSamplePages(ocr.pages.length, ORGANIZE_PASS2_GEMINI_PAGES, 2));
          visualPages = ocr.pages.filter((page, index) => page.imageData && selectedImages.has(index + 1))
            .map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData }));
          method = "local-ocr";
          return {
            isPdf: pdf,
            isImage: image,
            isVisual,
            text: extractedText,
            resolution: method,
            visualPages,
            ocrEvidence: {
              sourceKey: resource.contentHash || resource.id,
              text: ocr.text,
              status: ocr.status,
              resolution: method,
              pages: ocr.pages.map((page) => ({
                pageNumber: page.pageNumber,
                text: page.text,
                confidence: page.confidence,
              })),
              visualPages,
            },
          };
        } else if (["docx", "pptx", "odt", "odp"].includes(format.key)) {
          // The organizer preparation worker already produced the bounded
          // native sample. Reusing it avoids reopening/decompressing Office
          // archives on every pass and on every resume. Embedded-image OCR is
          // reserved for Office files that do not have usable native text.
          if (isVisual || !extractedText.trim()) {
            const officeFile = {
              name: resource.name,
              type: resource.mimeType || resource.blob?.type || "",
              size: resource.blob?.size || resource.size || 0,
              arrayBuffer: () => resource.blob.arrayBuffer(),
            };
            const content = await extractDocumentContent(officeFile);
            extractedText = String(content.text || extractedText).slice(0, ORGANIZE_SAMPLE_MAX_CHARS);
            if (content.embeddedImages?.length) {
              const ocr = await ocrEmbeddedImages(content.embeddedImages, {
                signal: localController.signal,
                onProgress: reportOcrProgress,
              });
              extractedText = [extractedText, ocr.text].filter(Boolean).join("\n\n");
              const selectedImages = new Set(pickSamplePages(ocr.pages.length, ORGANIZE_PASS2_GEMINI_PAGES, 2));
              visualPages = ocr.pages.filter((page, index) => page.imageData && selectedImages.has(index + 1))
                .map((page) => ({ pageNumber: page.pageNumber, imageData: page.imageData }));
              if (ocr.text) method = "local-ocr";
              return {
                isPdf: pdf,
                isImage: image,
                isVisual,
                text: extractedText,
                resolution: method,
                visualPages,
                ocrEvidence: {
                  sourceKey: resource.contentHash || resource.id,
                  text: ocr.text,
                  status: ocr.status,
                  resolution: method,
                  pages: ocr.pages.map((page) => ({
                    pageNumber: page.pageNumber,
                    text: page.text,
                    confidence: page.confidence,
                  })),
                  visualPages,
                },
              };
            }
          }
        }
        return { isPdf: pdf, isImage: image, isVisual, text: extractedText, resolution: method, visualPages, ocrEvidence: null };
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
          pipelineStage: DOCUMENT_PIPELINE_STAGES.ORGANIZED,
          updatedAt: new Date().toISOString(),
        };
        await persistResource(unrelated);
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
          ...(ocrEvidence ? { ocrEvidence } : {}),
          ...(isVisual ? { preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text } } : {}),
          needsUserReview,
          pipelineStage: DOCUMENT_PIPELINE_STAGES.SCORED,
          organizationStatus: "unorganized",
          assignmentStatus: "unassigned",
          recognitionStatus: "unorganized",
        }, recognition, resolution);
        if (promoted) {
          await persistResource(promoted);
          stats[resolution === "local-ocr" ? "ocrResolved" : "fullTextResolved"] += 1;
          completed += 1;
          await onCheckpoint?.({ resource: promoted, stats, completed });
          continue;
        }
        const unresolvedResource = {
          ...resource,
          documentType,
          ...(ocrEvidence ? { ocrEvidence } : {}),
          ...(isVisual ? { preparedIntelligence: { ...(resource.preparedIntelligence || {}), textSample: text } } : {}),
          pass2LocalAttempted: true,
          pass2TextEvidence: Boolean(text.trim()),
          pass2Completed: false,
          needsUserReview,
          // Readable text has already had its local classifier pass. Keep it
          // available for manual review instead of turning every low-score
          // text document into a network job. Gemini is reserved for visual
          // or explicitly ambiguous evidence.
          needsGeminiReview: isVisual,
          updatedAt: new Date().toISOString(),
        };
        await persistResource(unresolvedResource);
        unresolved.push(unresolvedResource);
        await onCheckpoint?.({ resource: unresolvedResource, stats, completed });
      } else {
        const unresolvedResource = { ...resource, ...(ocrEvidence ? { ocrEvidence } : {}), pass2LocalAttempted: true, pass2NoUsableEvidence: true, pass2Completed: false, needsUserReview: true, needsGeminiReview: true, pipelineStage: DOCUMENT_PIPELINE_STAGES.ESCALATED, organizationStatus: "unorganized", assignmentStatus: "unassigned", recognitionStatus: "unorganized" };
        await persistResource(unresolvedResource);
        unresolved.push(unresolvedResource);
        await onCheckpoint?.({ resource: unresolvedResource, stats, completed });
      }
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError") throw new DOMException("Organization was paused.", "AbortError");
      logImportFailure("library.organize.pass2.local-isolated", error, { documentId: resource.id });
      const unresolvedResource = { ...resource, pass2LocalAttempted: true, pass2Completed: false, needsUserReview: resource.needsUserReview === true, needsGeminiReview: isVisual, pipelineStage: DOCUMENT_PIPELINE_STAGES.ESCALATED, organizationStatus: "unorganized", assignmentStatus: "unassigned", recognitionStatus: "unorganized" };
        await persistResource(unresolvedResource).catch(() => {});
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
    // Text-bearing documents have already had native extraction and local
    // subject recognition. Only visual or explicitly ambiguous evidence gets
    // escalated; otherwise it should reach the manual assignment UI now.
    return isVisual || resource.needsGeminiReview === true || visualPagesByResource.has(resource.id);
  });
  const geminiResults = new Map();
  const queuedIds = new Set();
  if (geminiCandidates.length && !allowGemini) {
    for (const resource of geminiCandidates) {
      const waiting = { ...resource, needsGeminiConsent: requireGeminiConsent, needsUserReview: !requireGeminiConsent };
      await persistResource(waiting);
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
          const pageCount = Math.max(1, Number(resource.glimpse?.pageCount || resource.preparedIntelligence?.pageCount) || 1);
          pages = await renderPdfPagesForGemini(
            resource.blob,
            null,
            [1, 2].filter((pageNumber) => pageNumber <= pageCount).slice(0, ORGANIZE_PASS2_GEMINI_PAGES),
            { signal },
          );
        } else if (!pages.length && isVisual && ["png", "jpg", "jpeg", "webp"].includes(format.key)) {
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
          const queuedResource = { ...resource, pipelineStage: DOCUMENT_PIPELINE_STAGES.ESCALATED, organizationStatus: "unorganized", assignmentStatus: "unassigned", pass2Completed: false, pass2GeminiEscalated: false };
          await persistResource(queuedResource);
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
        pipelineStage: DOCUMENT_PIPELINE_STAGES.ORGANIZED,
        updatedAt: new Date().toISOString(),
      };
      await persistResource(unrelated);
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
      await persistResource({ ...promoted, pass2GeminiEscalated: true });
      stats.geminiResolved += 1;
      completed += 1;
      promotedIds.add(resource.id);
      await onCheckpoint?.({ resource: promoted, stats, completed });
    } else {
      const reviewedResource = { ...resource, visualEvidence: result.evidence || {}, pipelineStage: DOCUMENT_PIPELINE_STAGES.ESCALATED, pass2GeminiEscalated: true, pass2LocalAttempted: true, pass2Completed: false, organizationVersion: ORGANIZATION_CLASSIFIER_VERSION };
      await persistResource(reviewedResource);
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
    await persistResource(promoted);
    stats.neighborResolved += 1;
    completed += 1;
    promotedIds.add(resource.id);
    await onCheckpoint?.({ resource: promoted, stats, completed });
  }
  const remaining = unresolved.filter((resource) => !promotedIds.has(resource.id));
  return { stats, unresolved: remaining, completed, queuedIds: [...queuedIds], consentRequired: false };
}

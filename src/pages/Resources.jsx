import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getSelectedCourses } from "../services/courseSelection";
import { readAccountStorage, writeAccountStorage } from "../services/accountStorage";
import { getCoursesForProfile, OAU_PHARMD_COURSES } from "../data/oauPharmdCourses";
import {
  extractPdfText,
  fingerprint,
  hashNormalizedContent,
  buildContentSignature,
  hashPdfContent,
  renameDuplicateResource,
  getRememberedCorrection,
  getAdaptivePatterns,
  recordRecognitionObservation,
  getResources,
  recoverProcessingResources,
  getCourseDescriptions,
  saveCourseDescription,
  rememberCorrection,
  removeResource,
  saveResource,
} from "../services/resourceLibrary";
import { hasMeaningfulDocumentText } from "../services/documentIdentity";
import { importDocuments } from "../services/documentImport";
import { prepareLibraryDocuments } from "../services/libraryPreparation";
import { organizeLibrary } from "../services/libraryOrganizer";
import { startImportTrace, logImportEvent, logImportFailure, endImportTrace } from "../services/importDiagnostics";
import { MAX_IMPORT_FILES } from "../services/importLimits";
import {
  extractDocumentContent,
  getDocumentFormat,
  getDocumentMimeType,
  isSupportedDocumentFile,
} from "../services/documentExtraction";
import {
  HANDWRITING_SUPPORT,
  getOcrEvidencePolicy,
  mergeReliableOcrText,
  selectOcrPages,
  prepareImageForGemini,
  renderPdfPagesForGemini,
} from "../services/localOcr";
import {
  completeBackgroundJob,
  createBackgroundJob,
  failBackgroundJob,
  getBackgroundJobs,
  updateBackgroundJob,
} from "../services/backgroundJobs";
import {
  formatConfidence,
  getRecognitionFailureSignals,
  recognizeCourse,
} from "../services/courseRecognition";
import { getAllNotes } from "../services/notes";
import { normalizeUserProfile } from "../services/userProfile";
import { getAcademicContext } from "../services/academicContext";
import { detectDocumentType } from "../services/recognition/documentTypeDetection";
import { hasReliableVisualEvidence } from "../services/recognition/visualEvidence";
import { getStudyTasks, interpretStudyIntent, saveStudyTask, completeStudyTask, deleteStudyTask } from "../services/studyBrain";
import {
  deleteCloudResource,
  importCloudShare,
  listCloudResources,
  openCloudResource,
  updateCloudResource,
  uploadCloudPdf,
} from "../services/cloudResources";
import {
  createLibraryShare,
  getShareToken,
  resolveLibraryShare,
} from "../services/librarySharing";
import {
  preloadDriveAuthorization,
  requestDriveAccess,
  listDrivePdfs,
  downloadDrivePdf,
} from "../services/googleDriveImport";
import {
  createPortableExport,
  downloadPortableDocument,
  resolvePortableExport,
} from "../services/portableLibrary";
import { hasGeminiConsent, setGeminiConsent, readGeminiCache, requestGeminiEvidence, requestGeminiBatchEvidence } from "../services/geminiIntelligence";
import styles from "./Resources.module.css";
import "./ResourcesOverrides.css";

const noteCount = (notes) => Object.values(notes || {}).reduce(
  (total, group) => total + (group.entries?.length || 0),
  0,
);

function progressLabel(progress, mode = "import") {
  if (!progress) return "";
  const { stage, completed = 0, total = 0, name } = progress;
  const count = total ? `${completed} of ${total}` : "";

  if (stage === "cancel-requested") return progress.message || "Cancellation requested…";
  if (stage === "uploading") return `Uploading documents · ${count} complete`;
  if (stage === "downloading") return `Downloading documents · ${count} complete`;
  if (stage === "saving") return mode === "export"
    ? "Saving the share manifest…"
    : `Saving documents · ${count} complete`;
  if (stage === "scanning") return progress.message || "Scanning Drive folder…";
  if (stage === "connecting") return "Connecting to Google Drive…";
  if (stage === "visual-preparing") return `Preparing visual pages · ${count}`;
  if (stage === "visual-analysis") return `Reading document pages · ${count}`;
  if (stage === "ocr" || stage === "ocr-loading") return "Preparing document…";
  if (stage === "resolving") return "Checking the shared library link…";
  if (stage === "manifest") return "Reading the shared library list…";
  if (stage === "complete") return "Transfer complete.";
  if (stage === "file") return name ? `Processing: ${name}` : progress.message || "Processing document…";
  return progress.message || (mode === "export" ? "Preparing export…" : "Preparing import…");
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

function cloudItemToResource(item, accountId, local = null) {
  const document = item.document || {};
  return {
    ...local,
    id: local?.id || `${accountId}-cloud-${item.id}`,
    accountId,
    cloudItemId: item.id,
    contentHash: document.content_hash || local?.contentHash || "",
    name: item.display_name || local?.name || "document.pdf",
    mimeType: document.mime_type || local?.mimeType || "application/pdf",
    size: Number(document.file_size || local?.size || 0),
    // Local IndexedDB is authoritative for offline organization. A stale
    // cloud row with a null course must not erase a newer local assignment.
    courseId: item.course_id || local?.courseId || null,
    course: item.course || local?.course || OAU_PHARMD_COURSES.find((course) => course.id === item.course_id) || null,
    assignmentStatus: item.assignment_status && item.assignment_status !== "unassigned"
      ? item.assignment_status
      : local?.assignmentStatus || (item.course_id ? "assigned" : "unassigned"),
    lastOpenedAt: item.last_opened_at || local?.lastOpenedAt || null,
    lastOpenedSection: item.last_opened_section || local?.lastOpenedSection || "Document",
    progress: item.progress || local?.progress || {},
    createdAt: item.created_at || local?.createdAt || new Date().toISOString(),
    updatedAt: item.updated_at || local?.updatedAt || new Date().toISOString(),
  };
}

const SUBJECT_PREFIX_LABELS = Object.freeze({
  GST: "General Studies",
  ENT: "Entrepreneurship",
  ANA: "Anatomy",
  BCH: "Biochemistry",
  PIO: "Physiology",
  PCG: "Pharmacognosy",
  PCH: "Pharmaceutical Chemistry",
  PCT: "Pharmaceutics",
  PHM: "Pharmaceutical Microbiology",
  PAA: "Pharmacy Practice",
  CLI: "Clinical Pharmacy",
  PHA: "Pharmacology",
  SAP: "Social and Administrative Pharmacy",
  BTG: "Pharmaceutical Biotechnology",
  PAT: "Pathology",
  PSM: "Pharmaceutical Research Methods",
});

function getSubjectForCourse(course) {
  if (!course) return null;
  const title = String(course.title || "").toLowerCase();
  if (/biopharmaceutics|pharmacokinetic/.test(title)) return { id: "biopharmaceutics-pharmacokinetics", name: "Biopharmaceutics & Pharmacokinetics" };
  if (/histolog|neuroanatomy|anatomy/.test(title)) return { id: "anatomy", name: "Anatomy" };
  if (/molecular biology/.test(title)) return { id: "molecular-biology", name: "Molecular Biology" };
  if (/medicinal chemistry|drug design|radiopharmaceutical|pharmaceutical analysis|physical pharmaceutical chemistry|inorganic pharmaceutical chemistry|organic pharmaceutical chemistry/.test(title)) return { id: "pharmaceutical-chemistry", name: "Pharmaceutical Chemistry" };
  if (/clinical pharmacy|pharmacotherapeutics|pharmaceutical care|clinical pharmacokinetic/.test(title)) return { id: "clinical-pharmacy", name: "Clinical Pharmacy" };
  const prefix = String(course.code || "").trim().split(/\s+/)[0].toUpperCase();
  const name = SUBJECT_PREFIX_LABELS[prefix];
  return name ? { id: name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), name } : null;
}

const LIBRARY_SUBJECTS = [...new Map(
  OAU_PHARMD_COURSES.map((course) => getSubjectForCourse(course)).filter(Boolean).map((subject) => [subject.id, subject]),
).values()].sort((a, b) => a.name.localeCompare(b.name));

function getSubjectRecognition(recognition) {
  const ranked = new Map();
  for (const candidate of recognition?.suggestions || []) {
    // recognizeCourse suggestions contain a full course object; older records may only have courseId.
    const course = candidate.course || OAU_PHARMD_COURSES.find((item) => item.id === candidate.courseId);
    const subject = getSubjectForCourse(course);
    if (!subject) continue;
    const current = ranked.get(subject.id) || { ...subject, score: 0, evidenceCount: 0 };
    current.score = Math.max(current.score, Number(candidate.score) || 0);
    current.evidenceCount += 1;
    ranked.set(subject.id, current);
  }
  return [...ranked.values()].sort((a, b) => b.score - a.score);
}

function getResourceSubject(resource) {
  if (resource?.subjectId && resource?.subject) return { id: resource.subjectId, name: resource.subject };
  const legacyCourse = resource?.course || OAU_PHARMD_COURSES.find((course) => course.id === resource?.courseId);
  return getSubjectForCourse(legacyCourse);
}

function getCurriculumPlacement(resource, currentCourseIds) {
  if (resource.curriculumOverride === "include") return "explicitly-included";
  if (!resource.courseId) return "curriculum-mapping-unavailable";
  return currentCourseIds.has(resource.courseId)
    ? "eligible"
    : "outside-current-curriculum";
}

function isLibraryVisibleResource(resource) {
  if (resource.publicationStatus === "published" || resource.recognitionStatus === "unresolved-skipped") return true;
  if (resource.publicationStatus === "staged") return false;
  return !["processing", "staged", "analysing", "awaiting-classification", "recognition-uncertain", "recognition-failed"]
    .includes(resource.recognitionStatus);
}

function getDocumentUnderstandingStatus(recognition, assignedCourse) {
  if (assignedCourse) return "classified";
  if (!recognition || recognition.noMatch || recognition.ambiguous) return "recognition-uncertain";
  return "recognized";
}

function buildImportedResource(item, contentHash, accountId, status = "processing", source = "local") {
  const now = new Date().toISOString();
  return {
    id: `${accountId}-${contentHash}`,
    accountId,
    fingerprint: `${accountId}-${contentHash}`,
    contentHash,
    name: item.name,
    mimeType: getDocumentMimeType(item.file),
    size: item.file.size,
    lastModified: item.file.lastModified,
    blob: item.file,
    text: "",
    pageCount: 0,
    courseId: null,
    course: null,
    source,
    sourceImportedAt: now,
    assignmentStatus: status,
    recognitionStatus: status,
    confidence: 0,
    suggestions: [],
    lastOpenedAt: null,
    lastOpenedSection: "Document",
    progress: {},
    createdAt: now,
    updatedAt: now,
  };
}

async function understandImportedResource(resource, fileBytes, accountId, user = null, onProgress = null, signal = null, batchGeminiResult = null) {
  if (resource.portableIntelligence?.text && resource.portableIntelligence.pageCount) {
    const intelligence = resource.portableIntelligence;
    const normalizedContentHash = await hashNormalizedContent(intelligence.text);
    return {
      ...resource,
      ...intelligence,
      id: resource.id,
      accountId: resource.accountId,
      blob: resource.blob,
      contentHash: resource.contentHash,
      source: resource.source,
      portableIntelligence: null,
      normalizedContentHash,
      contentSignature: buildContentSignature(intelligence.text),
      recognitionStatus: intelligence.recognitionStatus || "restored",
      assignmentStatus: intelligence.assignmentStatus || "unassigned",
      updatedAt: new Date().toISOString(),
    };
  }
  let documentFingerprint = resource.fingerprint;
  try {
    const format = getDocumentFormat(resource.name);
    const earlyMime = String(resource.mimeType || format.mimeType || "").toLowerCase();
    const isRasterImage = ["png", "jpg", "jpeg", "webp"].includes(format.key) || earlyMime.startsWith("image/");
    // A cached visual classification means raster files need no second read
    // or ZIP/PDF parsing pass during per-document finalization.
    const cachedVisual = batchGeminiResult?.visualResult && isRasterImage;
    let extracted = batchGeminiResult?.localExtracted || (cachedVisual
      ? { text: "", pageCount: 1, sampledPages: [], pageTextLengths: {}, truncated: false, extractionStatus: "visual-cache", embeddedImages: [] }
      : format.key === "pdf"
        ? await extractPdfText(resource.blob, fileBytes, { maxPages: 3, maxChars: 12_000 })
        : await extractDocumentContent(resource.blob, fileBytes));
    let {
      text, pageCount, sampledPages, pageTextLengths, truncated, extractionStatus, embeddedImages,
    } = extracted;
    let documentType = null;
    const academic = getAcademicContext(user);
    const profileLevel = Number(String(academic.level || academic.part || "").match(/\d+/)?.[0]) || null;
    const profileSemester = /first|harmattan/i.test(academic.semester || "")
      ? "harmattan"
      : /second|rain/i.test(academic.semester || "") ? "rain" : "";
    const recognitionOptions = {
      accountId,
      filename: resource.name,
      profileLevel,
      profileSemester,
    };
    let recognition = recognizeCourse(text, OAU_PHARMD_COURSES, getAdaptivePatterns(accountId), recognitionOptions);
    // Text-based PDFs use the bounded local text pass only. Visual analysis
    // is reserved for pages that the text-density check identifies as scans.
    const extractedTextBeforeOcr = text;
    let ocrResult = {
      status: "not-needed",
      confidence: 0,
      pages: [],
      text: "",
      uncertainText: "",
      handwriting: HANDWRITING_SUPPORT,
    };
    let geminiResult = { status: "not-needed", text: "", pages: [], confidence: 0, evidence: {} };
    const mimeType = String(resource.mimeType || format.mimeType || "").toLowerCase();
    const imageFormat = ["png", "jpg", "jpeg", "webp"].includes(format.key)
      || mimeType.startsWith("image/");
    const officeVisualFallback = Boolean(
      embeddedImages?.length && String(text || "").trim().length < 180
    );
    const ocrSelection = format.key === "pdf"
      ? selectOcrPages({ text, sampledPages, pageTextLengths, pageCount })
      : { needsFallback: imageFormat || officeVisualFallback, pages: [] };
    const requiresVisualReading = imageFormat || officeVisualFallback
      || (format.key === "pdf" && ocrSelection.needsFallback);

    // No local OCR pass for scans, photos, screenshots, JPEGs or embedded
    // images. Prepare visual pages for the external analysis service instead.
    let hasStructuredVisualEvidence = false;
    if (requiresVisualReading && batchGeminiResult?.batchError) {
      throw new Error("Visual analysis is temporarily unavailable. Your original is saved locally; retry later. " + batchGeminiResult.batchError);
    }
    if (requiresVisualReading) {
      if (!hasGeminiConsent(accountId)) {
        throw new Error("Visual document analysis is required for scanned documents. Enable “Allow visual document analysis” in Settings, then retry this document.");
      } else {
        try {
          let visualPages = [];
          if (batchGeminiResult?.visualResult) {
            geminiResult = { ...batchGeminiResult.visualResult };
            // Some useful classifier responses contain structured evidence but
            // no verbatim transcript. Turn only the returned evidence into a
            // compact recognition hint; do not discard the classification.
            const evidence = geminiResult.evidence || {};
            const priorTranscript = String(geminiResult.text || "").trim();
            const hints = [
              ...(evidence.courseCodes || []),
              ...(evidence.titles || []),
              ...(evidence.topics || []),
              evidence.documentType && evidence.documentType !== "uncertain" ? evidence.documentType : "",
              evidence.isQuestionHeavy === true ? "question-heavy past-question material" : "",
            ].filter(Boolean);
            // Always feed structured model evidence into the same recognizer,
            // even when Gemini also returned a partial transcript.
            if (hints.length) {
              geminiResult.text = [priorTranscript, ...hints].filter(Boolean).join("\n");
              geminiResult.evidenceOnly = !priorTranscript;
            }
            visualPages = (batchGeminiResult.visualResult.pages || [{ pageNumber: 1 }]).map(({ pageNumber }) => ({ pageNumber }));
          } else if (format.key === "pdf") {
            // Retry path uses only the first and middle page, matching
            // the normal batch path. Never render the entire PDF for classification.
            const pageNumbers = [...new Set([
              1,
              Math.max(1, Math.ceil(Math.max(1, pageCount) / 2)),
            ])];
            const batchPages = await renderPdfPagesForGemini(
              resource.blob,
              fileBytes,
              pageNumbers.slice(0, 2),
              { signal, onProgress },
            );
            if (!batchPages.length) throw new Error("RxCT could not render representative PDF pages for visual analysis.");
            geminiResult = await requestGeminiEvidence({
              accountId,
              contentHash: `${resource.contentHash}:visual-pages:${pageNumbers.join("-")}`,
              filename: resource.name,
              pages: batchPages.slice(0, 2),
              existingText: text,
              profile: { level: profileLevel, semester: profileSemester },
              signal,
              onProgress,
            });
            visualPages.push(...batchPages.map(({ pageNumber }) => ({ pageNumber })));
          } else {
            if (imageFormat) {
              visualPages = [await prepareImageForGemini(resource.blob, { pageNumber: 1 })];
            } else {
              const candidates = (embeddedImages || []).slice(0, 3);
              for (let index = 0; index < candidates.length; index += 1) {
                const image = candidates[index];
                visualPages.push(await prepareImageForGemini(
                  new Blob([image.data], { type: image.mimeType || "image/png" }),
                  { pageNumber: image.name || index + 1 },
                ));
              }
            }
            if (visualPages.length) {
              onProgress?.({ stage: "visual-analysis", completed: 0, total: visualPages.length });
              geminiResult = await requestGeminiEvidence({
                accountId,
                contentHash: resource.contentHash,
                filename: resource.name,
                pages: visualPages,
                existingText: text,
                profile: { level: profileLevel, semester: profileSemester },
                signal,
                onProgress,
              });
            }
          }
          const visualEvidence = geminiResult.evidence || {};
          hasStructuredVisualEvidence = Boolean(
            (visualEvidence.courseCodes || []).length
            || (visualEvidence.titles || []).length
            || (visualEvidence.topics || []).length
            || (visualEvidence.documentType && visualEvidence.documentType !== "uncertain")
            || visualEvidence.isQuestionHeavy === true
          );
          if (visualPages.length) {
            if (geminiResult.text) {
              text = mergeReliableOcrText(text, geminiResult.text);
              extractionStatus = `${extractionStatus}+visual-analysis`;
              recognition = recognizeCourse(text, OAU_PHARMD_COURSES, getAdaptivePatterns(accountId), recognitionOptions);
            }
            ocrResult = {
              ...ocrResult,
              status: geminiResult.status === "completed" || geminiResult.status === "cached"
                ? "delegated-to-visual-analysis"
                : geminiResult.status,
              pages: visualPages.map(({ pageNumber }) => ({ pageNumber })),
            };
          } else {
            throw new Error("RxCT could not render any pages from this scanned document for visual analysis. The original file is saved; retry after updating the app.");
          }
          if (!String(geminiResult.text || "").trim() && !hasStructuredVisualEvidence) {
            throw new Error("Visual analysis returned neither readable text nor usable classification evidence. The original file is saved; retry the analysis.");
          }
        } catch (visualError) {
          if (visualError?.name === "AbortError") throw visualError;
          geminiResult = {
            ...geminiResult,
            status: "failed",
            error: visualError.message || "Visual analysis could not process these pages.",
          };
          ocrResult.status = "gemini-failed";
          ocrResult.error = geminiResult.error;
          // Preserve the failure instead of silently treating a failed scan as analysed.
          throw visualError;
        }
      }
    }
    const ocrEvidence = getOcrEvidencePolicy({
      existingText: extractedTextBeforeOcr,
      ocrPages: ocrResult.pages,
      ocrText: ocrResult.text,
    });
    const geminiQuestionSignal = geminiResult.evidence?.documentType === "past-question"
      || geminiResult.evidence?.isQuestionHeavy === true;
    // A structured PQ signal is itself useful classification evidence; do not
    // discard it just because the model's general confidence score is modest.
    const visualEvidenceReliable = hasReliableVisualEvidence(geminiResult);
    documentFingerprint = await fingerprint(resource.blob, text);
    // Structural page markers are useful to recognition, but are not content
    // identity. Do not call sparse/image-only scans duplicates just because
    // they have the same number of empty PDF page slots.
    const normalizedContentHash = hasMeaningfulDocumentText(text)
      ? await hashNormalizedContent(text)
      : "";
    if (!recognition.highConfidence) {
      recordRecognitionObservation(accountId, {
        fingerprint: documentFingerprint,
        failureSignals: getRecognitionFailureSignals(text, recognition),
        confidence: recognition.confidence,
        candidateCourseId: recognition.best?.course?.id || null,
      });
    }
    const learned = getRememberedCorrection(accountId, documentFingerprint, text);
    // Native text formats do not need OCR confidence. Their extracted text
    // (plus filename/profile evidence) is the classification source. Keep the
    // OCR gate only for sparse PDF scans and other OCR-derived evidence.
    const isNativeTextDocument = !imageFormat && (
      format.key !== "pdf"
      || (extractionStatus === "text" && String(text || "").trim().length >= 120)
    );
    const canClassify = isNativeTextDocument || ocrEvidence.canAutoClassify || visualEvidenceReliable;
    const learnedCourse = learned ? OAU_PHARMD_COURSES.find((course) => course.id === learned.courseId) : null;
    // Keep one calibrated decision authority. Subject assignment follows a
    // course identity only when the recognizer has corroborated it; never
    // bypass its ambiguity/conflict checks with a second, lower threshold.
    const locallyVerifiedSubject = canClassify && recognition.highConfidence
      ? getSubjectForCourse(recognition.best?.course)
      : null;
    const assignedSubject = getSubjectForCourse(learnedCourse) || locallyVerifiedSubject;
    // Course and document type are separate dimensions: a past question can
    // belong to a known course. A strong visual PQ signal must not be hidden
    // merely because course recognition also succeeded.
    const detectedDocumentType = canClassify
      ? detectDocumentType({ text, filename: resource.name })
      : { type: "uncertain", confidence: ocrEvidence.confidence, evidence: { reason: "low-confidence-ocr" } };
    // Subject and document type are independent: preserve past-question
    // classification even when the subject was confidently recognized.
    documentType = geminiQuestionSignal || detectedDocumentType.type === "past-question"
      ? {
        type: "past-question",
        confidence: geminiQuestionSignal ? geminiResult.confidence : detectedDocumentType.confidence,
        evidence: geminiQuestionSignal
          ? { reason: "visual-question-signal" }
          : detectedDocumentType.evidence,
      }
      : assignedSubject
        ? { type: "course", confidence: recognition.confidence, evidence: { reason: "confident-subject-recognition" } }
        : detectedDocumentType;
    return {
      ...resource,
      fingerprint: documentFingerprint,
      normalizedContentHash,
      contentSignature: buildContentSignature(text),
      text,
      pageCount,
      courseId: null,
      course: null,
      subjectId: assignedSubject?.id || null,
      subject: assignedSubject?.name || null,
      assignmentStatus: assignedSubject ? "auto" : "unassigned",
      recognitionStatus: getDocumentUnderstandingStatus(recognition, assignedSubject),
      documentType: documentType.type === "unsupported" ? null : documentType.type,
      documentTypeVersion: documentType.type === "unsupported" ? null : 3,
      documentTypeConfidence: documentType.confidence,
      documentTypeEvidence: documentType.evidence,
      publicationStatus: assignedSubject ? "published" : "staged",
      confidence: learned ? Math.round(learned.confidence * 100) : recognition.confidence,
      extraction: {
        sampledPages,
        pageTextLengths,
        truncated,
        status: extractionStatus,
        textLength: text.length,
        ocr: ocrResult,
        ocrEvidence,
        gemini: geminiResult,
      },
      suggestions: rankedSubjects.map((subject) => ({
        subjectId: subject.id,
        subject: subject.name,
        score: subject.score,
        suggestionStrength: subject.score >= 0.62 ? "strong" : "moderate",
      })),
      updatedAt: new Date().toISOString(),
    };
  } catch (error) {
    recordRecognitionObservation(accountId, {
      fingerprint: documentFingerprint,
      failureSignals: ["document-text-extraction-failed", "scanned-or-unreadable-document"],
    });
    throw error;
  }
}

function Resources() {
  const { user } = useAuth();
  const { setUploadStatus } = useOutletContext();
  const fileInput = useRef(null);
  const [resources, setResources] = useState([]);
  const [activeTab, setActiveTab] = useState("Organized");
  const tabsRef = useRef(null);
  const [activeCourseId, setActiveCourseId] = useState(null);
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState(null);
  const [toastClosing, setToastClosing] = useState(false);
  const [toastPosition, setToastPosition] = useState(null);
  const toastTouchStart = useRef(null);
  const [uploading, setUploading] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [organizeProgress, setOrganizeProgress] = useState(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [preparationWaiting, setPreparationWaiting] = useState(0);
  const [reanalyzingIds, setReanalyzingIds] = useState([]);
  const [pendingResources, setPendingResources] = useState([]);
  const [pendingCourseId, setPendingCourseId] = useState("");
  const [assigningCourse, setAssigningCourse] = useState(false);
  const [removeTarget, setRemoveTarget] = useState(null);
  const [clearAllOpen, setClearAllOpen] = useState(false);
  const [clearCountdown, setClearCountdown] = useState(3);
  const [clearingAll, setClearingAll] = useState(false);
  const pendingResource = pendingResources[0]?.resource || null;
  const [notes] = useState(getAllNotes);
  const [courseDescriptions, setCourseDescriptions] = useState({});
  const [shareOpen, setShareOpen] = useState(false);
  const [shareSelection, setShareSelection] = useState([]);
  const [shareLink, setShareLink] = useState("");
  const [shareError, setShareError] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [importUrl, setImportUrl] = useState("");
  const [importPayload, setImportPayload] = useState(null);
  const [importSelection, setImportSelection] = useState([]);
  const [busyExport, setBusyExport] = useState(false);
  const [busyImport, setBusyImport] = useState(false);
  const [busyImportLoad, setBusyImportLoad] = useState(false);
  const [importFeedback, setImportFeedback] = useState(null);
  const [importSource, setImportSource] = useState("rxct");
  const [driveToken, setDriveToken] = useState("");
  const [shareProgress, setShareProgress] = useState("");
  const [portableOpen, setPortableOpen] = useState(false);
  const [portableSelection, setPortableSelection] = useState([]);
  const [portableLink, setPortableLink] = useState("");
  const [portableProgress, setPortableProgress] = useState(null);
  const [portableError, setPortableError] = useState("");
  const [portableBusy, setPortableBusy] = useState(false);
  const portableController = useRef(null);
  const exportController = useRef(null);
  const importController = useRef(null);
  const localImportController = useRef(null);
  const loadController = useRef(null);

  const profile = normalizeUserProfile(user);
  const accountId = user?.id;
  const profileLevel = Number(
    String(profile.part || profile.level || "").match(/\d+/)?.[0],
  ) || null;
  const profileSemester = /first|harmattan/i.test(profile.semester || "")
    ? "harmattan"
    : /second|rain/i.test(profile.semester || "")
      ? "rain"
      : "";

  const profileCourses = useMemo(() => getCoursesForProfile({
    level: profileLevel,
    semester: profileSemester,
  }), [profileLevel, profileSemester]);

  const selectedCourses = useMemo(
    () => accountId ? getSelectedCourses(OAU_PHARMD_COURSES, accountId) : [],
    [accountId],
  );

  const offeredCourses = useMemo(
    () => selectedCourses.length ? selectedCourses : profileCourses,
    [profileCourses, selectedCourses],
  );
  const currentCurriculumIds = useMemo(
    () => new Set(offeredCourses.map((course) => course.id)),
    [offeredCourses],
  );

  const suggestedCourses = offeredCourses.slice(0, 2);

  const notify = useCallback((type, message) => {
    const bell = document.querySelector('button[aria-label="Notifications"]');
    const rect = bell?.getBoundingClientRect();
    const toastWidth = Math.min(360, window.innerWidth - 32);

    setToastPosition(
      rect
        ? {
            top: rect.bottom + 12,
            originX: rect.left + rect.width / 2 - (window.innerWidth - toastWidth) / 2,
            originY: -(rect.height / 2 + 12),
          }
        : { top: 62, originX: 0, originY: 0 }
    );

    setToastClosing(false);
    setToast({ type, message, id: Date.now() });
  }, []);

  const runOrganization = useCallback(async ({ resumeJobId = null, skipVisual = false } = {}) => {
    if (!accountId || organizing) return;
    setOrganizing(true);
    setOrganizeProgress({ stage: "starting", completed: 0, total: 0, waiting: 0 });
    try {
      const consentAlreadyPrompted = readAccountStorage("rxct-visual-consent-prompted-v1", false, accountId) === true;
      const result = await organizeLibrary({
        accountId,
        profile: { level: profileLevel, semester: profileSemester },
        resumeJobId,
        skipVisual: skipVisual || consentAlreadyPrompted,
        onProgress: setOrganizeProgress,
      });
      if (result.consentRequired) {
        setConsentOpen(true);
        return;
      }
      const updated = await getResources(accountId);
      setResources(updated.filter(isLibraryVisibleResource));
      const unresolved = (result.uncertain || []).map((resource) => ({
        resource,
        suggestedCourseId: resource.suggestions?.[0]?.subjectId || "",
      }));
      setPendingResources((current) => [...current, ...unresolved.filter((item) => !current.some((existing) => existing.resource.id === item.resource.id))]);
      setPendingCourseId((current) => current || unresolved[0]?.suggestedCourseId || "");
      setOrganizeProgress({
        stage: result.waiting ? "queued" : "complete",
        completed: result.organized + unresolved.length,
        total: result.organized + unresolved.length + result.waiting,
        waiting: result.waiting,
      });
    } catch (error) {
      if (error?.name !== "AbortError") notify("error", error?.message || "Library organization paused. Your saved documents are unchanged.");
    } finally {
      setOrganizing(false);
    }
  }, [accountId, organizing, notify, profileLevel, profileSemester]);

  const dismissToast = () => setToastClosing(true);

  useEffect(() => {
    preloadDriveAuthorization().catch((error) => {
      console.warn("Google Drive authorization preload failed:", error);
    });
  }, []);

  const refresh = useCallback(async () => {
    if (!accountId) return;
    const [localItems, descriptions] = await Promise.all([
      getResources(accountId),
      Promise.resolve(getCourseDescriptions(accountId)),
    ]);
    const activeJobs = await getBackgroundJobs(accountId).catch(() => []);
    // Do not resume PDF extraction while the page is mounting. A prior job may
    // contain many large PDFs; running recognition here blocks Chrome's main
    // thread before the library can paint. Preserve the PDFs and surface them
    // as recoverable failures instead.
    await Promise.all(activeJobs
      .filter((job) => job.type === "import" && job.status === "running")
      .map((job) => failBackgroundJob(
        accountId,
        job.id,
        new Error("Import was interrupted. The saved PDFs are available for recovery."),
      ).catch(() => {})));
    const recovered = await recoverProcessingResources(accountId);
    let currentLocalItems = recovered.length
      ? localItems.map((item) => recovered.find((resource) => resource.id === item.id) || item)
      : localItems;
    // Re-evaluate previously staged documents with the current recognizer.
    // This repairs resources saved by an older version without re-reading the
    // PDF or requiring the student to upload a duplicate again.
    const repairableItems = currentLocalItems.filter((item) =>
      !item.subjectId && !getResourceSubject(item) &&
      item.documentType !== "past-question" &&
      item.assignmentStatus !== "skipped" &&
      item.text &&
      item.text.length >= 120,
    );
    if (repairableItems.length) {
      const repairedItems = await Promise.all(repairableItems.map(async (item) => {
        const recognition = recognizeCourse(
          item.text,
          OAU_PHARMD_COURSES,
          getAdaptivePatterns(accountId),
          { accountId, filename: item.name, profileLevel, profileSemester },
        );
        if (!recognition.highConfidence || !recognition.best?.course) return item;
        const subject = getSubjectForCourse(recognition.best.course);
        if (!subject) return item;
        return {
          ...item,
          courseId: null,
          course: null,
          subjectId: subject.id,
          subject: subject.name,
          assignmentStatus: "auto",
          recognitionStatus: "classified",
          publicationStatus: "published",
          documentType: "course",
          documentTypeVersion: 3,
          confidence: recognition.confidence,
          updatedAt: new Date().toISOString(),
        };
      }));
      const repairedById = new Map(repairedItems.map((item) => [item.id, item]));
      currentLocalItems = currentLocalItems.map((item) => repairedById.get(item.id) || item);
      await Promise.all(repairedItems
        .filter((item, index) => item !== repairableItems[index])
        .map((item) => saveResource(item).catch(() => {})));
    }
    // IndexedDB is the source of truth for ordinary resources. Show it before
    // attempting the optional legacy-cloud reconciliation.
    const applyCurriculumPlacement = (itemsToPlace) => itemsToPlace.map((resource) => ({
      ...resource,
      curriculumStatus: getCurriculumPlacement(resource, currentCurriculumIds),
    }));
    const placedLocalItems = applyCurriculumPlacement(currentLocalItems);
    let items = placedLocalItems;
    setResources(items.filter(isLibraryVisibleResource));
    setCourseDescriptions(descriptions);
    // Rehydrate the existing assignment queue after a refresh. Skipped items
    // are deliberately excluded so Skip keeps its established meaning.
    const recoverableAssignments = currentLocalItems
      .filter((item) =>
        !getResourceSubject(item) &&
        item.documentType !== "uncertain" &&
        item.assignmentStatus !== "skipped" &&
        item.documentType === "past-question" ||
        ["awaiting-classification", "recognition-uncertain", "recognition-failed"].includes(item.recognitionStatus),
      )
      .map((resource) => ({
        resource,
        suggestedCourseId: resource.suggestions?.[0]?.subjectId || "",
      }));
    setPendingResources((current) => current.length ? current : recoverableAssignments);
    if (recoverableAssignments.length) {
      setPendingCourseId((current) => current || recoverableAssignments[0].suggestedCourseId);
    }
    await Promise.all(placedLocalItems
      .filter((item, index) => item.curriculumStatus !== currentLocalItems[index].curriculumStatus)
      .map((item) => saveResource(item).catch(() => {})));
    try {
      const cloud = await listCloudResources();
      const byHash = new Map(currentLocalItems.filter((item) => item.contentHash).map((item) => [item.contentHash, item]));
      const byCloudId = new Map(currentLocalItems.filter((item) => item.cloudItemId).map((item) => [item.cloudItemId, item]));
      const cloudItems = applyCurriculumPlacement((cloud.items || []).map((item) => cloudItemToResource(
        item,
        accountId,
        byCloudId.get(item.id) || byHash.get(item.document?.content_hash),
      )));
      const cloudIds = new Set(cloudItems.map((item) => item.cloudItemId));
      const localOnly = currentLocalItems.filter((item) => !item.cloudItemId || !cloudIds.has(item.cloudItemId));
      items = applyCurriculumPlacement([...cloudItems, ...localOnly]);
      await Promise.all(cloudItems.map((item) => saveResource(item).catch(() => {})));
    } catch {
      // Offline access is expected; local resources are already visible.
    }
    setResources(items.filter(isLibraryVisibleResource));
    setCourseDescriptions(descriptions);
  }, [accountId, currentCurriculumIds, profileLevel, profileSemester]);

  const reanalyseResource = useCallback(async (resource) => {
    if (!resource?.blob || !accountId) {
      notify("error", "The original local file is unavailable for re-analysis.");
      return;
    }
    if (reanalyzingIds.includes(resource.id)) return;
    setReanalyzingIds((current) => [...current, resource.id]);
    setUploadStatus({
      status: "uploading",
      stage: "analysing",
      completed: 0,
      total: 1,
      activeFiles: [resource.name],
      message: `Re-analysing ${resource.name} …`,
    });
    let succeeded = false;
    try {
      const bytes = new Uint8Array(await resource.blob.arrayBuffer());
      const analysed = await understandImportedResource(
        resource,
        bytes,
        accountId,
        user,
        (progress) => setUploadStatus({
          status: "uploading",
          stage: progress.stage || "analysing",
          completed: progress.completed || 0,
          total: progress.total || 1,
          activeFiles: [resource.name],
          message: progress.stage === "visual-analysis"
            ? `Reading ${resource.name}…`
            : `Preparing ${resource.name}…`,
        }),
      );
      const updated = { ...analysed, processingError: null };
      await saveResource(updated);
      await refresh();
      succeeded = true;
      const updatedSubject = getResourceSubject(updated);
      notify(updatedSubject ? "success" : "info", updatedSubject
        ? `${resource.name} was analysed and organised under ${updatedSubject.name}.`
        : `${resource.name} was re-analysed. It still needs a subject assignment.`);
    } catch (error) {
      notify("error", error.message || `Could not re-analyse ${resource.name}.`);
    } finally {
      setReanalyzingIds((current) => current.filter((id) => id !== resource.id));
      setUploadStatus({
        status: succeeded ? "success" : "error",
        stage: "complete",
        completed: succeeded ? 1 : 0,
        total: 1,
        activeFiles: [],
        message: succeeded ? "Re-analysis finished." : "Re-analysis failed; the saved original is unchanged.",
      });
    }
  }, [accountId, notify, reanalyzingIds, refresh, setUploadStatus, user]);


  useEffect(() => {
    if (!accountId) return undefined;
    let active = true;

    Promise.resolve()
      .then(() => refresh())
      .catch((loadError) => {
        if (active) notify("error", loadError.message || "Could not load your library.");
      });

    return () => { active = false; };
  }, [accountId, refresh, notify]);

  useEffect(() => {
    if (!accountId) return;
    const outside = resources.find(
      (resource) => resource.curriculumStatus === "outside-current-curriculum" && resource.course,
    );
    if (!outside) return;

    const key = "resource-curriculum-notifications";
    const notified = readAccountStorage(key, {}, accountId) || {};
    if (notified[outside.id]) return;

    notified[outside.id] = new Date().toISOString();
    writeAccountStorage(key, notified, accountId);
    const levelLabel = outside.course.level ? ` ${outside.course.level} Level` : " another level";
    const timer = window.setTimeout(() => {
      notify(
        "progress",
        `Recognized as ${outside.course.code}${levelLabel}. Outside your current curriculum; found in All Documents.`,
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, [accountId, notify, resources]);

  useEffect(() => {
    if (!toast) return undefined;

    const timer = window.setTimeout(() => {
      if (toastClosing) {
        setToast(null);
        setToastClosing(false);
      } else {
        setToastClosing(true);
      }
    }, toastClosing ? 340 : 5200);

    return () => window.clearTimeout(timer);
  }, [toast, toastClosing]);

  useEffect(() => {
    if (!clearAllOpen || clearCountdown <= 0 || clearingAll) return undefined;
    const timer = window.setTimeout(
      () => setClearCountdown((current) => Math.max(0, current - 1)),
      1000,
    );
    return () => window.clearTimeout(timer);
  }, [clearAllOpen, clearCountdown, clearingAll]);

  useEffect(() => {
    const token = getShareToken();
    if (!token) return undefined;

    let active = true;
    const timer = window.setTimeout(() => {
      setImportOpen(true);
      setBusyImportLoad(true);
      setImportFeedback({ type: "progress", message: "Loading shared library…" });

      resolveLibraryShare(
        token,
        (progress) => {
          setImportFeedback({
            type: "progress",
            stage: progress.stage,
            message:
              progress.stage === "resolving"
                ? "Resolving RxCT import link…"
                : progress.total > 0
                  ? `Loading shared documents (${progress.completed || 0}/${progress.total})…`
                  : "Loading shared library…",
          });
        },
        loadController.current?.signal,
      )
        .then((payload) => {
          if (!active) return;
          setImportPayload(payload);
          setImportSelection((payload.items || []).map((item) => item.id));
          setImportFeedback({
            type: "success",
            message: `${payload.items.length} document${payload.items.length === 1 ? "" : "s"} ready to import.`,
          });
        })
        .catch((loadError) => {
          if (active) setImportFeedback({
            type: "error",
            message: loadError.message || "That library link could not be opened.",
          });
        })
        .finally(() => {
          if (active) setBusyImportLoad(false);
        });
    }, 0);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    const container = tabsRef.current;
    const selectedTab = container?.querySelector('[aria-selected="true"]');

    if (!container || !selectedTab) return;

    const containerRect = container.getBoundingClientRect();
    const tabRect = selectedTab.getBoundingClientRect();

    const targetLeft =
      container.scrollLeft +
      (tabRect.left - containerRect.left) -
      (container.clientWidth - tabRect.width) / 2;

    container.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: "smooth",
    });
  }, [activeTab]);

  const filteredResources = useMemo(() => resources.filter((resource) => {
    const searchable = [
      resource.name,
      resource.subject,
      getResourceSubject(resource)?.name,
      resource.course?.title,
      resource.course?.code,
    ].join(" ").toLowerCase();

    return searchable.includes(query.toLowerCase());
  }), [query, resources]);

  const organizedResources = filteredResources.filter((item) => Boolean(getResourceSubject(item)));
  const unorganizedResources = filteredResources.filter((item) => !getResourceSubject(item));
  const pastQuestionResources = filteredResources.filter((item) => item.documentType === "past-question");
  const activeSubject = LIBRARY_SUBJECTS.find((subject) => subject.id === activeCourseId);
  const courseResources = activeSubject
    ? organizedResources.filter((item) => getResourceSubject(item)?.id === activeSubject.id)
    : [];

  const lastResource = useMemo(() => resources
    .filter((resource) => resource.lastOpenedAt)
    .sort((a, b) => new Date(b.lastOpenedAt) - new Date(a.lastOpenedAt))[0] || null,
  [resources]);
  const handleFile = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";

    if (!files.length || !accountId) return;

    const importId = startImportTrace({ selectedCount: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0), source: "file-picker" });
    logImportEvent("file-picker.selection", { importId, files: files.map((file) => ({ name: String(file.name || "").slice(0, 120), sizeBytes: file.size, mimeType: file.type || "unknown" })) });

    if (files.length > MAX_IMPORT_FILES) {
      logImportEvent("file-picker.rejected", { importId, reason: "batch-limit", selectedCount: files.length, limit: MAX_IMPORT_FILES }, "warn");
      endImportTrace({ importId, outcome: "rejected" });
      notify("error", `You selected ${files.length} documents. RxCT allows a maximum of ${MAX_IMPORT_FILES} per import; nothing was imported.`);
      return;
    }

    const validFiles = files.filter(isSupportedDocumentFile);
    const unsupported = files.length - validFiles.length;

    if (!validFiles.length) {
      logImportEvent("file-picker.rejected", { importId, reason: "unsupported-files" }, "warn");
      endImportTrace({ importId, outcome: "rejected" });
      notify("error", "Please choose supported academic documents.");
      return;
    }

    setUploading(true);
    const controller = new AbortController();
    localImportController.current = controller;
    let job = null;
    const importStartedAt = Date.now();
    logImportEvent("background-job.create.start", { importId, validCount: validFiles.length });
    setUploadStatus({
      status: "uploading",
      stage: "hashing",
      completed: 0,
      total: validFiles.length,
      activeFiles: [],
      message: "Checking selected documents…",
    });

    try {
      job = await createBackgroundJob({
        accountId,
        type: "import",
        totalItems: validFiles.length,
        totalBytes: validFiles.reduce((sum, file) => sum + file.size, 0),
        checkpoint: { source: "local", names: validFiles.map((file) => file.name) },
      });
      setUploadStatus({
        status: "uploading",
        stage: "processing",
        completed: 0,
        total: validFiles.length,
        activeFiles: [],
        message: "Preparing documents for your library…",
      });

      const batch = await importDocuments({
        accountId,
        items: validFiles.map((file) => ({ file, name: file.name })),
        signal: controller.signal,
        onProgress: (progress) => {
          setUploadStatus({
            status: "uploading",
            stage: progress.stage,
            completed: progress.completed,
            total: progress.total,
            activeFiles: progress.name ? [progress.name] : [],
            message: progress.name
              ? `${progress.stage === "analysing" ? "Analyzing" : progress.stage === "ocr" || progress.stage === "ocr-loading" ? "Reading image text from" : "Processing"} ${progress.name}`
              : "Saving your library changes…",
          });
          if (job) updateBackgroundJob(accountId, job.id, {
            stage: progress.stage,
            processedItems: progress.completed || 0,
            totalItems: progress.total || validFiles.length,
            processedBytes: validFiles.slice(0, progress.completed || 0).reduce((sum, file) => sum + file.size, 0),
            estimatedRemainingSeconds: (() => {
              const processedBytes = validFiles.slice(0, progress.completed || 0).reduce((sum, file) => sum + file.size, 0);
              const elapsed = Math.max(1, Date.now() - importStartedAt) / 1000;
              const speed = processedBytes / elapsed;
              return speed ? Math.max(0, (validFiles.reduce((sum, file) => sum + file.size, 0) - processedBytes) / speed) : null;
            })(),
          }).catch(() => {});
        },
        onCheckpoint: (checkpoint) => {
          if (job) updateBackgroundJob(accountId, job.id, {
            stage: checkpoint.stage,
            checkpoint: { ...job.checkpoint, ...checkpoint },
            processedItems: checkpoint.processed || 0,
          }).catch(() => {});
          // Staged and partially classified imports stay outside the visible
          // library until the import pipeline has completed the batch.
        },
        onDuplicate: async ({ item }, duplicate) => {
          if (duplicate.cloudItemId) await updateCloudResource(duplicate.cloudItemId, { display_name: item.name });
          await renameDuplicateResource(accountId, duplicate, item.name);
        },
        buildResource: (item, contentHash, status) => buildImportedResource(item, contentHash, accountId, status, "local"),
        understandBatch: async (entries, signal, { onLocalReady } = {}) => {
          const visualAnalysisAllowed = hasGeminiConsent(accountId);
          const visualCandidates = [];
          const localContexts = new Map();
          const prepareEntry = async (entry) => {
            const format = getDocumentFormat(entry.item.name);
            const mime = String(entry.resource.mimeType || format.mimeType || "").toLowerCase();
            const isImage = ["png", "jpg", "jpeg", "webp"].includes(format.key) || mime.startsWith("image/");
            if (isImage) {
              if (!visualAnalysisAllowed) {
                localContexts.set(entry.resource.id, {
                  batchError: "Visual document analysis consent is required for images. Enable it in Settings, then retry.",
                });
                return;
              }
              const cached = readGeminiCache(accountId, entry.resource.contentHash);
              if (cached) {
                localContexts.set(entry.resource.id, { visualResult: { ...cached, status: "cached" } });
                return;
              }
              const page = await prepareImageForGemini(entry.resource.blob, { pageNumber: 1 });
              visualCandidates.push({ id: entry.resource.id, filename: entry.item.name, contentHash: entry.resource.contentHash, pages: [page] });
              return;
            }
            if (format.key === "pdf") {
              // Load one PDF buffer inside the bounded worker pool and reuse it
              // for text extraction and page rendering.
              const bytes = entry.bytes || await entry.getBytes?.();
              const extractionStartedAt = Date.now();
              logImportEvent("pdf.extraction.start", { documentId: entry.resource.id, sizeBytes: entry.resource.size || 0 });
              const extracted = await extractPdfText(entry.resource.blob, bytes, { maxPages: 6, maxChars: 30000 });
              logImportEvent("pdf.extraction.complete", { documentId: entry.resource.id, pageCount: extracted.pageCount, sampledPages: extracted.sampledPages?.length || 0, extractedChars: String(extracted.text || "").length, durationMs: Date.now() - extractionStartedAt });
              localContexts.set(entry.resource.id, { localExtracted: extracted });
              const selection = selectOcrPages({
                text: extracted.text,
                sampledPages: extracted.sampledPages,
                pageTextLengths: extracted.pageTextLengths,
                pageCount: extracted.pageCount,
              });
              logImportEvent("pdf.visual-fallback.decision", { documentId: entry.resource.id, needsFallback: Boolean(selection.needsFallback), reason: selection.reason || undefined });
              if (selection.needsFallback) {
                if (!visualAnalysisAllowed) {
                  localContexts.set(entry.resource.id, {
                    localExtracted: extracted,
                    batchError: "Visual document analysis consent is required for scanned pages. Enable it in Settings, then retry.",
                  });
                  return;
                }
                const cached = readGeminiCache(accountId, entry.resource.contentHash);
                if (cached) {
                  localContexts.set(entry.resource.id, { localExtracted: extracted, visualResult: { ...cached, status: "cached" } });
                  return;
                }
                // Classification needs only the opening and middle page.
                // Keep the visual payload deliberately small for mobile uploads.
                const pageNumbers = selection.pages?.length
                  ? selection.pages.slice(0, 2)
                  : [...new Set([1, Math.max(1, Math.ceil(extracted.pageCount / 2))])].slice(0, 2);
                const pages = await renderPdfPagesForGemini(entry.resource.blob, bytes, pageNumbers, { signal });
                if (pages.length) {
                  visualCandidates.push({
                    id: entry.resource.id,
                    filename: entry.item.name,
                    contentHash: entry.resource.contentHash,
                    existingText: extracted.text,
                    pages: pages.slice(0, 2),
                  });
                } else {
                  const message = "RxCT could not render the scanned PDF pages for automatic visual analysis. The original is saved locally; try exporting or scanning the PDF again.";
                  localContexts.set(entry.resource.id, { localExtracted: extracted, batchError: message });
                  logImportEvent("pdf.visual-fallback.render-empty", { documentId: entry.resource.id, requestedPages: pageNumbers }, "warn");
                }
              }
            } else if (format.key !== "pdf") {
              const bytes = entry.bytes || await entry.getBytes?.();
              const extractionStartedAt = Date.now();
              logImportEvent("office.extraction.start", { documentId: entry.resource.id, format: format.key, sizeBytes: entry.resource.size || 0 });
              const extracted = await extractDocumentContent(entry.resource.blob, bytes);
              logImportEvent("office.extraction.complete", { documentId: entry.resource.id, format: format.key, extractedChars: String(extracted.text || "").length, embeddedImages: extracted.embeddedImages?.length || 0, durationMs: Date.now() - extractionStartedAt });
              localContexts.set(entry.resource.id, { localExtracted: extracted });
              if (extracted.embeddedImages?.length && String(extracted.text || "").trim().length < 180) {
                if (!visualAnalysisAllowed) {
                  localContexts.set(entry.resource.id, {
                    localExtracted: extracted,
                    batchError: "Visual document analysis consent is required for embedded images. Enable it in Settings, then retry.",
                  });
                  return;
                }
                const cached = readGeminiCache(accountId, entry.resource.contentHash);
                if (cached) {
                  localContexts.set(entry.resource.id, { localExtracted: extracted, visualResult: { ...cached, status: "cached" } });
                  return;
                }
                const pages = [];
                const embedded = extracted.embeddedImages;
                const selectedImages = [...new Set([
                  0,
                  Math.max(0, Math.ceil(embedded.length / 2) - 1),
                ])].map((index) => embedded[index]).filter(Boolean);
                for (const image of selectedImages) {
                  pages.push(await prepareImageForGemini(
                    new Blob([image.data], { type: image.mimeType || "image/png" }),
                    { pageNumber: image.name },
                  ));
                }
                if (pages.length) visualCandidates.push({
                  id: entry.resource.id,
                  filename: entry.item.name,
                  contentHash: entry.resource.contentHash,
                  existingText: extracted.text,
                  pages,
                });
              }
            }
          };
          // A small worker pool overlaps independent PDF parsing without
          // flooding a mobile browser with twenty simultaneous render jobs.
          let preparationIndex = 0;
          const preparationWorkers = Array.from(
            { length: Math.min(3, entries.length) },
            async () => {
              while (preparationIndex < entries.length) {
                const index = preparationIndex++;
                const entry = entries[index];
                try {
                  logImportEvent("document.preparation.start", { documentId: entry.resource.id, format: getDocumentFormat(entry.item.name).key, sizeBytes: entry.resource.size || 0 });
                  await prepareEntry(entry);
                  logImportEvent("document.preparation.complete", { documentId: entry.resource.id, visualCandidate: visualCandidates.some((candidate) => candidate.id === entry.resource.id), contextAvailable: localContexts.has(entry.resource.id) });
                  const local = localContexts.get(entry.resource.id) || {};
                  const isVisualCandidate = visualCandidates.some((candidate) => candidate.id === entry.resource.id);
                  if (!isVisualCandidate && (local.localExtracted || local.visualResult) && !local.batchError) {
                    // Start local recognition as soon as this document's local
                    // extraction completes; do not wait for other PDFs to render.
                    await onLocalReady?.(entry, local);
                  }
                } catch (error) {
                  if (error?.name === "AbortError") throw error;
                  logImportFailure("document.preparation.failed", error, { documentId: entry.resource.id, index });
                  localContexts.set(entry.resource.id, { batchError: error?.message || "Visual preparation failed." });
                  console.warn("Document visual preparation failed.", {
                    name: entry.item.name,
                    message: error?.message || "Preparation failed.",
                  });
                }
                onProgress?.({ stage: "visual-preparing", completed: index + 1, total: entries.length, name: entry.item.name });
              }
            },
          );
          await Promise.all(preparationWorkers);
          const visualCandidateIds = new Set(visualCandidates.map((candidate) => candidate.id));
          logImportEvent("visual.preparation.complete", { candidateDocuments: visualCandidates.length, consentEnabled: visualAnalysisAllowed });
          let visualResults = new Map();
          if (visualCandidates.length && visualAnalysisAllowed) {
            try {
              visualResults = await requestGeminiBatchEvidence({
                accountId,
                documents: visualCandidates,
                signal,
                onProgress: (progress) => onProgress?.({ ...progress, total: entries.length }),
              });
            } catch (error) {
              if (error?.name === "AbortError") throw error;
              // A transport-level batch failure must not terminate the whole
              // import or prevent the per-document automatic fallback below.
              logImportFailure("gemini.batch.unhandled-failure", error, {
                candidateDocuments: visualCandidates.length,
              });
              for (const candidate of visualCandidates) {
                visualResults.set(candidate.id, {
                  status: "failed",
                  text: "",
                  pages: [],
                  confidence: 0,
                  evidence: {},
                  error: error?.message || "The shared visual-analysis request failed.",
                });
              }
            }
          }

          // A successful HTTP response can still contain no usable OCR or
          // classification evidence. Automatically retry those documents
          // individually with the exact same representative pages so students
          // never need to press Retry just to complete the first analysis.
          // A non-empty transcript is not proof that Gemini understood the
          // document. Only accept the batch result when it meets the same
          // reliability rule used by final classification; otherwise run the
          // individual request automatically (the same path used by Retry).
          let fallbackIndex = 0;
          // The Edge Function reserves a project-wide Gemini slot. Keep fallback
          // requests serial so two local workers cannot race for the same slot.
          const fallbackWorkers = Array.from(
            { length: Math.min(1, visualCandidates.length) },
            async () => {
              while (fallbackIndex < visualCandidates.length) {
                const candidate = visualCandidates[fallbackIndex++];
                const initial = visualResults.get(candidate.id);
                if (hasReliableVisualEvidence(initial) && initial.status !== "failed") continue;
                try {
                  logImportEvent("gemini.visual-fallback.start", { documentId: candidate.id, pageCount: candidate.pages.length }, "warn");
                  let fallback = null;
                  for (let attempt = 0; attempt < 2; attempt += 1) {
                    try {
                      fallback = await requestGeminiEvidence({
                        accountId,
                        contentHash: `${candidate.contentHash}:automatic-visual-fallback`,
                        filename: candidate.filename,
                        pages: candidate.pages.slice(0, 2),
                        existingText: candidate.existingText || "",
                        profile: { level: profileLevel, semester: profileSemester },
                        signal,
                        onProgress: (progress) => onProgress?.({ ...progress, total: entries.length }),
                      });
                      break;
                    } catch (error) {
                      if (error?.name === "AbortError") throw error;
                      const busy = /busy with other RxCT requests|could not schedule document analysis safely/i.test(String(error?.message || ""));
                      if (!busy || attempt > 0) throw error;
                      const advertisedWait = Number(String(error.message).match(/about (\d+) seconds/i)?.[1]) || 2;
                      const waitMs = Math.min(15_000, Math.max(1_000, advertisedWait * 1_000 + 350));
                      logImportEvent("gemini.visual-fallback.slot-wait", { documentId: candidate.id, waitMs }, "warn");
                      await new Promise((resolve) => setTimeout(resolve, waitMs));
                    }
                  }
                  if (hasReliableVisualEvidence(fallback)) {
                    visualResults.set(candidate.id, fallback);
                    logImportEvent("gemini.visual-fallback.success", { documentId: candidate.id, confidence: Number(fallback.confidence) || 0 });
                  } else {
                    visualResults.set(candidate.id, {
                      ...fallback,
                      status: "failed",
                      error: "The automatic follow-up returned no readable text or classification evidence.",
                    });
                    logImportEvent("gemini.visual-fallback.empty", { documentId: candidate.id }, "warn");
                  }
                } catch (error) {
                  if (error?.name === "AbortError") throw error;
                  visualResults.set(candidate.id, {
                    status: "failed",
                    text: "",
                    pages: [],
                    confidence: 0,
                    evidence: {},
                    error: error?.message || "Automatic visual follow-up failed.",
                  });
                  logImportFailure("gemini.visual-fallback.failed", error, { documentId: candidate.id });
                }
              }
            },
          );
          await Promise.all(fallbackWorkers);
          const contexts = new Map();
          for (const entry of entries) {
            const local = localContexts.get(entry.resource.id) || {};
            const visualResult = visualResults.get(entry.resource.id) || null;
            if (visualResult) logImportEvent("visual.result.attached", { documentId: entry.resource.id, status: visualResult.status || "unknown", confidence: Number(visualResult.confidence) || 0, evidenceKeys: Object.keys(visualResult.evidence || {}) });
            const missingBatchResult = visualCandidateIds.has(entry.resource.id) && !visualResult;
            if (local.localExtracted || local.batchError || visualResult || missingBatchResult) {
              contexts.set(entry.resource.id, {
                ...local,
                ...(visualResult ? { visualResult } : {}),
                ...(missingBatchResult ? { batchError: "No classification result was returned for this document in the shared analysis batch." } : {}),
              });
            }
          }
          return contexts;
        },
        understand: (resource, pdfBytes, item, onDocumentProgress, signal, batchResult) =>
          understandImportedResource(resource, pdfBytes, accountId, user, onDocumentProgress, signal, batchResult),
      });

      logImportEvent("ui.importDocuments.returned", { importId, stored: batch.stored, imported: batch.imported, duplicates: batch.duplicates, failed: batch.failed });
      // Upload is deliberately local-only. Publish the saved originals as
      // Unorganized immediately; preparation starts quietly after persistence.
      setResources((current) => [
        ...batch.resources.filter(isLibraryVisibleResource),
        ...current.filter((resource) => !batch.resources.some((saved) => saved.id === resource.id)),
      ]);
      setPreparationWaiting((current) => current + batch.resources.length);
      if (batch.resources.length) {
        void prepareLibraryDocuments({
          accountId,
          resourceIds: batch.resources.map((resource) => resource.id),
          onProgress: ({ completed, total, waiting }) => {
            setPreparationWaiting(waiting);
            setOrganizeProgress({ stage: "preparing", completed, total, waiting });
          },
        }).then(async () => {
          const updated = await getResources(accountId);
          setResources(updated.filter(isLibraryVisibleResource));
          setPreparationWaiting(0);
        }).catch((error) => {
          console.warn("Local document preparation remains queued.", error);
        });
      }

      const summary = [
        `${batch.stored ?? batch.imported} stored`,
        ...(batch.imported !== (batch.stored ?? batch.imported) ? [`${batch.imported} organized`] : []),
        `${batch.duplicates} duplicate${batch.duplicates === 1 ? "" : "s"} skipped`,
        ...(batch.failed ? [`${batch.failed} failed (${batch.failures.slice(0, 2).map(({ item }) => item.name).join(", ")}${batch.failed > 2 ? ", …" : ""})`] : []),
        ...(unsupported ? [`${unsupported} unsupported file${unsupported === 1 ? "" : "s"} skipped`] : []),
      ].join(" · ");

      const storedCount = batch.stored ?? batch.imported;
      const finalMessage = storedCount > 0
        ? `Import complete: ${summary}.`
        : batch.failed || unsupported
          ? `No documents were saved: ${summary}.`
          : `Import complete: ${summary}.`;

      const finalStatus = batch.failed || unsupported
        ? (storedCount > 0 || batch.duplicates > 0 ? "partial" : "error")
        : "complete";

      setUploadStatus({
        status: finalStatus,
        stage: "complete",
        completed: validFiles.length,
        total: validFiles.length,
        activeFiles: [],
        message: finalMessage,
      });
      if (job) await completeBackgroundJob(accountId, job.id, {
        processedItems: validFiles.length,
        processedBytes: validFiles.reduce((sum, file) => sum + file.size, 0),
        checkpoint: { imported: batch.imported, duplicates: batch.duplicates, failed: batch.failed },
      });
    } catch (uploadError) {
      logImportFailure("ui.import.failed", uploadError, { importId, jobId: job?.id || null, elapsedMs: Date.now() - importStartedAt });
      console.error("Resource import failed:", uploadError);
      setUploadStatus({
        status: "error",
        stage: "complete",
        completed: 0,
        total: validFiles.length,
        activeFiles: [],
        message: uploadError.message || "The import could not be completed.",
      });
      if (job) await failBackgroundJob(accountId, job.id, uploadError).catch(() => {});
    } finally {
      if (localImportController.current === controller) localImportController.current = null;
      logImportEvent("ui.import.finally", { importId, elapsedMs: Date.now() - importStartedAt, aborted: controller.signal.aborted });
      endImportTrace({ importId, elapsedMs: Date.now() - importStartedAt });
      setUploading(false);
    }
  };
   
  const assignResource = async (resource, subjectId) => {
    const subject = LIBRARY_SUBJECTS.find((item) => item.id === subjectId);
    if (!subject || !accountId || assigningCourse) return;

    setAssigningCourse(true);
    try {
      const updatedResource = {
        ...resource,
        courseId: null,
        course: null,
        subjectId: subject.id,
        subject: subject.name,
        assignmentStatus: "manual",
        recognitionStatus: "classified",
        publicationStatus: "published",
        updatedAt: new Date().toISOString(),
      };
      await saveResource(updatedResource);
      if (resource.cloudItemId) {
        await updateCloudResource(resource.cloudItemId, {
          course_id: null,
          assignment_status: "manual",
        });
      }
      await refresh();
      setPendingResources((current) => current.slice(1));
      setPendingCourseId(pendingResources[1]?.suggestedCourseId || "");
      notify("success", `Organized under ${subject.name}.`);
    } catch (saveError) {
      notify("error", saveError.message || "Could not save that subject assignment.");
    } finally {
      setAssigningCourse(false);
    }
  };

  const skipCourseAssignment = async () => {
    if (!pendingResource) return;
    const skippedName = pendingResource.name;
    try {
      await saveResource({
        ...pendingResource,
        assignmentStatus: "skipped",
        recognitionStatus: "unresolved-skipped",
        publicationStatus: "staged",
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      notify("error", error.message || "Could not skip this document.");
      return;
    }
    setPendingResources((current) => current.slice(1));
    setPendingCourseId(pendingResources[1]?.suggestedCourseId || "");
    notify("success", `${skippedName} remains in Unorganized. You can assign it later.`);
  };

  const skipAllCourseAssignments = async () => {
    const count = pendingResources.length;
    try {
      await Promise.all(pendingResources.map(({ resource }) => saveResource({
        ...resource,
        assignmentStatus: "skipped",
        recognitionStatus: "unresolved-skipped",
        publicationStatus: "staged",
        updatedAt: new Date().toISOString(),
      })));
    } catch (error) {
      notify("error", error.message || "Could not skip these documents.");
      return;
    }
    setPendingResources([]);
    setPendingCourseId("");
    notify("success", `${count} document${count === 1 ? "" : "s"} left in Unorganized. You can assign them later.`);
  };

  const deleteResource = (resource) => setRemoveTarget(resource);

  const confirmDeleteResource = async () => {
    if (!removeTarget) return;

    const resource = removeTarget;

    try {
      if (resource.cloudItemId) {
        try {
          await deleteCloudResource(resource.cloudItemId);
        } catch (cloudError) {
          const message = String(cloudError?.message || "");
          const alreadyMissing =
            /resource not found|not in your library|library item not found/i.test(message);

          if (!alreadyMissing) throw cloudError;
        }
      }

      await removeResource(accountId, resource.id);

      setPendingResources((current) =>
        current.filter((item) => item.resource.id !== resource.id)
      );

      setRemoveTarget(null);
      await refresh();

      notify("success", "Document removed from this account's library.");
    } catch (deleteError) {
      notify("error", deleteError.message || "Could not remove this document.");
    }
  };

  const openClearAll = () => {
    setClearCountdown(3);
    setClearAllOpen(true);
  };

  const clearAllResources = async () => {
    if (!accountId || clearingAll || clearCountdown > 0) return;

    setClearingAll(true);
    const snapshot = [...resources];
    const removedIds = new Set();
    const failures = [];

    try {
      for (const resource of snapshot) {
        try {
          if (resource.cloudItemId) {
            try {
              await deleteCloudResource(resource.cloudItemId);
            } catch (cloudError) {
              const message = String(cloudError?.message || "");
              const alreadyMissing =
                /resource not found|not in your library|library item not found/i.test(message);
              if (!alreadyMissing) throw cloudError;
            }
          }

          await removeResource(accountId, resource.id);
          removedIds.add(resource.id);
        } catch (error) {
          failures.push(
            `${resource.name || "A document"}: ${error.message || "could not be removed"}`
          );
        }
      }

      if (removedIds.size) {
        setPendingResources((current) =>
          current.filter((item) => !removedIds.has(item.resource.id))
        );
      }

      await refresh();
      setClearAllOpen(false);
      setClearCountdown(3);

      if (failures.length) {
        notify("error", `${removedIds.size} removed; ${failures.length} could not be cleared. ${failures[0]}`);
      } else {
        notify("success", `${removedIds.size} resource${removedIds.size === 1 ? "" : "s"} cleared from this account.`);
      }
    } catch (error) {
      notify("error", error.message || "Could not clear the resource library.");
    } finally {
      setClearingAll(false);
    }
  };

  const saveDescription = async (courseId, description) => {
    try {
      const saved = saveCourseDescription(accountId, courseId, description);
      if (!saved) throw new Error("Could not save the course description on this device.");
      setCourseDescriptions(getCourseDescriptions(accountId));
      notify("success", "Course information saved.");
    } catch (saveError) {
      notify("error", saveError.message || "Could not save course information.");
    }
  };

 
  
  const openResource = async (resource) => {
    // Open synchronously from the button click so Chrome does not classify
    // the later blob navigation (after async storage/download work) as an
    // unsolicited popup.
    const documentWindow = window.open("about:blank", "_blank");

    try {
      if (!documentWindow) {
        notify("error", "Your browser blocked the document window. Allow pop-ups for localhost and try again.");
        return;
      }
      documentWindow.document.title = "Loading document…";
      documentWindow.document.body.innerHTML =
        "<p style='font-family:sans-serif;padding:24px'>Loading your document…</p>";
      let blob = resource.blob;

      // First open of a Google Drive document: download and cache it.
      if (!blob && resource.driveFileId) {
        documentWindow.document.body.innerHTML =
          "<p style='font-family:sans-serif;padding:24px'>Downloading and saving your document for offline access…</p>";

        const token = await requestDriveAccess();

        blob = await downloadDrivePdf(
          {
            id: resource.driveFileId,
            name: resource.name,
            mimeType: resource.mimeType,
          },
          token,
        );

        const contentHash = await hashPdfContent(blob);

        const openedResource = {
          ...resource,
          blob,
          contentHash,
          size: blob.size,
          mimeType: "application/pdf",
          lastOpenedAt: new Date().toISOString(),
          lastOpenedSection: resource.lastOpenedSection || "Document",
          updatedAt: new Date().toISOString(),
        };

        await saveResource(openedResource);

        const url = URL.createObjectURL(blob);
        documentWindow.location.replace(url);

        await refresh();
        notify("success", "Document saved for offline access.");
        return;
      }

      // RxCT cloud document: retrieve it if no local copy exists.
      if (!blob && resource.cloudItemId) {
        const openedCloud = await openCloudResource(resource.cloudItemId);
        const response = await fetch(openedCloud.url);

        if (!response.ok) {
          throw new Error("The cloud document could not be downloaded.");
        }

        blob = await response.blob();
      }

      if (!blob) {
        throw new Error("The original PDF is unavailable on this device.");
      }

      const openedResource = {
        ...resource,
        blob,
        lastOpenedAt: new Date().toISOString(),
        lastOpenedSection: resource.lastOpenedSection || "Document",
      };

      await saveResource(openedResource);

      if (resource.cloudItemId) {
        await updateCloudResource(resource.cloudItemId, {
          last_opened_at: openedResource.lastOpenedAt,
          last_opened_section: openedResource.lastOpenedSection,
          progress: openedResource.progress || {},
        });
      }

      const url = URL.createObjectURL(blob);
      documentWindow.location.replace(url);

      await refresh();
    } catch (openError) {
      if (documentWindow && !documentWindow.closed) {
        documentWindow.close();
      }

      notify("error", openError.message || "Could not open this document.");
    }
  };
  const startShare = () => {
    setPortableSelection([]);
    setPortableLink("");
    setPortableError("");
    setPortableProgress(null);
    setPortableOpen(true);
  };

  const createPortableBackup = async () => {
    if (portableBusy) return;
    const controller = new AbortController();
    portableController.current = controller;
    setPortableBusy(true);
    setPortableError("");
    const selected = resources.filter((resource) => portableSelection.includes(resource.id));
    let job = null;
    try {
      job = await createBackgroundJob({
        accountId,
        type: "export",
        totalItems: selected.length,
        totalBytes: selected.reduce((sum, resource) => sum + Number(resource.blob?.size || 0), 0),
        checkpoint: { source: "portable", resourceIds: selected.map((resource) => resource.id) },
      });
      const result = await createPortableExport(
        selected,
        (progress) => {
          setPortableProgress(progress);
          if (job) updateBackgroundJob(accountId, job.id, {
            stage: progress.stage || "uploading",
            processedBytes: progress.uploadedBytes || 0,
            totalBytes: progress.totalBytes || selected.reduce((sum, resource) => sum + Number(resource.blob?.size || 0), 0),
            estimatedRemainingSeconds: progress.etaSeconds ?? null,
          }).catch(() => {});
        },
        controller.signal,
      );
      const origin = typeof window !== "undefined" ? window.location.origin : "https://rxct.vercel.app";
      setPortableLink(`${origin}/resources?export=${encodeURIComponent(result.token)}`);
      setPortableProgress({ stage: "complete", completed: selected.length, total: selected.length });
      if (job) await completeBackgroundJob(accountId, job.id, {
        processedItems: selected.length,
        processedBytes: selected.reduce((sum, resource) => sum + Number(resource.blob?.size || 0), 0),
      });
      notify("success", "Export created and ready to share.");
    } catch (error) {
      if (error.name !== "AbortError") setPortableError(error.message || "Could not create the export.");
      if (job) await failBackgroundJob(accountId, job.id, error).catch(() => {});
    } finally {
      if (portableController.current === controller) portableController.current = null;
      setPortableBusy(false);
    }
  };

  useEffect(() => {
    const token = typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("export") || new URLSearchParams(window.location.search).get("backup")
      : "";
    if (!token) return undefined;
    const timer = window.setTimeout(() => {
      setImportSource("rxct");
      setImportUrl(window.location.href);
      setImportOpen(true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);

  const makeShare = async () => {
    if (exportController.current) return;

    const controller = new AbortController();
    exportController.current = controller;
    setBusyExport(true);
    setShareError("");
    setShareProgress({ stage: "uploading", completed: 0, total: shareSelection.length });
    let job = null;

    try {
      const selectedResources = resources.filter((resource) =>
        shareSelection.includes(resource.id)
      );
      job = await createBackgroundJob({
        accountId,
        type: "export",
        totalItems: selectedResources.length,
        totalBytes: selectedResources.reduce((sum, resource) => sum + Number(resource.blob?.size || resource.size || 0), 0),
        checkpoint: { source: "legacy-cloud-share", resourceIds: selectedResources.map((resource) => resource.id) },
      });

      const shareResources = [];

      for (let index = 0; index < selectedResources.length; index += 1) {
        const resource = selectedResources[index];

        // Google Drive documents stay on Google Drive.
        if (resource.driveFileId && resource.driveUrl) {
          shareResources.push(resource);
          continue;
        }

        // Already-uploaded RxCT documents need no re-upload.
        if (resource.cloudItemId) {
          shareResources.push(resource);
          continue;
        }

        // Upload local PDFs to RxCT before sharing.
        if (!resource.blob) {
          throw new Error(
            `${resource.name} is local-only and its PDF is unavailable for automatic upload.`
          );
        }

        setShareProgress({
          stage: "uploading",
          completed: index,
          total: selectedResources.length,
          name: resource.name,
        });
        await updateBackgroundJob(accountId, job.id, {
          stage: "uploading",
          processedItems: index,
          processedBytes: selectedResources.slice(0, index).reduce((sum, item) => sum + Number(item.blob?.size || item.size || 0), 0),
        }).catch(() => {});

        const uploaded = await uploadCloudPdf(
          resource.blob,
          resource.courseId || null,
          {
            last_opened_at: resource.lastOpenedAt || null,
            last_opened_section: resource.lastOpenedSection || "Document",
            progress: resource.progress || {},
          }
        );

        const syncedResource = cloudItemToResource(
          uploaded.item,
          accountId,
          resource
        );

        await saveResource(syncedResource);
        shareResources.push(syncedResource);
      }

await refresh();

const link = await createLibraryShare(shareResources);

if (controller.signal.aborted) return;
      setShareLink(link);
      setShareProgress({ stage: "complete", completed: shareSelection.length, total: shareSelection.length });
      await completeBackgroundJob(accountId, job.id, { processedItems: selectedResources.length });

      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(link);
        notify("success", "Library link created and copied.");
      } catch {
        notify("success", "Library link created. Use Copy link to copy it.");
      }
    } catch (shareFailure) {
      if (controller.signal.aborted) {
        setShareProgress({ stage: "cancel-requested", message: "Export cancelled. Cleaning up completed uploads…" });
      } else {
        setShareError(shareFailure.message || "Could not create the library link.");
        setShareProgress("");
      }
      if (job) await failBackgroundJob(accountId, job.id, shareFailure).catch(() => {});
    } finally {
      if (exportController.current === controller) exportController.current = null;
      setBusyExport(false);
    }
  };

  const importSelected = async () => {
    if (!importPayload?.items?.length || !accountId || !importSelection.length || importController.current) return;

    const controller = new AbortController();
    importController.current = controller;
    setBusyImport(true);
    setImportFeedback({ type: "progress", message: "Preparing import…" });

    const selectedItems = importPayload.items.filter((item) =>
      importSelection.includes(item.id),
    );
    let importedCount = 0;
    const failedFiles = [];
    const unassignedResources = [];
    let job = null;
    const importStartedAt = Date.now();

    const updateProgress = (progress) => {
      const details = typeof progress === "string"
        ? { message: progress }
        : progress || {};
      setImportFeedback({
        type: "progress",
        ...details,
        message: progressLabel(details, "import"),
      });
    };

    try {
      if (importSource === "rxct") {
        if (importPayload.importType === "portable") {
          job = await createBackgroundJob({
            accountId,
            type: "import",
            totalItems: selectedItems.length,
            totalBytes: selectedItems.reduce((sum, item) => sum + Number(item.file_size || 0), 0),
            checkpoint: { source: "portable-export", token: importPayload.token, hashes: selectedItems.map((item) => item.content_hash) },
          });
          const manifestByHash = new Map((importPayload.manifest?.documents || []).map((document) => [document.contentHash, document]));
          const batch = await importDocuments({
            accountId,
            items: selectedItems,
            signal: controller.signal,
            loadItem: async (item, signal) => ({
              ...item,
              file: await downloadPortableDocument(importPayload.token, item, signal),
            }),
            validateEntry: ({ item, contentHash, bytes }) => {
              if (contentHash !== item.content_hash) throw new Error(`${item.name} failed hash validation.`);
              if (bytes.byteLength !== Number(item.file_size)) throw new Error(`${item.name} has an unexpected file size.`);
            },
            onProgress: (progress) => {
              updateProgress(progress);
              updateBackgroundJob(accountId, job.id, {
                stage: progress.stage,
                processedItems: progress.completed || 0,
                totalItems: selectedItems.length,
                processedBytes: selectedItems.slice(0, progress.completed || 0).reduce((sum, item) => sum + Number(item.file_size || 0), 0),
              }).catch(() => {});
            },
            onCheckpoint: (checkpoint) => updateBackgroundJob(accountId, job.id, {
              stage: checkpoint.stage,
              checkpoint: { ...job.checkpoint, ...checkpoint },
              processedItems: checkpoint.processed || 0,
            }).catch(() => {}),
            buildResource: (item, contentHash, status) => ({
              ...buildImportedResource(item, contentHash, accountId, status, "portable-library"),
              portableIntelligence: manifestByHash.get(contentHash) || null,
            }),
            understand: (resource, pdfBytes, item, onDocumentProgress, signal) =>
              understandImportedResource(resource, pdfBytes, accountId, user, onDocumentProgress, signal),
          });
          importedCount = batch.imported;
          failedFiles.push(...batch.failures.map(({ item, error }) => `${item.name}: ${error.message || "could not be imported"}`));
          await completeBackgroundJob(accountId, job.id, {
            processedItems: selectedItems.length,
            processedBytes: selectedItems.reduce((sum, item) => sum + Number(item.file_size || 0), 0),
            checkpoint: { imported: batch.imported, duplicates: batch.duplicates, failed: batch.failed },
          });
          await refresh();
          setImportFeedback({
            type: "success",
            message: failedFiles.length ? `${importedCount} imported; ${failedFiles.length} failed.` : `${importedCount} document${importedCount === 1 ? "" : "s"} downloaded and imported successfully.`,
          });
          return;
        }
        job = await createBackgroundJob({
          accountId,
          type: "import",
          totalItems: selectedItems.length,
          totalBytes: selectedItems.reduce((sum, item) => sum + Number(item.size || 0), 0),
          checkpoint: { source: "legacy-cloud-share", itemIds: selectedItems.map((item) => item.id) },
        });
        const cloudSelected = selectedItems.filter((item) => item.type !== "google-drive");
        const driveSelected = selectedItems.filter((item) => item.type === "google-drive");
        const shareToken = importPayload.token || importPayload.items.shareToken;
        const shared = await importCloudShare(
          shareToken,
          cloudSelected.map((item) => item.cloudDocumentId || item.id),
          driveSelected.map((item) => item.driveFileId),
        );
        const sharedItems = (shared.items || []).map((item) => {
          const source = cloudSelected.find((candidate) => candidate.cloudDocumentId === item.document_id);
          return {
            ...item,
            id: item.id || item.document_id,
            name: item.display_name || source?.name || "document.pdf",
            mimeType: item.document?.mime_type || source?.mimeType || "application/pdf",
            type: source ? "rxct" : "google-drive",
            driveFileId: item.drive_file_id,
          };
        });
        const sharedDriveToken = driveSelected.length ? (driveToken || await requestDriveAccess()) : null;
        const batch = await importDocuments({
          accountId,
          items: sharedItems,
          signal: controller.signal,
          loadItem: async (item, signal) => {
            if (item.type === "google-drive") {
              return {
                ...item,
                file: await downloadDrivePdf({ id: item.driveFileId, name: item.name, mimeType: item.mimeType }, sharedDriveToken, signal),
              };
            }
            const opened = await openCloudResource(item.id);
            const response = await fetch(opened.url, { signal });
            if (!response.ok) throw new Error(`Could not download ${item.name}.`);
            const blob = await response.blob();
            return { ...item, file: new File([blob], item.name, { type: "application/pdf", lastModified: Date.now() }) };
          },
          onProgress: (progress) => {
            updateProgress(progress);
            updateBackgroundJob(accountId, job.id, {
              stage: progress.stage,
              processedItems: progress.completed || 0,
              totalItems: sharedItems.length,
            }).catch(() => {});
          },
          onCheckpoint: (checkpoint) => updateBackgroundJob(accountId, job.id, {
            stage: checkpoint.stage,
            checkpoint: { ...job.checkpoint, ...checkpoint },
            processedItems: checkpoint.processed || 0,
          }).catch(() => {}),
          buildResource: (item, contentHash, status) => buildImportedResource(item, contentHash, accountId, status, "shared-library"),
            understand: (resource, pdfBytes, item, onDocumentProgress, signal) =>
              understandImportedResource(resource, pdfBytes, accountId, user, onDocumentProgress, signal),
        });
        importedCount = batch.imported;
        failedFiles.push(...batch.failures.map(({ item, error }) => `${item.name}: ${error.message || "could not be imported"}`));
        unassignedResources.push(...batch.resources
          .filter((resource) => !getResourceSubject(resource) && resource.documentType !== "uncertain")
          .map((resource) => ({ resource, suggestedCourseId: resource.suggestions?.[0]?.subjectId || "" })));

        await completeBackgroundJob(accountId, job.id, {
          processedItems: importedCount,
          checkpoint: { imported: importedCount, failed: failedFiles.length },
        });

        await refresh();

        setImportFeedback({
          type: failedFiles.length ? "success" : "success",
          message: failedFiles.length
            ? `${importedCount} imported; ${failedFiles.length} failed.`
            : `${importedCount} document${importedCount === 1 ? "" : "s"} downloaded and imported successfully.`,
        });
        return;
      }

      const activeDriveToken = driveToken || await requestDriveAccess();
      job = await createBackgroundJob({
        accountId,
        type: "import",
        totalItems: selectedItems.length,
        totalBytes: selectedItems.reduce((sum, item) => sum + Number(item.size || 0), 0),
        checkpoint: { source: "google-drive", itemIds: selectedItems.map((item) => item.id) },
      });

      const batch = await importDocuments({
        accountId,
        items: selectedItems,
        signal: controller.signal,
        loadItem: async (item, signal) => ({
          ...item,
          file: await downloadDrivePdf(item, activeDriveToken, signal),
        }),
        onProgress: (progress) => {
          updateProgress(progress);
          updateBackgroundJob(accountId, job.id, {
            stage: progress.stage,
            processedItems: progress.completed || 0,
            totalItems: progress.total || selectedItems.length,
            processedBytes: progress.uploadedBytes || 0,
            estimatedRemainingSeconds: progress.etaSeconds ?? (() => {
              const processedBytes = progress.uploadedBytes || 0;
              const elapsed = Math.max(1, Date.now() - importStartedAt) / 1000;
              const speed = processedBytes / elapsed;
              const totalBytes = selectedItems.reduce((sum, item) => sum + Number(item.size || 0), 0);
              return speed ? Math.max(0, (totalBytes - processedBytes) / speed) : null;
            })(),
          }).catch(() => {});
        },
        onCheckpoint: (checkpoint) => updateBackgroundJob(accountId, job.id, {
          stage: checkpoint.stage,
          checkpoint: { ...job.checkpoint, ...checkpoint },
          processedItems: checkpoint.processed || 0,
        }).catch(() => {}),
        onDuplicate: async ({ item }, duplicate) => {
          await renameDuplicateResource(accountId, duplicate, item.name);
        },
        buildResource: (item, contentHash, status) => ({
          ...buildImportedResource(item, contentHash, accountId, status, "google-drive"),
          folderPath: item.folderPath || "",
        }),
          understand: (resource, pdfBytes, item, onDocumentProgress, signal) =>
            understandImportedResource(resource, pdfBytes, accountId, user, onDocumentProgress, signal),
      });

      importedCount = batch.imported;
      failedFiles.push(...batch.failures.map(({ item, error }) => `${item.name}: ${error.message || "could not be imported"}`));
      unassignedResources.push(...batch.resources
        .filter((resource) => !getResourceSubject(resource) && resource.documentType !== "uncertain")
        .map((resource) => ({ resource, suggestedCourseId: resource.suggestions?.[0]?.subjectId || "" })));

      await refresh();

      if (unassignedResources.length) {
        setPendingResources((current) => {
          if (!current.length) {
            setPendingCourseId(unassignedResources[0].suggestedCourseId);
          }
          return [...current, ...unassignedResources];
        });
      }

      if (controller.signal.aborted) {
        setImportFeedback({
          type: "success",
          message: `Import cancelled. ${importedCount} of ${selectedItems.length} selected documents completed.`,
        });
      } else if (failedFiles.length) {
        setImportFeedback({
          type: importedCount ? "success" : "error",
          message: `${importedCount} imported; ${failedFiles.length} failed. ${failedFiles.slice(0, 2).join("; ")}`,
        });
      } else {
        setImportFeedback({
          type: "success",
          message: `${importedCount} document${importedCount === 1 ? "" : "s"} imported from Google Drive.`,
        });
      }

      await completeBackgroundJob(accountId, job.id, {
        processedItems: selectedItems.length,
        processedBytes: selectedItems.reduce((sum, item) => sum + Number(item.size || 0), 0),
        checkpoint: { imported: importedCount, failed: failedFiles.length },
      });

      setDriveToken("");
    } catch (importError) {
      if (controller.signal.aborted || importError.name === "AbortError") {
        setImportFeedback({
          type: "success",
          message: `Import cancelled. ${importedCount} documents completed.`,
        });
      } else {
        setImportFeedback({
          type: "error",
          message: importError.message || "Could not import those documents.",
        });
      }
      if (job) await failBackgroundJob(accountId, job.id, importError).catch(() => {});
    } finally {
      if (importController.current === controller) importController.current = null;
      setBusyImport(false);
    }
  };

  const levelText = profileLevel > 0 ? `${profileLevel}L` : "";
  const levelLabel = [levelText, profile.semester]
    .filter(Boolean)
    .join(" · ");

  const openUpload = () => {
    if (!uploading) fileInput.current?.click();
  };

  return (
    <div className={styles.page}>
      {toast && (
        <div
          key={toast.id}
          className={`resourceToast resourceToast-${toast.type}${toastClosing ? " resourceToast-closing" : ""}`}
          onTouchStart={(event) => {
            toastTouchStart.current = {
              x: event.touches[0].clientX,
              y: event.touches[0].clientY,
            };
          }}
          onTouchEnd={(event) => {
            if (!toastTouchStart.current) return;
            const dx = event.changedTouches[0].clientX - toastTouchStart.current.x;
            const dy = event.changedTouches[0].clientY - toastTouchStart.current.y;
            toastTouchStart.current = null;
            if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.3) {
              dismissToast();
            }
          }}
          style={toastPosition ? {
            top: `${toastPosition.top}px`,
            left: "50%",
            right: "auto",
            "--toast-origin-x": `${toastPosition.originX}px`,
            "--toast-origin-y": `${toastPosition.originY}px`,
          } : undefined}
          role={toast.type === "error" ? "alert" : "status"}
        >
          <i className={`fa-solid ${
            toast.type === "error"
              ? "fa-triangle-exclamation"
              : toast.type === "progress"
                ? "fa-spinner fa-spin"
                : "fa-circle-check"
          }`} />
          <span>{toast.message}</span>
          <button type="button" onClick={dismissToast} aria-label="Dismiss notification">
            {!toastClosing && (
              <svg className="resourceToast-countdown" viewBox="0 0 27 27" aria-hidden="true">
                <circle className="resourceToast-countdown-track" cx="13.5" cy="13.5" r="11" />
                <circle className="resourceToast-countdown-progress" cx="13.5" cy="13.5" r="11" />
              </svg>
            )}
            <i className="fa-solid fa-xmark" />
          </button>
        </div>
      )}

      <section className={styles.hero}>
        <div className={styles.heroCopy}>
          <span className={styles.eyebrow}>YOUR STUDY LIBRARY</span>
          <h1>Keep the useful close.</h1>
          <p>Upload your course materials and RxCT will help keep them organized.</p>
          <div className={styles.heroActions}>
            <button className={styles.primaryAction} type="button" onClick={openUpload} disabled={uploading}>
              <i className="fa-solid fa-cloud-arrow-up" />
              {uploading ? "Saving documents…" : "Upload documents"}
            </button>
            {unorganizedResources.length > 0 && (
              <button
                className={styles.secondaryButton}
                type="button"
                onClick={() => runOrganization()}
                disabled={organizing || !resources.some((item) => !getResourceSubject(item) && item.assignmentStatus !== "skipped" && item.preparedIntelligence)}
              >
                <i className={organizing ? "fa-solid fa-spinner fa-spin" : "fa-solid fa-wand-magic-sparkles"} />
                {organizing ? "Organizing…" : `Organize library · ${unorganizedResources.length} waiting`}
              </button>
            )}
            <span>{preparationWaiting > 0 ? `Preparing ${preparationWaiting} in the background` : levelLabel || "Your course-aware archive"}</span>
          </div>
                    <input
            ref={fileInput}
            type="file"
            accept=".pdf,.docx,.pptx,.xlsx,.odt,.odp,.ods,.rtf,.txt,.md,.png,.jpg,.jpeg,.webp"
            multiple
            onChange={handleFile}
            hidden
          />
        </div>

        <div className={styles.heroAside}>
          <span className={styles.heroLabel}>
            <i className="fa-solid fa-book-open" /> SUGGESTIONS
          </span>
          {suggestedCourses.length ? suggestedCourses.map((course) => (
            <div className={styles.courseSuggestion} key={course.id}>
              <strong>{course.code}</strong>
              <small>{course.title}</small>
            </div>
          )) : (
            <p className={styles.noSuggestions}>
              Course suggestions will appear here.
            </p>
          )}
        </div>
      </section>

      <section className={styles.resumeSection}>
        <div>
          <span className={styles.sectionKicker}>LAST RESOURCE SESSION</span>
          <h2>Pick up where you left off</h2>
          {lastResource
            ? <p><i className="fa-solid fa-file-lines" /> {lastResource.name}</p>
            : <p>Your recent documents will appear here once you open a resource.</p>}
        </div>
        {lastResource && (
          <button className={styles.continueButton} type="button" onClick={() => openResource(lastResource)}>
            Open again <i className="fa-solid fa-arrow-right" />
          </button>
        )}
      </section>

      <section className={`${styles.libraryShell} libraryShellRoot`} aria-label="Your resource library">
        <div className={`${styles.libraryToolbar} libraryToolbarRoot`}>
          <div>
            <span className={styles.sectionKicker}>YOUR LIBRARY</span>
            <h2>Resources & documents</h2>
          </div>
          <label className={styles.search}>
            <i className="fa-solid fa-magnifying-glass" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search your library"
              aria-label="Search your library"
            />
          </label>
        </div>

        <div ref={tabsRef} className={`${styles.libraryTabs} libraryTabsRoot`} role="tablist" aria-label="Library organization">
          {[
            ["Organized", organizedResources.length],
            ["Unorganized", unorganizedResources.length],
            ["Past Questions", pastQuestionResources.length],
            ["All", resources.length],
            ["Coverage", null],
          ].map(([tab, count]) => (
            <button
              type="button"
              key={tab}
              className={activeTab === tab ? styles.activeTab : ""}
              onClick={() => {
                setActiveTab(tab);
                setActiveCourseId(null);
              }}
              role="tab"
              aria-selected={activeTab === tab}
            >
              {tab === "All" ? "All documents" : tab}
              {count !== null && <span>{count}</span>}
            </button>
          ))}
        </div>

        <div className={`${styles.libraryContent} libraryContentRoot`}>
          {activeTab === "Coverage" ? (
            <CourseCoverage
              courses={offeredCourses}
              resources={organizedResources}
              onOpen={openResource}
            />
          ) : activeTab === "Organized" && activeSubject ? (
            <CourseFolder
              key={`${accountId}:${activeSubject.id}`}
              accountId={accountId}
              course={{ id: activeSubject.id, code: "", title: activeSubject.name }}
              resources={courseResources}
              description=""
              onBack={() => setActiveCourseId(null)}
              onSaveDescription={() => {}}
              onOpen={openResource}
              onAssign={assignResource}
              onDelete={deleteResource}
            />
          ) : activeTab === "Organized" ? (
            LIBRARY_SUBJECTS.length ? (
              <div className="resourceCourseGrid">
                {LIBRARY_SUBJECTS.map((subject) => {
                  const count = organizedResources.filter((resource) => getResourceSubject(resource)?.id === subject.id).length;
                  if (!count) return null;
                  return (
                    <button type="button" className="resourceCourseTile" key={subject.id} onClick={() => setActiveCourseId(subject.id)}>
                      <span className="resourceFolderIcon"><i className="fa-regular fa-folder" /></span>
                      <span className="resourceCourseText"><strong>{subject.name}</strong></span>
                      <span className="resourceCourseCount">{count} {count === 1 ? "resource" : "resources"}</span>
                      <i className="fa-solid fa-chevron-right resourceCourseArrow" />
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className={styles.empty}><div className={styles.emptyIcon}><i className="fa-regular fa-folder-open" /></div><div><h3>No subjects yet</h3><p>Upload documents and RxCT will organize them by subject.</p></div></div>
            )
          ) : activeTab === "Unorganized" ? (
            <ResourceList
              resources={unorganizedResources}
              emptyTitle="Nothing needs organizing"
              emptyText="New documents that need a course decision will appear here."
              onOpen={openResource}
              onAssign={assignResource}
              onDelete={deleteResource}
              onReanalyse={reanalyseResource}
              reanalyzingIds={reanalyzingIds}
            />
          ) : activeTab === "Past Questions" ? (
            <ResourceList
              resources={pastQuestionResources}
              emptyTitle="No past questions yet"
              emptyText="Past-question PDFs will appear here independently of course organization."
              onOpen={openResource}
              onAssign={assignResource}
              onDelete={deleteResource}
            />
          ) : (
            <ResourceList
              resources={filteredResources}
              emptyTitle="Your library is ready"
              emptyText="Upload a PDF and RxCT will start arranging your study archive."
              onOpen={openResource}
              onAssign={assignResource}
              onDelete={deleteResource}
            />
          )}
        </div>
      </section>

      <div className={styles.libraryFooterActions}>
        <button className={styles.primaryAction} type="button" onClick={openUpload} disabled={uploading}>
          <i className="fa-solid fa-cloud-arrow-up" /> Upload documents
        </button>
        <button className={styles.toolButton} type="button" onClick={() => setImportOpen(true)}>
          <i className="fa-solid fa-file-import" /> Import library
        </button>
        <button className={styles.toolButton} type="button" onClick={startShare} disabled={!resources.length}>
          <i className="fa-solid fa-arrow-up-from-bracket" /> Export library
        </button>
      </div>

      <section className={styles.notesSection}>
        <div className={styles.notesHeading}>
          <div>
            <span className={styles.sectionKicker}>JOTTER</span>
            <h2>Notes you saved in context</h2>
          </div>
          <span className={styles.notesCount}>
            {noteCount(notes)} {noteCount(notes) === 1 ? "note" : "notes"}
          </span>
        </div>
        {Object.keys(notes || {}).length ? (
          <div className={styles.notesGrid}>
            {Object.values(notes).slice(0, 4).map((group) => (
              <article className={styles.noteCard} key={`${group.type}:${group.name}`}>
                <span><i className="fa-solid fa-pen" /> {group.type}</span>
                <h3>{group.name}</h3>
                <p>{group.entries?.[0]?.text}</p>
                <small>{group.entries?.[0]?.section || "Saved reference"}</small>
              </article>
            ))}
          </div>
        ) : (
          <div className={styles.notesEmpty}>
            <i className="fa-solid fa-pen" />
            <p>Notes from medicines and resources will collect here as you study.</p>
          </div>
        )}
      </section>

      <section className="resourceClearAllSection" aria-label="Library maintenance">
        <div>
          <strong>Clear all resources</strong>
          <p>Remove this account's resource entries from this device and cloud library.</p>
        </div>
        <button
          type="button"
          className="resourceClearAllTrigger"
          onClick={openClearAll}
          disabled={!resources.length || clearingAll}
        >
          Clear library
        </button>
      </section>

      {clearAllOpen && (
        <div className={styles.modalBackdrop}>
          <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="clear-all-resources-title">
            <div className={styles.modalHeader}>
              <div>
                <span className={styles.sectionKicker}>DESTRUCTIVE ACTION</span>
                <h2 id="clear-all-resources-title">Clear all resources?</h2>
              </div>
            </div>
            <p className={styles.modalIntro}>
              This will remove <strong>{resources.length} resource{resources.length === 1 ? "" : "s"}</strong> from your account's library and this device. This cannot be undone.
            </p>
            <p className="resourceClearAllNote">
              Original shared PDFs, other users' copies, shared access, Jotters and course descriptions will not be deleted.
            </p>
            <div className={styles.modalActions}>
              <button
                type="button"
                className="resourceDeleteAction"
                onClick={clearAllResources}
                disabled={clearCountdown > 0 || clearingAll}
              >
                {clearingAll ? "Clearing…" : clearCountdown > 0 ? `Wait ${clearCountdown}s` : "Clear all resources"}
              </button>
              <button
                type="button"
                className={styles.secondaryButton}
                onClick={() => { setClearAllOpen(false); setClearCountdown(3); }}
                disabled={clearingAll}
              >
                Cancel
              </button>
            </div>
          </section>
        </div>
      )}

      {consentOpen && (
        <div className={styles.modalBackdrop}>
          <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="visual-consent-title">
            <div className={styles.modalHeader}>
              <div><span className={styles.sectionKicker}>VISUAL DOCUMENT ANALYSIS</span><h2 id="visual-consent-title">Read scanned pages?</h2></div>
            </div>
            <p className={styles.modalIntro}>
              Some documents contain scans or photos instead of selectable text. With your permission, RxCT sends only up to two downscaled page images per document to Gemini for subject classification. Your original files remain on this device.
            </p>
            <div className={styles.modalActions}>
              <button type="button" className={styles.secondaryButton} onClick={() => {
                writeAccountStorage("rxct-visual-consent-prompted-v1", true, accountId);
                setConsentOpen(false);
                runOrganization({ skipVisual: true });
              }}>Not now</button>
              <button type="button" className={styles.primaryAction} onClick={() => {
                setGeminiConsent(accountId, true);
                writeAccountStorage("rxct-visual-consent-prompted-v1", true, accountId);
                setConsentOpen(false);
                runOrganization();
              }}>Allow and organize</button>
            </div>
          </section>
        </div>
      )}

      {pendingResource && (
        <CoursePrompt
          resource={pendingResource}
          selectedCourseId={pendingCourseId}
          setSelectedCourseId={setPendingCourseId}
          suggestions={pendingResource.suggestions || []}
          queueCount={pendingResources.length}
          assigningCourse={assigningCourse}
          onAssign={() => assignResource(pendingResource, pendingCourseId)}
          onSkip={skipCourseAssignment}
          onSkipAll={skipAllCourseAssignments}
        />
      )}


      {removeTarget && (
        <div className={styles.modalBackdrop}>
          <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="remove-resource-title">
            <div className={styles.modalHeader}>
              <div>
                <span className={styles.sectionKicker}>REMOVE DOCUMENT</span>
                <h2 id="remove-resource-title">Remove this document?</h2>
              </div>
            </div>
            <p className={styles.modalIntro}>
              <strong>{removeTarget.name}</strong> will be removed from this account's library. This cannot be undone.
            </p>
            <div className={styles.modalActions}>
              <button type="button" className="resourceDeleteAction" onClick={confirmDeleteResource}>Remove document</button>
              <button type="button" className={styles.secondaryButton} onClick={() => setRemoveTarget(null)}>Keep document</button>
            </div>
          </section>
        </div>
      )}

      {shareOpen && (
        <ShareDialog
          resources={resources}
          selection={shareSelection}
          setSelection={setShareSelection}
          link={shareLink}
          error={shareError}
          busy={busyExport && shareProgress?.stage !== "cancel-requested"}
          progress={shareProgress}
          onCreate={makeShare}
          onCopy={async () => {
            if (!shareLink || !navigator.clipboard?.writeText) {
              throw new Error("Clipboard access is unavailable.");
            }
            await navigator.clipboard.writeText(shareLink);
          }}
          onClose={() => {
            if (busyExport && shareProgress?.stage !== "cancel-requested") {
              exportController.current?.abort();
              setShareProgress({ stage: "cancel-requested", message: "Cancellation requested. Stopping queued uploads and cleaning up…" });
              return;
            }
            setShareOpen(false);
          }}
        />
      )}

      {portableOpen && (
        <PortableDialog
          resources={resources}
          selection={portableSelection}
          setSelection={setPortableSelection}
          link={portableLink}
          progress={portableProgress}
          error={portableError}
          busy={portableBusy}
          onCreate={createPortableBackup}
          onClose={() => {
            if (portableBusy) {
              portableController.current?.abort();
              return;
            }
            setPortableOpen(false);
          }}
        />
      )}

      {importOpen && (
        <ImportDialog
          payload={importPayload}
          source={importSource}
          setSource={(source) => {
            setImportSource(source);
            setImportPayload(null);
            setImportSelection([]);
            setImportFeedback(null);
            setDriveToken("");
            setImportUrl("");
          }}
          selection={importSelection}
          setSelection={setImportSelection}
          url={importUrl}
          setUrl={setImportUrl}
          busy={busyImport && importFeedback?.stage !== "cancel-requested"}
          loading={busyImportLoad && importFeedback?.stage !== "cancel-requested"}          feedback={importFeedback}
          onLoad={async () => {
            if (loadController.current) return;
            const controller = new AbortController();
            loadController.current = controller;
            setBusyImportLoad(true);
            setImportPayload(null);
            setImportSelection([]);
            setImportFeedback({
              type: "progress",
              message: importSource === "drive"
                ? "Connecting to Google Drive…"
                : "Loading shared library…",
            });

            try {
              let payload;

              if (importSource === "drive") {
                const token = await requestDriveAccess();
                if (controller.signal.aborted) return;
                setDriveToken(token);
                payload = await listDrivePdfs(importUrl, token, (progress) => {
                  setImportFeedback({
                    type: "progress",
                    ...progress,
                    message: progressLabel(progress),
                  });
                }, controller.signal);
              } else {
                const portableToken = getPortableTokenFromInput(importUrl);
                if (portableToken) {
                  const portable = await resolvePortableExport(portableToken);
                  payload = {
                    ...portable,
                    importType: "portable",
                    items: (portable.items || []).map((item) => ({
                      ...item,
                      id: item.content_hash,
                      name: item.display_name,
                      size: item.file_size,
                      mimeType: item.mime_type || "application/pdf",
                    })),
                  };
                } else {
                  const token = getShareTokenFromInput(importUrl);
                  payload = await resolveLibraryShare(token, (progress) => {
                    setImportFeedback({
                      type: "progress",
                      ...progress,
                      message: progressLabel(progress),
                    });
                  }, controller.signal);
                }
              }
              if (controller.signal.aborted) return;

              setImportPayload(payload);
              setImportSelection((payload.items || []).map((item) => item.id));
              setImportFeedback({
                type: "success",
                message: `${payload.items.length} document${payload.items.length === 1 ? "" : "s"} ready to import.`,
              });
            } catch (loadError) {
              if (!controller.signal.aborted) {
                setDriveToken("");
                setImportFeedback({
                  type: "error",
                  message: loadError.message || "That link could not be opened.",
                });
              }
            } finally {
              if (loadController.current === controller) loadController.current = null;
              setBusyImportLoad(false);
            }
          }}
          onImport={importSelected}
          onClose={() => {
            if (busyImport && importFeedback?.stage !== "cancel-requested") {
              importController.current?.abort();
              setImportFeedback({
                type: "progress",
                stage: "cancel-requested",
                message: "Cancellation requested. Stopping queued documents; finishing the active document safely…",
              });
              return;
            }
            if (busyImportLoad && importFeedback?.stage !== "cancel-requested") {
              loadController.current?.abort();
              setImportFeedback({
                type: "progress",
                stage: "cancel-requested",
                message: "Cancellation requested. Stopping the current Drive or link request…",
              });
              return;
            }
            setImportOpen(false);
            setDriveToken("");
          }}
        />
      )}
    </div>
  );
}

function ResourceList({ resources, emptyTitle, emptyText, onOpen, onAssign, onDelete, onReanalyse, reanalyzingIds = [] }) {
  if (!resources.length) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyIcon}><i className="fa-regular fa-folder-open" /></div>
        <div><h3>{emptyTitle}</h3><p>{emptyText}</p></div>
      </div>
    );
  }

  return (
    <div>
      {resources.map((resource) => (
        <ResourceCard
          key={`${resource.id}-${resource.courseId || "unassigned"}`}
          resource={resource}
          onOpen={onOpen}
          onAssign={onAssign}
          onDelete={onDelete}
          onReanalyse={onReanalyse}
          reanalyzing={reanalyzingIds.includes(resource.id)}
        />
      ))}
    </div>
  );
}

function CourseFolder({ accountId, course, resources, description, onBack, onSaveDescription, onOpen, onAssign, onDelete }) {
  const [draft, setDraft] = useState(description);
  const [tasks, setTasks] = useState(() => getStudyTasks(accountId, course.id));
  const [actionTaskId, setActionTaskId] = useState(null);
  const [editingTaskId, setEditingTaskId] = useState(null);
  const [editDraft, setEditDraft] = useState("");
  const [pendingDeleteTaskId, setPendingDeleteTaskId] = useState(null);
  const [taskMessage, setTaskMessage] = useState("");
  const holdTimer = useRef(null);

  const finishBrainTask = (taskId) => {
    try {
      setTasks(completeStudyTask(accountId, course.id, taskId));
    } catch (error) {
      console.error("Could not update reminder:", error);
    }
  };

  const removeBrainTask = () => {
    if (!pendingDeleteTaskId) return;
    try {
      setTasks(deleteStudyTask(accountId, course.id, pendingDeleteTaskId));
      setPendingDeleteTaskId(null);
      setActionTaskId(null);
      setTaskMessage("");
    } catch (error) {
      console.error("Could not delete reminder:", error);
      setTaskMessage(error.message || "Could not delete this reminder.");
    }
  };

  const editBrainTask = (task) => {
    setEditingTaskId(task.id);
    setEditDraft(task.sourceText || task.title);
    setActionTaskId(null);
  };

  const saveBrainEdit = (event, task) => {
    event.preventDefault();
    const text = editDraft.trim();
    if (!text) {
      setTaskMessage("Enter a reminder before saving.");
      return;
    }

    const interpreted = interpretStudyIntent(text);

    try {
      const updatedTask = {
        ...task,
        ...(interpreted || {}),
        id: task.id,
        title: interpreted?.title || text,
        sourceText: text,
        type: interpreted?.type || task.type,
        dueAt: interpreted?.dueAt || task.dueAt || "",
        completed: task.completed,
      };

      setTasks(saveStudyTask(accountId, course.id, updatedTask));
      setEditingTaskId(null);
      setEditDraft("");
      setActionTaskId(null);
    } catch (error) {
      console.error("Could not edit reminder:", error);
      setTaskMessage(error.message || "Could not save this reminder.");
    }
  };

  return (
    <section className="resourceCourseFolder">
      <button type="button" className="resourceBackButton" onClick={onBack}>
        <i className="fa-solid fa-arrow-left" /> All subjects
      </button>
      <div className="resourceFolderHeading">
        <span className="resourceFolderIcon"><i className="fa-regular fa-folder-open" /></span>
        <div><h3>{course.title}</h3></div>
        <span>{resources.length} {resources.length === 1 ? "resource" : "resources"}</span>
      </div>
      <section className="resourceUsefulPanel">
      <form
        className="resourceDescriptionForm"
        onSubmit={(event) => {
          event.preventDefault();
          onSaveDescription(course.id, draft);

          try {
            const interpreted = interpretStudyIntent(draft);
            if (interpreted) {
              setTasks([...saveStudyTask(accountId, course.id, interpreted)]);
            }
          } catch (error) {
            console.error("Could not interpret course information:", error);
          }
        }}
      >
        <label htmlFor={`course-description-${course.id}`}>Useful info <span>Optional · visible only in your library</span></label>
        <input
          id={`course-description-${course.id}`}
          value={draft}
          onChange={(event) => setDraft(event.target.value.slice(0, 160))}
          placeholder="Add a short reminder about this course"
          maxLength={160}
        />
        <button type="submit">Save</button>
      </form>
      {tasks.length > 0 && (
        <div className="resourceBrainTasks">
          {tasks.map((task) => (
            <div
              className={`resourceBrainTask${task.completed ? " isCompleted" : ""}`}
              key={task.id}
              onContextMenu={(event) => {
                event.preventDefault();
                setActionTaskId(task.id);
              }}
              onTouchStart={() => {
                holdTimer.current = setTimeout(() => setActionTaskId(task.id), 550);
              }}
              onTouchEnd={() => clearTimeout(holdTimer.current)}
              onTouchMove={() => clearTimeout(holdTimer.current)}
            >
              {editingTaskId === task.id ? (
                <form className="resourceBrainEdit" onSubmit={(event) => saveBrainEdit(event, task)}>
                  <input
                    value={editDraft}
                    onChange={(event) => setEditDraft(event.target.value)}
                    aria-label="Edit reminder"
                    maxLength={240}
                    autoFocus
                  />
                  <button type="submit">Save</button>
                  <button type="button" onClick={() => setEditingTaskId(null)}>Cancel</button>
                </form>
              ) : (
                <>
                  <button
                    type="button"
                    className="resourceBrainComplete"
                    onClick={() => finishBrainTask(task.id)}
                    disabled={task.completed}
                    aria-label={task.completed ? "Task completed" : "Mark task complete"}
                  >
                    <i className={`fa-solid ${task.completed ? "fa-check-circle" : "fa-circle"}`} />
                  </button>
                  <div className="resourceBrainTaskContent">
                    <strong>{task.title}</strong>
                    <span>
                      {task.type === "assessment" ? "Assessment" : task.type === "study" ? "Study task" : "Reminder"}
                      {task.dueAt && ` · Due ${new Date(`${task.dueAt}T00:00:00`).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}`}
                    </span>
                    {actionTaskId === task.id && (
                      <div className="resourceBrainActions">
                        <button type="button" onClick={() => editBrainTask(task)}>
                          <i className="fa-regular fa-pen-to-square" /> Edit
                        </button>
                        <button type="button" onClick={() => { setPendingDeleteTaskId(task.id); setActionTaskId(null); setTaskMessage(""); }}>
                          <i className="fa-regular fa-trash-can" /> Delete
                        </button>
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="resourceBrainMore"
                    onClick={() => setActionTaskId(actionTaskId === task.id ? null : task.id)}
                    aria-label="Reminder actions"
                    title="Reminder actions"
                  >
                    <i className="fa-solid fa-ellipsis-vertical" />
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      )}
        {taskMessage && (
          <p className="resourceTaskMessage" role="status">{taskMessage}</p>
        )}

        {pendingDeleteTaskId && (
          <div className="resourceConfirmBackdrop" onClick={() => setPendingDeleteTaskId(null)}>
            <div
              className="resourceConfirmDialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="resource-confirm-title"
              onClick={(event) => event.stopPropagation()}
            >
              <span className="resourceConfirmIcon"><i className="fa-regular fa-trash-can" /></span>
              <h4 id="resource-confirm-title">Delete this reminder?</h4>
              <p>This reminder will be permanently removed from this subject.</p>
              <div className="resourceConfirmActions">
                <button type="button" onClick={() => setPendingDeleteTaskId(null)}>Cancel</button>
                <button type="button" className="isDanger" onClick={removeBrainTask}>Delete reminder</button>
              </div>
            </div>
          </div>
        )}
      </section>
      <ResourceList
        resources={resources}
        emptyTitle="No documents in this subject yet"
        emptyText="Upload a document and RxCT will organize it under this subject."
        onOpen={onOpen}
        onAssign={onAssign}
        onDelete={onDelete}
      />
    </section>
  );
}

function CoursePrompt({ resource, selectedCourseId, setSelectedCourseId, suggestions, queueCount, assigningCourse, onAssign, onSkip, onSkipAll }) {
  return (
    <div className={styles.modalBackdrop}>
      <section className={`${styles.modal} resourceCoursePrompt`} role="dialog" aria-modal="true" aria-labelledby="course-prompt-title">
        <div className={styles.modalHeader}>
          <div>
            <span className={styles.sectionKicker}>LIBRARY ORGANIZATION · {queueCount} NEED REVIEW</span>
            <h2 id="course-prompt-title">Which subject is this about?</h2>
          </div>
          <span className="resourcePromptFile"><i className="fa-regular fa-file-pdf" /></span>
        </div>
        <p className={styles.modalIntro}>
          <strong>{resource.name}</strong> is safely saved. RxCT couldn't identify its subject confidently. Choose the closest subject; it doesn't have to be an official course title.
        </p>
        {suggestions.length > 0 && (
          <div className="resourceSuggestionList">
            <span>Possible subjects</span>
            {suggestions.slice(0, 3).map((suggestion) => {
              const subject = LIBRARY_SUBJECTS.find((item) => item.id === suggestion.subjectId);
              if (!subject) return null;
              return (
                <button type="button" key={subject.id} className={selectedCourseId === subject.id ? "selected" : ""} onClick={() => setSelectedCourseId(subject.id)}>
                  <span><strong>{subject.name}</strong></span>
                  <em>{formatConfidence(suggestion.score * 100)}</em>
                </button>
              );
            })}
          </div>
        )}
        <label className="resourceCourseSelectLabel" htmlFor="resource-course-select">Choose subject</label>
        <select id="resource-course-select" value={selectedCourseId} disabled={assigningCourse} onChange={(event) => setSelectedCourseId(event.target.value)}>
          <option value="">Select a subject…</option>
          {LIBRARY_SUBJECTS.map((subject) => <option value={subject.id} key={subject.id}>{subject.name}</option>)}
        </select>
        <div className={styles.modalActions}>
          <button type="button" className={styles.secondaryButton} onClick={onSkip}>Skip this</button>
          <button type="button" className={styles.secondaryButton} onClick={onSkipAll}>Skip all</button>
          <button type="button" className={styles.primaryAction} disabled={!selectedCourseId || assigningCourse} aria-busy={assigningCourse} onClick={onAssign}>
            {assigningCourse && <i className="fa-solid fa-spinner fa-spin" aria-hidden="true" />}
            {assigningCourse ? " Assigning…" : "Assign subject"}
          </button>
        </div>
      </section>
    </div>
  );
}

function CourseCoverage({ courses, resources, onOpen }) {
  const [expanded, setExpanded] = useState(null);
  const subjects = [...new Map(resources.map((resource) => getResourceSubject(resource)).filter(Boolean).map((subject) => [subject.id, subject])).values()].sort((a,b)=>a.name.localeCompare(b.name));
  return (
    <div className={styles.coverageList}>
      {subjects.length ? subjects.map((subject) => {
        const items = resources.filter((resource) => getResourceSubject(resource)?.id === subject.id);
        const isOpen = expanded === subject.id;
        return (
          <div className={styles.coverageCourse} key={subject.id}>
            <button type="button" className={styles.coverageRow} onClick={() => setExpanded(isOpen ? null : subject.id)}>
              <span className={items.length ? styles.coverageDotReady : styles.coverageDot} />
              <div><strong>{subject.name}</strong><span>Subject</span></div>
              <em>{items.length} document{items.length === 1 ? "" : "s"}</em>
              <i className={`fa-solid fa-chevron-${isOpen ? "up" : "down"}`} />
            </button>
            {isOpen && <div className={styles.coverageDocuments}>{items.map((resource) => <button type="button" key={resource.id} onClick={() => onOpen(resource)}><i className="fa-regular fa-file-pdf" /> {resource.name}</button>)}</div>}
          </div>
        );
      }) : <div className={styles.empty}><h3>No organized subjects yet</h3><p>Subjects appear here when documents are organized.</p></div>}
    </div>
  );
}

function ResourceCard({ resource, onOpen, onAssign, onDelete, onReanalyse, reanalyzing = false }) {
  const [subjectId, setSubjectId] = useState(resource.subjectId || getResourceSubject(resource)?.id || resource.suggestions?.[0]?.subjectId || "");
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const [subjectSearch, setSubjectSearch] = useState("");
  const assignmentRef = useRef(null);
  useEffect(() => {
    if (!assignmentOpen) return;
    const handleOutsideTap = (event) => {
      if (!assignmentRef.current?.contains(event.target)) setAssignmentOpen(false);
    };
    document.addEventListener("pointerdown", handleOutsideTap);
    return () => document.removeEventListener("pointerdown", handleOutsideTap);
  }, [assignmentOpen]);

  const suggestions = resource.suggestions || [];
  const normalizedSearch = subjectSearch.trim().toLowerCase();
  const matchesSubject = (subject) => subject.name.toLowerCase().includes(normalizedSearch);
  const suggestedSubjects = suggestions
    .map((suggestion) => LIBRARY_SUBJECTS.find((subject) => subject.id === suggestion.subjectId))
    .filter((subject, index, list) => subject && matchesSubject(subject) && list.findIndex((item) => item?.id === subject.id) === index);
  const suggestedIds = new Set(suggestedSubjects.map((subject) => subject.id));
  const otherSubjects = LIBRARY_SUBJECTS.filter((subject) => !suggestedIds.has(subject.id) && matchesSubject(subject));
  const selectedSubject = LIBRARY_SUBJECTS.find((subject) => subject.id === subjectId);
  const currentSubject = getResourceSubject(resource);
  const hasDriveSource = Boolean(resource.driveUrl);
  const hasOpenSource = Boolean(resource.blob || resource.cloudItemId || hasDriveSource);

  return (
    <article className={styles.resourceCard}>
      <span className={`${styles.resourceIcon} ${currentSubject ? styles.green : styles.orange}`}>
        <i className="fa-solid fa-file-pdf" />
      </span>
      <div className={styles.cardBody}>
        <div className={styles.cardTop}>
          <span className={styles.fileType}>{String(resource.name || "").split(".").pop()?.toUpperCase()} · {resource.pageCount || "?"} pages</span>
          <span className={styles.cardUpdated}>
            <i className={`fa-solid ${hasDriveSource || resource.cloudItemId ? "fa-cloud" : "fa-hard-drive"}`} />
            {hasDriveSource ? "Google Drive" : resource.cloudItemId ? "Cloud saved" : "Local only"}
          </span>
        </div>
        <h4>{resource.name}</h4>
        <p>
          {resource.documentType === "past-question"
            ? <><i className="fa-solid fa-clipboard-question" /> Past Questions{currentSubject ? ` · ${currentSubject.name}` : ""}</>
            : currentSubject
              ? <><i className="fa-solid fa-layer-group" /> {currentSubject.name}</>
              : "Needs a subject assignment"}
        </p>
        {resource.processingError && <small className={styles.cardUpdated} role="status">Analysis needs retry: {resource.processingError}</small>}
        <div className={styles.cardActions}>
          {onReanalyse && resource.blob && (
            <button className={styles.openButton} type="button" disabled={reanalyzing} onClick={() => onReanalyse(resource)}>
              <i className={`fa-solid ${reanalyzing ? "fa-spinner fa-spin" : "fa-rotate"}`} />
              {reanalyzing ? "Analysing…" : "Retry analysis"}
            </button>
          )}
          <button className={styles.openButton} type="button" disabled={!hasOpenSource} onClick={() => onOpen(resource)}>
            <i className="fa-solid fa-file-arrow-up" /> {hasOpenSource ? "Open document" : "Source unavailable"}
          </button>
          <button className={styles.deleteButton} type="button" onClick={() => onDelete(resource)}>
            <i className="fa-solid fa-trash" /> Remove
          </button>
        </div>
        <div className={styles.assignment} ref={assignmentRef}>
            <button className={styles.assignmentTrigger} type="button" aria-expanded={assignmentOpen} onClick={() => { setSubjectSearch(""); setAssignmentOpen(true); }}>
              <span>{currentSubject ? "Change subject" : "Assign a subject"}</span>
              <i className="fa-solid fa-chevron-down" aria-hidden="true" />
            </button>
            {assignmentOpen && (
              <div className={`${styles.modalBackdrop} ${styles.courseAssignmentBackdrop}`} onClick={(event) => { if (event.target === event.currentTarget) setAssignmentOpen(false); }}>
                <section className={`${styles.modal} ${styles.courseAssignmentModal}`} role="dialog" aria-modal="true" aria-labelledby={`subject-assignment-title-${resource.id}`}>
                  <div className={styles.modalHeader}>
                    <div><span className={styles.sectionKicker}>RESOURCE ORGANIZATION</span><h2 id={`subject-assignment-title-${resource.id}`}>{currentSubject ? "Change subject" : "Assign a subject"}</h2></div>
                    <button type="button" className={styles.closeButton} onClick={() => setAssignmentOpen(false)} aria-label="Close subject picker"><i className="fa-solid fa-xmark" /></button>
                  </div>
                  <p className={styles.modalIntro}>Choose the subject for <strong>{resource.name}</strong>.</p>
                  <div className={styles.coursePicker}>
                    <label className={styles.coursePickerSearch}>
                      <i className="fa-solid fa-magnifying-glass" />
                      <input type="search" value={subjectSearch} onChange={(event) => setSubjectSearch(event.target.value)} placeholder="Search subjects" aria-label={`Search subjects for ${resource.name}`} />
                    </label>
                    <div className={styles.coursePickerList}>
                      {suggestedSubjects.length > 0 && (
                        <div className={styles.coursePickerGroup}>
                          <span className={styles.coursePickerHeading}>Suggested for this document</span>
                          {suggestedSubjects.map((subject) => {
                            const suggestion = suggestions.find((item) => item.subjectId === subject.id);
                            return <button type="button" key={`suggested-${subject.id}`} className={`${styles.coursePickerOption} ${subjectId === subject.id ? styles.coursePickerSelected : ""}`} aria-pressed={subjectId === subject.id} onClick={() => setSubjectId(subject.id)}>
                              <span><strong>{subject.name}</strong></span>
                              <span className={styles.coursePickerMeta}>{suggestion?.score != null && <small>{formatConfidence(suggestion.score * 100)} match</small>}{subjectId === subject.id && <i className="fa-solid fa-check" />}</span>
                            </button>;
                          })}
                        </div>
                      )}
                      <div className={styles.coursePickerGroup}>
                        <span className={styles.coursePickerHeading}>{suggestedSubjects.length ? "Other subjects" : "All subjects"}</span>
                        {otherSubjects.map((subject) => <button type="button" key={subject.id} className={`${styles.coursePickerOption} ${subjectId === subject.id ? styles.coursePickerSelected : ""}`} aria-pressed={subjectId === subject.id} onClick={() => setSubjectId(subject.id)}>
                          <span><strong>{subject.name}</strong></span>{subjectId === subject.id && <i className="fa-solid fa-check" />}
                        </button>)}
                        {!suggestedSubjects.length && !otherSubjects.length && <p className={styles.coursePickerEmpty}>No matching subjects found.</p>}
                      </div>
                    </div>
                    <div className={styles.coursePickerFooter}>
                      <span>{selectedSubject ? `${selectedSubject.name} selected` : "Choose a subject"}</span>
                      <button className={styles.assignButton} type="button" disabled={!subjectId || subjectId === currentSubject?.id} onClick={() => { onAssign(resource, subjectId); setAssignmentOpen(false); setSubjectSearch(""); }}>
                        {currentSubject ? "Save" : "Assign"}
                      </button>
                    </div>
                  </div>
                </section>
              </div>
            )}
        </div>
      </div>
    </article>
  );
}

function PortableDialog({ resources, selection, setSelection, link, progress, error, busy, onCreate, onClose }) {
  const allSelected = resources.length > 0 && resources.every((resource) => selection.includes(resource.id));
  const selectedBytes = resources
    .filter((resource) => selection.includes(resource.id) && resource.blob)
    .reduce((sum, resource) => sum + resource.blob.size, 0);
  const toggle = (id) => setSelection((current) => current.includes(id)
    ? current.filter((item) => item !== id)
    : [...current, id]);
  return (
    <div className={styles.modalBackdrop}>
      <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="portable-title">
        <div className={styles.modalHeader}>
          <div><span className={styles.sectionKicker}>EXPORT LIBRARY</span><h2 id="portable-title">Export selected documents</h2></div>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close"><i className="fa-solid fa-xmark" /></button>
        </div>
        <p className={styles.modalIntro}>Share selected PDFs with their available document metadata. Export links expire after seven days of inactivity.</p>
        {error && <div className="shareError" role="alert"><strong>Export unavailable</strong><p>{error}</p></div>}
        {progress && (
          <div className={styles.modalFeedback} role="status">
            <span>{progress.name ? `${progress.stage === "downloading" ? "Importing" : "Uploading"} ${progress.name}` : progressLabel(progress, "export")}</span>
            {progress.totalBytes > 0 && (
              <small>{formatBytes(progress.uploadedBytes || 0)} of {formatBytes(progress.totalBytes)}
                {progress.speedBytesPerSecond ? ` · ${formatBytes(progress.speedBytesPerSecond)}/s` : ""}
                {progress.etaSeconds ? ` · about ${Math.ceil(progress.etaSeconds)}s left` : ""}
              </small>
            )}
            {progress.total > 0 && <progress value={progress.completed || 0} max={progress.total} aria-label="Export or import progress" style={{ display: "block", width: "100%", marginTop: 9 }} />}
          </div>
        )}
        <div className={styles.selectionActions}>
          <span>{selection.filter((id) => resources.some((resource) => resource.id === id)).length} selected · {formatBytes(selectedBytes)}</span>
          <label className="selectAllCheckbox">
            <input type="checkbox" checked={allSelected} disabled={busy} onChange={(event) => setSelection(event.target.checked ? resources.map((resource) => resource.id) : [])} />
            <span>Select all</span>
          </label>
        </div>
        <div className={styles.modalList}>
          {resources.map((resource) => (
            <label key={resource.id}>
              <input type="checkbox" checked={selection.includes(resource.id)} disabled={!resource.blob || busy} onChange={() => toggle(resource.id)} />
              <span>{resource.name}</span>
              <small>{resource.blob ? `${Math.round((resource.blob.size || 0) / 1024)} KB` : "PDF unavailable"}</small>
            </label>
          ))}
        </div>
        {link && <div className={styles.shareResult}><input readOnly value={link} aria-label="Export share link" /></div>}
        <div className={styles.modalActions}>
          <button type="button" className={styles.secondaryButton} onClick={onClose}>{busy ? "Cancel" : "Close"}</button>
          <button type="button" className={styles.primaryAction} disabled={!selection.some((id) => resources.find((resource) => resource.id === id)?.blob) || busy} onClick={onCreate}>{busy ? "Creating…" : `Create package (${selection.length})`}</button>
        </div>
      </section>
    </div>
  );
}

function ShareDialog({ resources, selection, setSelection, link, error, busy, progress, onCreate, onCopy, onClose }) {
  const [copied, setCopied] = useState(false);

  const copyLink = async () => {
    try {
      await onCopy();
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const toggle = (id) => setSelection((current) =>
    current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
  );
    const orderedResources = [...resources].sort(
    (a, b) =>
      Number(selection.includes(b.id)) -
      Number(selection.includes(a.id))
  );
  const groups = [...new Map(resources.map((resource) => [
    resource.courseId || "unorganized",
    resource.course?.code || "Unorganized",
  ]))];

  const sameSelection = (ids) =>
    ids.length === selection.length && ids.every((id) => selection.includes(id));

  const scopeValue = sameSelection(resources.map((resource) => resource.id))
    ? "all"
    : groups.find(([id]) =>
        sameSelection(resources
          .filter((resource) => (resource.courseId || "unorganized") === id)
          .map((resource) => resource.id))
      )?.[0] || "custom";

  return (
    <div className={styles.modalBackdrop}>
      <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="share-title">
        <div className={styles.modalHeader}>
          <div><span className={styles.sectionKicker}>EXPORT LIBRARY</span><h2 id="share-title">Create a temporary link</h2></div>
          <div className="modalHeaderActions">
            {link && <button type="button" className={`copyIconButton${copied ? " isCopied" : ""}`} onClick={copyLink} aria-label={copied ? "Link copied" : "Copy library link"}><i className={copied ? "fa-solid fa-check" : "fa-regular fa-copy"} /></button>}
            <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close"><i className="fa-solid fa-xmark" /></button>
          </div>
        </div>
        <p className={styles.modalIntro}>RxCT documents use temporary library links. Google Drive documents share their original Drive link; access follows Google Drive permissions.</p>
        {error && <div className="shareError" role="alert"><strong>Export could not be created</strong><p>{error}</p></div>}
        {progress && (
          <div className={styles.modalFeedback} role="status">
            {busy && <i className="fa-solid fa-spinner fa-spin" />}
            <span>{typeof progress === "string" ? progress : progressLabel(progress, "export")}</span>
            {progress.total > 0 && (
              <progress
                value={progress.completed || 0}
                max={progress.total}
                aria-label="Export progress"
                style={{ display: "block", width: "100%", marginTop: 9 }}
              />
            )}
          </div>
        )}
        <select
          className={styles.scopeSelect}
          aria-label="Export scope"
          value={scopeValue}
          onChange={(event) => {
            const scope = event.target.value;
            if (scope === "custom") return;

            setSelection(scope === "all"
              ? resources.map((resource) => resource.id)
              : resources.filter((resource) => (resource.courseId || "unorganized") === scope).map((resource) => resource.id));
          }}
        >
          <option value="all">Whole library</option>
          {groups.map(([id, label]) => <option value={id} key={id}>Course library · {label}</option>)}
          <option value="custom">Custom selection</option>
        </select>
        <div className={styles.modalList}>
         {orderedResources.map((resource) => (
            <label key={resource.id}>
              <input type="checkbox" checked={selection.includes(resource.id)} onChange={() => toggle(resource.id)} />
              <span>{resource.name}</span>
              <small>{resource.course?.code || "Unorganized"}</small>
            </label>
          ))}
        </div>
        {link && <div className={styles.shareResult}><input readOnly value={link} aria-label="Library share link" /><button type="button" className="copyTextButton" onClick={copyLink}>{copied ? "Copied ✓" : "Copy link"}</button></div>}
        <div className={styles.modalActions}>
          <button type="button" className={styles.secondaryButton} onClick={onClose}>{busy ? "Cancel export" : "Close"}</button>
          <button type="button" className={styles.primaryAction} disabled={!selection.length || busy} onClick={onCreate}>
            {busy ? "Creating…" : link ? "Create again" : `Export ${selection.length} document${selection.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </section>
    </div>
  );
}

function getPortableTokenFromInput(value) {
  const input = String(value || "").trim();
  try {
    const url = new URL(input);
    return url.searchParams.get("export") || url.searchParams.get("backup") || "";
  } catch {
    return "";
  }
}

function getShareTokenFromInput(value) {
  const input = value.trim();

  try {
    const url = new URL(input);
    const segments = url.pathname.split("/").filter(Boolean);
    const importIndex = segments.indexOf("import");

    if (importIndex !== -1 && segments[importIndex + 1]) {
      return segments[importIndex + 1];
    }

    return url.searchParams.get("import") || input;
  } catch {
    const segments = input.split("/").filter(Boolean);
    const importIndex = segments.indexOf("import");

    return importIndex !== -1 && segments[importIndex + 1]
      ? segments[importIndex + 1]
      : input;
  }
}

function ImportDialog({ payload, source, setSource, selection, setSelection, url, setUrl, busy, loading, feedback, onLoad, onImport, onClose }) {
  const items = payload?.items || [];
  const allSelected = items.length > 0 && items.every((item) => selection.includes(item.id));
  const toggle = (id) => setSelection((current) =>
    current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
  );

  return (
    <div className={styles.modalBackdrop}>
      <section className={styles.modal} role="dialog" aria-modal="true" aria-labelledby="import-title">
        <div className={styles.modalHeader}>
          <div><span className={styles.sectionKicker}>IMPORT LIBRARY</span><h2 id="import-title">Bring in selected documents</h2></div>
          <button type="button" className={styles.closeButton} onClick={onClose} aria-label="Close"><i className="fa-solid fa-xmark" /></button>
        </div>
        <div className={styles.importUrl}>
          <button type="button" className={source === "rxct" ? styles.primaryAction : styles.secondaryButton} disabled={busy || loading} onClick={() => setSource("rxct")}>RxCT link</button>
          <button type="button" className={source === "drive" ? styles.primaryAction : styles.secondaryButton} disabled={busy || loading} onClick={() => setSource("drive")}>Google Drive</button>
        </div>
        <p className={styles.modalIntro}>
          {source === "drive"
            ? "Paste a Google Drive PDF, file, or folder link. Sign in to Google when prompted."
            : "Paste an RxCT library link. Select the documents you want to import."}
        </p>
        <div className={styles.importUrl}>
          <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder={source === "drive" ? "Paste Google Drive link" : "Paste library link"} aria-label={source === "drive" ? "Google Drive link" : "Library link"} />
          <button type="button" className={styles.secondaryButton} disabled={!url.trim() || busy || loading} onClick={onLoad}>{loading ? "Loading…" : "Load"}</button>
        </div>
        {items.length > 0 && (
          <div className={styles.selectionActions}>
            <span>{selection.length} of {items.length} selected</span>
            <label className="selectAllCheckbox">
              <input
                type="checkbox"
                checked={allSelected}
                disabled={busy}
                onChange={(event) => setSelection(
                  event.target.checked ? items.map((item) => item.id) : []
                )}
              />
              <span>Select all</span>
            </label>
          </div>
        )}
        {items.length > 0 && (
          <div className={styles.modalList}>
            {items.map((item) => (
              <label key={item.id}>
                <input type="checkbox" checked={selection.includes(item.id)} onChange={() => toggle(item.id)} />
                <span>{item.name}</span>
                <small>{item.course?.code || (source === "drive" ? "Google Drive" : "Unorganized")}</small>
              </label>
            ))}
          </div>
        )}
        {feedback && (
          <div
            className={`${styles.modalFeedback} ${styles[`modalFeedback${feedback.type.charAt(0).toUpperCase()}${feedback.type.slice(1)}`] || ""}`}
            role={feedback.type === "error" ? "alert" : "status"}
          >
            {feedback.type === "progress" && <i className="fa-solid fa-spinner fa-spin" />}
            {feedback.type === "success" && <i className="fa-solid fa-circle-check" />}
            {feedback.type === "error" && <i className="fa-solid fa-triangle-exclamation" />}
            <span>{feedback.message}</span>
            {feedback.total > 0 && (
              <progress
                value={feedback.completed || 0}
                max={feedback.total}
                aria-label="Import progress"
                style={{ display: "block", width: "100%", marginTop: 9 }}
              />
            )}
          </div>
        )}
        <div className={styles.modalActions}>
          <button type="button" className={styles.secondaryButton} onClick={onClose}>{busy ? "Cancel import" : loading ? "Cancel loading" : "Close"}</button>
          <button type="button" className={styles.primaryAction} disabled={!items.length || !selection.length || busy || loading} onClick={onImport}>
            {busy ? "Importing…" : `Import ${selection.length} document${selection.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </section>
    </div>
  );
}

export default Resources;

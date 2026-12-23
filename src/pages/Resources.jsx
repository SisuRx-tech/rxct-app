import { Component, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOutletContext } from "react-router-dom";
import { useAuth } from "../context/useAuth";
import { getSelectedCourses } from "../services/courseSelection";
import { readAccountStorage, writeAccountStorage } from "../services/accountStorage";
import {
  getCoursesForProfile,
  OAU_PHARMD_COURSES,
  OAU_PHARMACY_COURSES,
  OAU_BPHARM_COURSES,
} from "../data/oauPharmdCourses";
import { RXCT_SUBJECTS } from "../data/rxctSubjects.js";
import {
  hashPdfContent,
  getResources,
  recoverProcessingResources,
  removeResource,
  saveResource,
} from "../services/resourceLibrary";
import { importDocuments } from "../services/documentImport";
import { organizeLibrary } from "../services/libraryOrganizer";
import { getLibrarySectionOrder } from "../services/librarySections.js";
import { startImportTrace, logImportEvent, logImportFailure, endImportTrace, setImportDiagnosticDeliveryEnabled } from "../services/importDiagnostics";
import {
  getDocumentMimeType,
  isSupportedDocumentFile,
} from "../services/documentExtraction";
import {
  cancelBackgroundJob,
  completeBackgroundJob,
  createBackgroundJob,
  failBackgroundJob,
  getBackgroundJobs,
  updateBackgroundJob,
  pauseBackgroundJob,
} from "../services/backgroundJobs";
import {
  formatConfidence,
} from "../services/courseRecognition";
import { getAllNotes } from "../services/notes";
import { normalizeUserProfile } from "../services/userProfile";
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
import { setGeminiConsent } from "../services/geminiIntelligence";
import { DOCUMENT_PIPELINE_STAGES, isPipelineWorkItem } from "../services/documentPipeline.js";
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
  if (stage === "visual-preparing") return `Reading document pages · ${count}`;
  if (stage === "visual-analysis") return `Reading document pages · ${count}`;
  if (stage === "ocr" || stage === "ocr-loading") return "Reading document…";
  if (stage === "resolving") return "Checking the shared library link…";
  if (stage === "manifest") return "Reading the shared library list…";
  if (stage === "complete") return "Transfer complete.";
  if (stage === "file") return name ? `Processing: ${name}` : progress.message || "Processing document…";
  return progress.message || (mode === "export" ? "Building export…" : "Loading import…");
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

// The assignment picker must use the canonical subject catalogue, not the
// older course-prefix projection. Prefixes collapse Histology/Neuroanatomy
// into Anatomy and omit subjects that have no matching PharmD prefix.
const LIBRARY_SUBJECTS = RXCT_SUBJECTS
  .map(({ id, name }) => ({ id, name }))
  .sort((a, b) => a.name.localeCompare(b.name));

function getResourceSubject(resource) {
  if (resource?.subjectId && resource?.subject) return { id: resource.subjectId, name: resource.subject };
  const legacyCourse = resource?.course || OAU_PHARMACY_COURSES.find((course) => course.id === resource?.courseId);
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


class ResourceErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error) { console.error("Resources section failed safely:", error); }
  render() {
    if (this.state.failed) return <div role="alert" className="resourceErrorFallback">{this.props.message || "This section could not be displayed. Your saved documents are safe."}</div>;
    return this.props.children;
  }
}

function Resources() {
  const { user } = useAuth();
  const { setUploadStatus } = useOutletContext();
  const fileInput = useRef(null);
  const [resources, setResources] = useState([]);
  const [activeTab, setActiveTab] = useState(null);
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
  const [organizeSummary, setOrganizeSummary] = useState(null);
  const [pausedOrganizeJob, setPausedOrganizeJob] = useState(null);
  const organizeAbortController = useRef(null);
  const organizeJobRef = useRef(null);
  const organizeResumeOnVisible = useRef(false);
  const pausedOrganizeJobIdRef = useRef(null);
  const wakeLockRef = useRef(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [pendingResources, setPendingResources] = useState([]);
  const [pendingCourseId, setPendingCourseId] = useState("");
  const [assigningCourse, setAssigningCourse] = useState(false);
  const [removeTarget, setRemoveTarget] = useState(null);
  const [clearAllOpen, setClearAllOpen] = useState(false);
  const [clearCountdown, setClearCountdown] = useState(3);
  const [clearingAll, setClearingAll] = useState(false);
  const pendingResource = pendingResources[0]?.resource || null;
  const [notes] = useState(getAllNotes);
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
  const profileProgramme = profile.programme === "BPharm" ? "BPharm" : "PharmD";
  const profileLevel = Number(
    String(profile.part || profile.level || "").match(/\d+/)?.[0],
  ) || null;
  const profileSemester = /first|harmattan/i.test(profile.semester || "")
    ? "harmattan"
    : /second|rain/i.test(profile.semester || "")
      ? "rain"
      : "";

  const profileCourses = useMemo(() => getCoursesForProfile({
    programme: profileProgramme,
    level: profileLevel,
    semester: profileSemester,
  }), [profileProgramme, profileLevel, profileSemester]);

  const profileCatalogue = profileProgramme === "BPharm" ? OAU_BPHARM_COURSES : OAU_PHARMD_COURSES;

  const selectedCourses = useMemo(
    () => accountId ? getSelectedCourses(profileCatalogue, accountId) : [],
    [accountId, profileCatalogue],
  );

  const offeredCourses = useMemo(
    () => selectedCourses.length ? selectedCourses : profileCourses,
    [profileCourses, selectedCourses],
  );
  const currentCurriculumIds = useMemo(
    () => new Set(offeredCourses.map((course) => course.id)),
    [offeredCourses],
  );
  const profileLibrarySubjects = useMemo(() => {
    const subjects = RXCT_SUBJECTS
      .filter((subject) => subject.curriculumCourses?.some((course) => currentCurriculumIds.has(course.id)))
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return subjects.length ? subjects : LIBRARY_SUBJECTS;
  }, [currentCurriculumIds]);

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



  // Declare this callback before runOrganization; the latter closes over it.
  const mergeLibraryResourceUpdates = useCallback((updates = []) => {
    const list = (Array.isArray(updates) ? updates : [updates]).filter(Boolean).filter(isLibraryVisibleResource);
    if (!list.length) return;
    setResources((current) => {
      const byId = new Map(list.map((resource) => [resource.id, resource]));
      const existingIds = new Set(current.map((resource) => resource.id));
      return [
        ...current.map((resource) => byId.get(resource.id) || resource),
        ...list.filter((resource) => !existingIds.has(resource.id)),
      ];
    });
  }, []);

  const runOrganization = useCallback(async ({ resumeJobId = null, skipVisual = false } = {}) => {
    if (!accountId || organizing) return;
    const controller = new AbortController();
    organizeAbortController.current = controller;
    if (resumeJobId) pausedOrganizeJobIdRef.current = resumeJobId;
    // Resume only after an actual visibility/pagehide pause, never after normal completion.
    organizeResumeOnVisible.current = false;
    setOrganizing(true);
    setOrganizeSummary(null);
    setPausedOrganizeJob(null);
    try {
      if (navigator.wakeLock?.request && document.visibilityState === "visible") {
        wakeLockRef.current = await navigator.wakeLock.request("screen").catch(() => null);
      }
      const result = await organizeLibrary({
        accountId,
        profile: {
          programme: profileProgramme,
          level: profileLevel,
          semester: profileSemester,
          selectedCourseIds: selectedCourses.map((course) => course.id),
        },
        resumeJobId,
        onJob: (job) => { organizeJobRef.current = job.id; },
        signal: controller.signal,
        onProgress: setOrganizeProgress,
        // Organization writes a private staged snapshot. Do not merge each
        // result into the visible library; publish only after the run fully
        // completes or expose the existing stable state while paused.
        onResource: () => {},
        // A previous "Not now" choice must not permanently strand queued
        // scanned documents. A later Organize click should be able to ask for
        // visual-analysis consent again and finish the pending library.
        skipVisual,
      });
      if (result.consentRequired) {
        setConsentOpen(true);
        organizeResumeOnVisible.current = false;
        return;
      }
      // The organizer keeps staged results private while it is actively
      // running. Once it returns paused/queued, it has published a paused
      // snapshot and the student may inspect the resolved and waiting items.
      if (result.busy || (!result.busy && !result.queuedIds?.length)) {
        const updated = await getResources(accountId);
        setResources(updated.filter(isLibraryVisibleResource));
      }
      // Every unresolved organization result still needs a student decision.
      const unresolved = (result.uncertain || []).map((resource) => ({
        resource,
        suggestedCourseId: resource.suggestions?.[0]?.subjectId || "",
      }));
      // The organizer returns unresolved documents for a deliberate student
      // decision. Keep them in a real queue; without this assignment modal,
      // organizing looked like a no-op even though classification had run.
      setPendingResources(unresolved);
      setPendingCourseId(unresolved[0]?.suggestedCourseId || "");
      setOrganizeSummary({
        organized: Number(result.organized) || 0,
        needsMoreEvidence: unresolved.length,
        uncertain: unresolved,
        waiting: Number(result.waiting) || 0,
        stats: result.stats || null,
        busy: result.busy === true,
        jobId: result.jobId,
      });
      notify("success", `${Number(result.organized) || 0} organized · ${unresolved.length} still need stronger evidence`);
      if (result.busy) {
        const jobs = await getBackgroundJobs(accountId).catch(() => []);
        const paused = jobs.find((job) => job.type === "organize" && job.id === result.jobId);
        if (paused) {
          setPausedOrganizeJob({ ...paused, status: "paused" });
          pausedOrganizeJobIdRef.current = paused.id;
        }
      } else {
        setPausedOrganizeJob(null);
        pausedOrganizeJobIdRef.current = null;
      }
    } catch (error) {
      if (error?.name === "AbortError" || controller.signal.aborted) {
        const jobs = await getBackgroundJobs(accountId).catch(() => []);
        const job = jobs.find((item) => item.type === "organize" && item.id === (resumeJobId || organizeJobRef.current));
        if (job) {
          await pauseBackgroundJob(accountId, job.id).catch(() => {});
          setPausedOrganizeJob({ ...job, status: "paused" });
        }
      } else {
        console.error("Library organization failed:", error);
        notify("error", error?.message || "Organization could not finish. Your documents are still in your library.");
      }
    } finally {
      organizeAbortController.current = null;
      organizeJobRef.current = null;
      const shouldResume = organizeResumeOnVisible.current && document.visibilityState === "visible";
      organizeResumeOnVisible.current = false;
      try { await wakeLockRef.current?.release?.(); } catch { /* ignore */ }
      wakeLockRef.current = null;
      setOrganizing(false);
      if (shouldResume) globalThis.setTimeout?.(() => runOrganization({ resumeJobId: pausedOrganizeJob?.id || resumeJobId || null }), 0);
    }
  }, [accountId, organizing, notify, profileProgramme, profileLevel, profileSemester, selectedCourses, pausedOrganizeJob?.id]);

  useEffect(() => {
    if (!accountId) return undefined;
    const pauseRun = () => {
      if (!organizeAbortController.current) return;
      organizeResumeOnVisible.current = true;
      organizeAbortController.current.abort();
      const jobId = organizeJobRef.current;
      if (jobId) pausedOrganizeJobIdRef.current = jobId;
      if (jobId) void pauseBackgroundJob(accountId, jobId).catch(() => {});
      try { wakeLockRef.current?.release?.(); } catch { /* ignore */ }
      wakeLockRef.current = null;
    };
    const onVisibility = async () => {
      if (document.visibilityState === "hidden") {
        pauseRun();
        return;
      }
      if (document.visibilityState === "visible" && organizeAbortController.current && navigator.wakeLock?.request) {
        wakeLockRef.current = await navigator.wakeLock.request("screen").catch(() => null);
      }
      if (document.visibilityState === "visible" && organizeResumeOnVisible.current && !organizeAbortController.current) {
        organizeResumeOnVisible.current = false;
        void runOrganization({ resumeJobId: pausedOrganizeJobIdRef.current || pausedOrganizeJob?.id || null });
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", pauseRun);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", pauseRun);
    };
  }, [accountId, pausedOrganizeJob?.id, runOrganization]);

  const dismissToast = () => setToastClosing(true);

  useEffect(() => {
    preloadDriveAuthorization().catch((error) => {
      console.warn("Google Drive authorization preload failed:", error);
    });
  }, []);

  const refresh = useCallback(async () => {
    if (!accountId) return;
    const localItems = await getResources(accountId);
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
    // V1 never auto-classifies on refresh. Saved documents stay Unorganized
    // until the student explicitly starts Organize library.
    // IndexedDB is the source of truth for ordinary resources. Show it before
    // attempting the optional legacy-cloud reconciliation.
    const applyCurriculumPlacement = (itemsToPlace) => itemsToPlace.map((resource) => ({
      ...resource,
      curriculumStatus: getCurriculumPlacement(resource, currentCurriculumIds),
    }));
    const placedLocalItems = applyCurriculumPlacement(currentLocalItems);
    let items = placedLocalItems;
    if (!organizeAbortController.current) setResources(items.filter(isLibraryVisibleResource));

    const organizeJob = activeJobs.find((job) => job.type === "organize" && ["running", "paused"].includes(job.status));
    if (organizeJob) {
      if (organizeJob.status === "running") await pauseBackgroundJob(accountId, organizeJob.id).catch(() => {});
      setPausedOrganizeJob({ ...organizeJob, status: "paused" });
    }
    // Unresolved documents remain in the Unorganized section. Do not open
    // an assignment prompt on page load: RxCT should finish its evidence and
    // retry paths before ever asking the student to intervene.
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
    if (!organizeAbortController.current) setResources(items.filter(isLibraryVisibleResource));
  }, [accountId, currentCurriculumIds]);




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
  const waitingToOrganizeCount = resources.filter((item) =>
    isPipelineWorkItem(item) && !getResourceSubject(item) && item.assignmentStatus !== "skipped",
  ).length;
  const organizeProgressPercent = organizeProgress?.total
    ? Math.min(100, Math.round(((Number(organizeProgress.completed) || 0) / Number(organizeProgress.total)) * 100))
    : 0;
  const hasResources = resources.length > 0;
  const organizeCandidates = resources.filter((item) => isPipelineWorkItem(item) && !getResourceSubject(item) && item.assignmentStatus !== "skipped");
  const estimatedSeconds = Number(organizeProgress?.etaSeconds);
  const organizeEstimateLabel = Number.isFinite(estimatedSeconds) && estimatedSeconds > 0
    ? estimatedSeconds < 60 ? "under 1 min" : `about ${Math.ceil(estimatedSeconds / 60)} min`
    : "calculating…";
  const organizeStageLabel = organizeProgress?.stage === "preparing" ? "Preparing documents"
    : organizeProgress?.stage === "ocr" ? "Reading scanned pages"
    : organizeProgress?.stage === "pass-2-local" ? "Checking remaining documents"
    : organizeProgress?.stage === "visual-analysis" || organizeProgress?.stage === "gemini-batch" ? "Reviewing document evidence"
    : organizeProgress?.stage === "queued" ? "Saving documents for retry"
    : "Organizing documents";
  const visibleProgressPercent = Math.max(4, organizeProgressPercent);
  const pastQuestionResources = filteredResources.filter((item) => item.documentType === "past-question");
  const librarySectionOrder = getLibrarySectionOrder(filteredResources);

  const effectiveActiveTab = librarySectionOrder.some((section) => section.key === activeTab)
    ? activeTab
    : librarySectionOrder[0]?.key || "All";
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

    const previousDiagnosticDelivery = setImportDiagnosticDeliveryEnabled(false);
    const importId = startImportTrace({ selectedCount: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0), source: "file-picker" });
    logImportEvent("file-picker.selection", { importId, files: files.map((file) => ({ name: String(file.name || "").slice(0, 120), sizeBytes: file.size, mimeType: file.type || "unknown" })) });

    const validFiles = files.filter(isSupportedDocumentFile);
    const unsupported = files.length - validFiles.length;

    if (!validFiles.length) {
      logImportEvent("file-picker.rejected", { importId, reason: "unsupported-files" }, "warn");
      endImportTrace({ importId, outcome: "rejected" });
      setImportDiagnosticDeliveryEnabled(previousDiagnosticDelivery);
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
        message: "Checking selected documents…",
      });

      const batch = await importDocuments({
        accountId,
        items: validFiles.map((file) => ({ file, name: file.name })),
        signal: controller.signal,
        onGlimpse: (resource) => mergeLibraryResourceUpdates([resource]),
        onProgress: (progress) => {
          if (progress.resources?.length) {
            mergeLibraryResourceUpdates(progress.resources);
          }
          // Deferred intake is post-save housekeeping. It must not reopen the
          // upload spinner or write progress to an already completed job.
          if (progress.stage === "intake-complete") return;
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
        },
        onDuplicate: async () => {},
        deferIntake: true,
        buildResource: (item, contentHash, status) => buildImportedResource(item, contentHash, accountId, status, "local"),
      });

      logImportEvent("ui.importDocuments.returned", { importId, stored: batch.stored, imported: batch.imported, duplicates: batch.duplicates, failed: batch.failed });
      // Upload is deliberately local-only. Publish the saved originals as
      // Save unorganized records immediately; glimpses finish independently.
      mergeLibraryResourceUpdates(batch.resources);

      const summary = [
        `${batch.stored ?? batch.imported} stored`,
        ...(batch.imported !== (batch.stored ?? batch.imported) ? [`${batch.imported} organized`] : []),
        ...(batch.duplicates ? [
          `${batch.duplicates} exact duplicate${batch.duplicates === 1 ? "" : "s"} skipped${batch.duplicateNames?.length ? ` (${batch.duplicateNames.slice(0, 2).join(", ")}${batch.duplicateNames.length > 2 ? ", …" : ""})` : ""}`,
        ] : []),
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
      setImportDiagnosticDeliveryEnabled(previousDiagnosticDelivery);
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
        pipelineStage: DOCUMENT_PIPELINE_STAGES.ORGANIZED,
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
        pipelineStage: DOCUMENT_PIPELINE_STAGES.UNORGANIZED,
        assignmentStatus: "skipped",
        recognitionStatus: "unresolved-skipped",
        publicationStatus: "published",
        needsUserReview: false,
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
    if (!pendingResources.length || assigningCourse) return;
    setAssigningCourse(true);
    try {
      await Promise.all(pendingResources.map(({ resource }) => saveResource({
        ...resource,
        pipelineStage: DOCUMENT_PIPELINE_STAGES.UNORGANIZED,
        assignmentStatus: "skipped",
        recognitionStatus: "unresolved-skipped",
        publicationStatus: "published",
        needsUserReview: false,
        updatedAt: new Date().toISOString(),
      })));
      setPendingResources([]);
      setPendingCourseId("");
      await refresh();
      notify("success", "All remaining documents were left in Unorganized.");
    } catch (error) {
      notify("error", error.message || "Could not skip the remaining documents.");
    } finally {
      setAssigningCourse(false);
    }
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
    const removedIds = new Set();
    const removedCloudIds = new Set();
    const failures = [];

    try {
      // Stop all work that can write into the library before taking the
      // deletion snapshot. Otherwise a finishing upload/import can recreate
      // records after Clear Library has completed.
      const activeImportControllers = [localImportController.current, importController.current].filter(Boolean);
      activeImportControllers.forEach((controller) => controller.abort());
      const importStopDeadline = Date.now() + 10000;
      while (
        (localImportController.current || importController.current) &&
        Date.now() < importStopDeadline
      ) {
        await new Promise((resolve) => window.setTimeout(resolve, 50));
      }
      if (localImportController.current || importController.current) {
        throw new Error("RxCT is still stopping an import. Please try Clear Library again.");
      }

      // Stop an in-flight organizer before clearing. refresh() intentionally
      // avoids publishing library state while an organizer owns the snapshot;
      // without this hand-off, the page can remain stale or republish deleted
      // records after Clear Library completes.
      const activeController = organizeAbortController.current;
      if (activeController) {
        organizeResumeOnVisible.current = false;
        activeController.abort();
        const activeJobId = organizeJobRef.current;
        if (activeJobId) {
          await pauseBackgroundJob(accountId, activeJobId).catch(() => {});
        }

        const stopDeadline = Date.now() + 10000;
        while (organizeAbortController.current === activeController && Date.now() < stopDeadline) {
          await new Promise((resolve) => window.setTimeout(resolve, 50));
        }
        if (organizeAbortController.current === activeController) {
          throw new Error("RxCT is still stopping library organization. Please try Clear Library again.");
        }
      }

      // Retire paused organizer jobs too, so refresh cannot offer a stale
      // resume action against a library the student has just cleared.
      const organizerJobs = await getBackgroundJobs(accountId).catch(() => []);
      await Promise.all(organizerJobs
        .filter((job) => job.type === "organize")
        .map((job) => cancelBackgroundJob(accountId, job.id).catch((error) => {
          failures.push(`Could not stop an old organization job: ${error.message || "request failed"}`);
        })));

      setPausedOrganizeJob(null);
      pausedOrganizeJobIdRef.current = null;
      setOrganizeSummary(null);
      setOrganizeProgress(null);
      setPendingResources([]);
      setPendingCourseId("");

      // The rendered list intentionally hides staged/processing records.
      // Clear from IndexedDB directly so hidden records are included too.
      const localSnapshot = await getResources(accountId);
      let cloudItems = [];
      let cloudListAvailable = true;

      try {
        const cloud = await listCloudResources();
        cloudItems = Array.isArray(cloud?.items) ? cloud.items : [];
      } catch (error) {
        cloudListAvailable = false;
        failures.push(`Cloud library could not be fully checked: ${error.message || "request failed"}`);
      }

      const localByCloudId = new Map(
        localSnapshot.filter((item) => item.cloudItemId).map((item) => [item.cloudItemId, item]),
      );

      const deleteCloudItem = async (cloudItemId, name) => {
        if (!cloudItemId || removedCloudIds.has(cloudItemId)) return;
        try {
          await deleteCloudResource(cloudItemId);
          removedCloudIds.add(cloudItemId);
        } catch (cloudError) {
          const message = String(cloudError?.message || "");
          const alreadyMissing =
            /resource not found|not in your library|library item not found/i.test(message);
          if (alreadyMissing) {
            removedCloudIds.add(cloudItemId);
            return;
          }
          throw new Error(`${name || "A cloud document"}: ${message || "could not be removed"}`);
        }
      };

      // Delete every local record, including records not currently visible.
      for (const resource of localSnapshot) {
        try {
          if (resource.cloudItemId) {
            await deleteCloudItem(resource.cloudItemId, resource.name);
          }
          await removeResource(accountId, resource.id);
          removedIds.add(resource.id);
        } catch (error) {
          failures.push(error.message || `${resource.name || "A document"} could not be removed`);
        }
      }

      // Also remove cloud-only entries that have no corresponding IndexedDB row.
      if (cloudListAvailable) {
        for (const item of cloudItems) {
          if (localByCloudId.has(item.id) || removedCloudIds.has(item.id)) continue;
          try {
            await deleteCloudItem(item.id, item.display_name);
          } catch (error) {
            failures.push(error.message || `${item.display_name || "A cloud document"} could not be removed`);
          }
        }
      }

      if (removedIds.size) {
        setPendingResources((current) =>
          current.filter((item) => !removedIds.has(item.resource.id))
        );
      }

      // Return the page to its canonical empty/All view. A stale search or
      // previously opened subject folder can otherwise hide the next upload.
      setQuery("");
      setActiveTab("All");
      setActiveCourseId(null);
      setPendingResources([]);
      setPendingCourseId("");
      setPausedOrganizeJob(null);
      pausedOrganizeJobIdRef.current = null;
      setOrganizeSummary(null);
      setOrganizeProgress(null);
      await refresh();
      setClearAllOpen(false);
      setClearCountdown(3);

      const removedCount = removedIds.size + [...removedCloudIds].filter(
        (id) => !localByCloudId.has(id),
      ).length;
      if (failures.length) {
        notify("error", `${removedCount} removed; ${failures.length} could not be cleared. ${failures[0]}`);
      } else {
        notify("success", `${removedCount} resource${removedCount === 1 ? "" : "s"} cleared from this account.`);
      }
    } catch (error) {
      notify("error", error.message || "Could not clear the resource library.");
    } finally {
      setClearingAll(false);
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
    setImportFeedback({ type: "progress", message: "Loading import…" });

    const selectedItems = importPayload.items.filter((item) =>
      importSelection.includes(item.id),
    );
    let importedCount = 0;
    const failedFiles = [];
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
          onGlimpse: (resource) => mergeLibraryResourceUpdates([resource]),
          onProgress: (progress) => {
              if (progress.stage === "saved" && progress.resources?.length) {
                mergeLibraryResourceUpdates(progress.resources);
              }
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
            }),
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
          onGlimpse: (resource) => mergeLibraryResourceUpdates([resource]),
          onProgress: (progress) => {
            if (progress.stage === "saved" && progress.resources?.length) {
              mergeLibraryResourceUpdates(progress.resources);
            }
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
        });
        importedCount = batch.imported;
        failedFiles.push(...batch.failures.map(({ item, error }) => `${item.name}: ${error.message || "could not be imported"}`));
  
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
        items: selectedItems,        signal: controller.signal,
        loadItem: async (item, signal) => ({
          ...item,
          file: await downloadDrivePdf(item, activeDriveToken, signal),
        }),
        onGlimpse: (resource) => mergeLibraryResourceUpdates([resource]),
        onProgress: (progress) => {
          if (progress.stage === "saved" && progress.resources?.length) {
            mergeLibraryResourceUpdates(progress.resources);
          }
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
          onDuplicate: async () => {},
        buildResource: (item, contentHash, status) => ({
          ...buildImportedResource(item, contentHash, accountId, status, "google-drive"),
          folderPath: item.folderPath || "",
        }),
      });

      importedCount = batch.imported;
      failedFiles.push(...batch.failures.map(({ item, error }) => `${item.name}: ${error.message || "could not be imported"}`));

      await refresh();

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
          <p>Upload your course materials and RxCT will help keep them organized by subject.</p>
          <div className={styles.heroActions}>
            <button className={styles.primaryAction} type="button" onClick={openUpload} disabled={uploading}>
              <i className="fa-solid fa-cloud-arrow-up" />
              {uploading ? "Saving documents…" : "Upload documents"}
            </button>
            <span>{levelLabel || "Your course-aware archive"}</span>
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

        {hasResources && <div className={styles.heroAside}>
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
        </div>}
      </section>

      {hasResources && <section className={styles.resumeSection}>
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
      </section>}

      <section className={`${styles.libraryShell} libraryShellRoot${organizing ? " isOrganizing" : ""}`} aria-label="Your resource library" aria-busy={organizing}>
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

        {hasResources && (
          <ResourceErrorBoundary message="Organization is temporarily unavailable. Your documents remain saved.">
            <div className="libraryOrganizeActionRow" aria-label="Organize your library">
              <span>{waitingToOrganizeCount > 0
                ? `${waitingToOrganizeCount} ${waitingToOrganizeCount === 1 ? "document" : "documents"} ready to organize`
                : "Review and organize your library"}</span>
              <button
                className="libraryOrganizeAction"
                type="button"
                onClick={() => runOrganization({ resumeJobId: pausedOrganizeJob?.id || null })}
                disabled={organizing}
              >
                <i className={organizing ? "fa-solid fa-spinner fa-spin" : "fa-solid fa-wand-magic-sparkles"} />
                {organizing ? "Organizing…" : pausedOrganizeJob ? "Resume organization" : "Organize library"}
              </button>
            </div>
          </ResourceErrorBoundary>
        )}

        {organizeSummary && (
          <div className="libraryOrganizeSummary" role="status">
            <strong>{organizeSummary.organized} organized in this run</strong>
            <span>{organizeSummary.needsMoreEvidence} need stronger evidence</span>
            {organizeSummary.waiting > 0 && (
              <span>{organizeSummary.waiting} waiting for processing or retry</span>
            )}
          </div>
        )}

        <div ref={tabsRef} className={`${styles.libraryTabs} libraryTabsRoot`} role="tablist" aria-label="Library organization">
          {[
            ...librarySectionOrder,
          ].map(({ key: tab, label, count }) => (
            <button
              type="button"
              key={tab}
              className={effectiveActiveTab === tab ? styles.activeTab : ""}
              onClick={() => {
                setActiveTab(tab);
                setActiveCourseId(null);
              }}
              role="tab"
              aria-selected={effectiveActiveTab === tab}
            >
              {label}
              {count !== null && <span>{count}</span>}
            </button>
          ))}
        </div>

        <div className={`${styles.libraryContent} libraryContentRoot`}>
          <div className="libraryOrganizeContent" aria-busy={organizing} inert={organizing}>
          {effectiveActiveTab === "Coverage" ? (
            <CourseCoverage
              courses={offeredCourses}
              resources={organizedResources}
              onOpen={openResource}
            />
          ) : effectiveActiveTab === "Organized" && activeSubject ? (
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
          ) : effectiveActiveTab === "Organized" ? (
            profileLibrarySubjects.length ? (
              <div className="resourceCourseGrid">
                {profileLibrarySubjects.map((subject) => {
                  const count = organizedResources.filter((resource) => getResourceSubject(resource)?.id === subject.id).length;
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
          ) : effectiveActiveTab === "Unorganized" ? (
            <ResourceList
              resources={unorganizedResources}
              emptyTitle="Nothing needs organizing"
              emptyText="New documents that need a course decision will appear here."
              onOpen={openResource}
              onAssign={assignResource}
              onDelete={deleteResource}
            />
          ) : effectiveActiveTab === "Past Questions" ? (
            <ResourceList
              resources={pastQuestionResources}
              emptyTitle="No past questions yet"
              emptyText="Past-question documents will appear here independently of course organization."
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
        </div>
        {organizing && (
          <div className="libraryOrganizeOverlay" role="status" aria-live="polite">
            <div className="libraryOrganizeOverlayCard">
              <span className="libraryOrganizeOverlayMark"><i className="fa-solid fa-wand-magic-sparkles" /></span>
              <h3>Organizing your library, this can take a moment</h3>
              <p>Your documents will stay right where they are.</p>
              <span className="libraryOrganizeEstimate">Estimated time · {organizeEstimateLabel}</span>
              <div className="libraryOrganizeProgress" role="progressbar" aria-label="Library organization progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={visibleProgressPercent}>
                <span style={{ width: `${visibleProgressPercent}%` }} />
              </div>
              <span className="libraryOrganizeProgressText">{organizeStageLabel} · {organizeProgress?.completed || 0} of {organizeProgress?.total || organizeCandidates.length} checked</span>
              <button type="button" className="libraryOrganizeCancel" onClick={() => {
                organizeResumeOnVisible.current = false;
                organizeAbortController.current?.abort();
              }}>Pause for now</button>
            </div>
          </div>
        )}
      </section>

      <div className={styles.libraryFooterActions}>
        <button className={styles.primaryAction} type="button" onClick={openUpload} disabled={uploading}>
          <i className="fa-solid fa-cloud-arrow-up" /> Upload documents
        </button>
        <button className={styles.toolButton} type="button" onClick={() => setImportOpen(true)} disabled={busyImport || busyImportLoad}>
          <i className="fa-solid fa-file-import" /> Import library
        </button>
        <button className={styles.toolButton} type="button" onClick={startShare}>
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
          <p>{resources.length
            ? "Remove this account's resource entries from this device and cloud library."
            : "Your library is empty. Upload documents whenever you're ready."}</p>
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
        <ResourceErrorBoundary message="The assignment window could not be displayed. You can reopen it from Unorganized documents.">
        <CoursePrompt
          key={pendingResource.id}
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
        </ResourceErrorBoundary>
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
            </div>          </section>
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

function ResourceList({ resources, emptyTitle, emptyText, onOpen, onAssign, onDelete }) {
  if (!resources.length) {
    return (
      <div className={styles.empty}>
        <div className={styles.emptyIcon}><i className="fa-regular fa-folder-open" /></div>
        <div><h3>{emptyTitle}</h3><p>{emptyText}</p></div>
      </div>
    );
  }

  return (
    <div className="resourceListViewport" role="region" aria-label="Document list" tabIndex={0}>
      {resources.map((resource) => (
        <ResourceCard
          key={`${resource.id}-${resource.courseId || "unassigned"}`}
          resource={resource}
          onOpen={onOpen}
          onAssign={onAssign}
          onDelete={onDelete}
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
  const [showOther, setShowOther] = useState(() => suggestions.length === 0);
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
        {!showOther && (
          <button type="button" className={styles.secondaryButton} onClick={() => {
            setSelectedCourseId("");
            setShowOther(true);
          }}>Other</button>
        )}
        {showOther && (
          <>
            <label className="resourceCourseSelectLabel" htmlFor="resource-course-select">Other subject</label>
            <select id="resource-course-select" value={selectedCourseId} disabled={assigningCourse} onChange={(event) => setSelectedCourseId(event.target.value)}>
              <option value="">Select another subject…</option>
              {LIBRARY_SUBJECTS.map((subject) => <option value={subject.id} key={subject.id}>{subject.name}</option>)}
            </select>
          </>
        )}
        <div className={styles.modalActions}>
          <button type="button" className={styles.secondaryButton} onClick={onSkip}>Skip</button>
          {queueCount > 1 && <button type="button" className={styles.secondaryButton} onClick={onSkipAll}>Skip all</button>}
          <button type="button" className={styles.primaryAction} disabled={!selectedCourseId || assigningCourse} aria-busy={assigningCourse} onClick={onAssign}>
            {assigningCourse && <i className="fa-solid fa-spinner fa-spin" aria-hidden="true" />}
            {assigningCourse ? " Assigning…" : queueCount > 1 ? "Assign & next" : "Assign subject"}
          </button>
        </div>
      </section>
    </div>
  );
}

function CourseCoverage({ resources, onOpen }) {
  const [expanded, setExpanded] = useState(null);
  const subjects = [...new Map(resources.map((resource) => getResourceSubject(resource)).filter(Boolean).map((subject) => [subject.id, subject])).values()].sort((a,b)=>a.name.localeCompare(b.name));
  return (
    <div className={styles.coverageList}>
      {subjects.length ? subjects.map((subject) => {
        const items = resources.filter((resource) => getResourceSubject(resource)?.id === subject.id);
        const pastQuestions = items.filter((resource) => resource.documentType === "past-question").length;
        const isOpen = expanded === subject.id;
        return (
          <div className={styles.coverageCourse} key={subject.id}>
            <button type="button" className={styles.coverageRow} onClick={() => setExpanded(isOpen ? null : subject.id)}>
              <span className={items.length ? styles.coverageDotReady : styles.coverageDot} />
              <div><strong>{subject.name}</strong><span>Subject</span></div>
              <em>{items.length} document{items.length === 1 ? "" : "s"}{pastQuestions ? ` · ${pastQuestions} past question${pastQuestions === 1 ? "" : "s"}` : ""}</em>
              <i className={`fa-solid fa-chevron-${isOpen ? "up" : "down"}`} />
            </button>
            {isOpen && <div className={styles.coverageDocuments}>{items.map((resource) => <button type="button" key={resource.id} onClick={() => onOpen(resource)}><i className="fa-regular fa-file-pdf" /> {resource.name}</button>)}</div>}
          </div>
        );
      }) : <div className={styles.empty}><h3>No organized subjects yet</h3><p>Subjects appear here when documents are organized.</p></div>}
    </div>
  );
}

function ResourceCard({ resource, onOpen, onAssign, onDelete }) {
  const [subjectId, setSubjectId] = useState(resource.subjectId || getResourceSubject(resource)?.id || resource.suggestions?.[0]?.subjectId || "");
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const [subjectSearch, setSubjectSearch] = useState("");
  const assignmentRef = useRef(null);
  useEffect(() => {
    if (!assignmentOpen) return;
    const handleOutsideTap = (event) => {      if (!assignmentRef.current?.contains(event.target)) setAssignmentOpen(false);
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
          <span className={styles.fileType}>{String(resource.name || "").split(".").pop()?.toUpperCase()} · {resource.glimpse?.pageCount ?? resource.pageCount ?? "?"} pages{resource.glimpse?.pageCountEstimate ? " (est.)" : ""}</span>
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
        <div className={styles.cardActions}>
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

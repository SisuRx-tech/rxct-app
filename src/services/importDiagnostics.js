import { supabase } from "./supabase";

const PREFIX = "[RxCT import]";
const EDGE_FUNCTION = "rxct-document-intelligence";
const MAX_BUFFERED_EVENTS = 200;
let pendingEvents = [];
let flushInProgress = false;
let activeImportId = null;
let diagnosticDeliveryEnabled = true;

export function setImportDiagnosticDeliveryEnabled(enabled) {
  const previous = diagnosticDeliveryEnabled;
  diagnosticDeliveryEnabled = Boolean(enabled);
  return previous;
}

function safeError(error) {
  return {
    name: String(error?.name || "Error").slice(0, 80),
    message: String(error?.message || error || "Unknown error").replace(/(?:Bearer\s+)[A-Za-z0-9._-]+/gi, "Bearer [redacted]").slice(0, 400),
    code: error?.code ? String(error.code).slice(0, 80) : undefined,
  };
}

export function startImportTrace(metadata = {}) {
  activeImportId = globalThis.crypto?.randomUUID?.() || `import-${Date.now()}`;
  logImportEvent("import.start", { ...metadata, importId: activeImportId });
  return activeImportId;
}

export function logImportEvent(event, details = {}, level = "info") {
  const entry = {
    scope: "rxct-import",
    event,
    importId: details.importId || activeImportId || "untracked",
    at: new Date().toISOString(),
    ...details,
  };
  const method = level === "error" ? "error" : level === "warn" ? "warn" : "info";
  try { console[method](PREFIX, entry); } catch { /* diagnostics must never interrupt imports */ }
  pendingEvents.push(entry);
  if (diagnosticDeliveryEnabled && pendingEvents.length >= 20) void flushImportDiagnostics();
  return entry;
}

export function logImportFailure(event, error, details = {}) {
  return logImportEvent(event, { ...details, error: safeError(error) }, "error");
}

export async function flushImportDiagnostics() {
  if (!diagnosticDeliveryEnabled || flushInProgress || !pendingEvents.length) return;
  flushInProgress = true;
  const batch = pendingEvents.splice(0, MAX_BUFFERED_EVENTS);
  let delivered = true;
  try {
    const { data, error } = await supabase.auth.getSession();
    const token = data?.session?.access_token;
    if (error || !token) throw error || new Error("No active session for diagnostic delivery.");
    const response = await fetch(`${supabase.supabaseUrl}/functions/v1/${EDGE_FUNCTION}`, {
      method: "POST",
      headers: { apikey: supabase.supabaseKey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "diagnostics", events: batch }),
      keepalive: true,
    });
    if (!response.ok) throw new Error(`Diagnostic delivery returned ${response.status}.`);
  } catch (error) {
    delivered = false;
    // Diagnostics are best-effort and must never interrupt a student's import.
    pendingEvents = [...batch, ...pendingEvents].slice(-MAX_BUFFERED_EVENTS);
    try { console.warn(PREFIX, "Could not deliver diagnostic events.", { message: error?.message || "Delivery failed." }); } catch { /* no-op */ }
  } finally {
    flushInProgress = false;
    if (delivered && pendingEvents.length) void flushImportDiagnostics();
  }
}

export function endImportTrace(details = {}) {
  logImportEvent("import.end", details);
  void flushImportDiagnostics();
  activeImportId = null;
}

const PREFIX = "[RxCT import]";
let activeImportId = null;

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
  return entry;
}

export function logImportFailure(event, error, details = {}) {
  return logImportEvent(event, { ...details, error: safeError(error) }, "error");
}

export function endImportTrace(details = {}) {
  logImportEvent("import.end", details);
  activeImportId = null;
}

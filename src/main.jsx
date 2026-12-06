import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.jsx";
import { BrowserRouter } from "react-router-dom";
// Retire local data owned by the removed document subsystem.
function clearRetiredDocumentData() {
  if (typeof indexedDB !== "undefined") {
    ["rxct-resources", "rxct-background-jobs"].forEach((databaseName) => {
      const request = indexedDB.deleteDatabase(databaseName);
      request.onerror = () => console.warn("Could not clear retired local document data.");
      request.onblocked = () => console.warn("Close older RxCT tabs to finish clearing retired local document data.");
    });
  }

  try {
    const retiredKeys = new Set([
      "resource-course-corrections",
      "resource-course-descriptions",
      "gemini-document-intelligence-consent",
      "gemini-document-intelligence-cache-v1",
    ]);
    const keysToRemove = [];

    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key || !key.startsWith("rxct:user:")) continue;
      const suffix = key.slice(key.lastIndexOf(":") + 1);
      if (retiredKeys.has(suffix)) keysToRemove.push(key);
    }

    keysToRemove.forEach((key) => localStorage.removeItem(key));
  } catch {
    // Storage may be unavailable in private or restricted browser contexts.
  }
}

clearRetiredDocumentData();

// Capture PWA installation prompt before React mounts
window.__rxctInstallPrompt = null;

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();

  window.__rxctInstallPrompt = event;

  window.dispatchEvent(new Event("rxct-install-prompt-ready"));
});
createRoot(document.getElementById("root")).render(
  <BrowserRouter>
    <StrictMode>
      <App />
    </StrictMode>
  </BrowserRouter>,
);

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.jsx";
import { BrowserRouter } from "react-router-dom";

// Accept legacy hash-based links emitted by older RxCT auth redirects.
// The current app uses BrowserRouter, so /#/resources must become /resources.
const legacyRoute = window.location.hash.match(/^#(\/[^?#]*)(\?[^#]*)?(#.*)?$/);
if (legacyRoute) {
  const [, pathname, search = "", nestedHash = ""] = legacyRoute;
  window.history.replaceState(
    window.history.state,
    "",
    `${pathname}${search}${nestedHash}`,
  );
}

// Prompt the active PWA worker to check for the latest production build.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .getRegistration()
      .then((registration) => registration?.update())
      .catch(() => {});
  });
}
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

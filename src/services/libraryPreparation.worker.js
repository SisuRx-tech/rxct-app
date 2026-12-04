import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { extractDocumentGlimpse, getDocumentFormat } from "./documentExtraction.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

async function readPdfGlimpse(bytes) {
  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  let document;
  try {
    document = await loadingTask.promise;
    const pageCount = Number(document.numPages) || 1;
    const pages = [1];
    if (pageCount > 1) {
      const firstPage = await document.getPage(1);
      let firstText = "";
      try {
        const content = await firstPage.getTextContent();
        firstText = (content.items || []).map((item) => String(item.str || "").trim()).filter(Boolean).join(" ");
      } finally {
        firstPage.cleanup?.();
      }
      if (firstText.length < 200) pages.push(2);
    }

    const snippets = [];
    for (const pageNumber of pages) {
      const page = await document.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        const pageText = (content.items || [])
          .map((item) => String(item.str || "").trim())
          .filter(Boolean)
          .join(" ");
        if (pageText) snippets.push(pageText);
      } finally {
        page.cleanup?.();
      }
    }
    const text = snippets.join("\n").replace(/\\s+/g, " ").trim().slice(0, 1_500);
    return {
      kind: text.length >= 180 ? "text" : "scanned",
      text,
      pageCount,
      pageCountEstimate: false,
      format: "pdf",
    };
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

self.onmessage = async (event) => {
  const { id, buffer, name, mimeType } = event.data || {};
  try {
    const bytes = new Uint8Array(buffer);
    const format = getDocumentFormat({ name, type: mimeType });
    const result = format.key === "pdf"
      ? await readPdfGlimpse(bytes)
      : await extractDocumentGlimpse({ name, type: mimeType, size: bytes.byteLength }, bytes);
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: String(error?.message || "Document glimpse extraction failed.") });
  }
};

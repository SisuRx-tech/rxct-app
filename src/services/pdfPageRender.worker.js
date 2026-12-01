import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

self.onmessage = async (event) => {
  const { bytes, pageNumbers } = event.data || {};
  let loadingTask;
  try {
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
    const pdf = await loadingTask.promise;
    const pages = [];
    for (let index = 0; index < pageNumbers.length; index += 1) {
      const pageNumber = Number(pageNumbers[index]);
      const page = await pdf.getPage(pageNumber);
      let canvas;
      try {
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(1.5, Math.sqrt(900_000 / (base.width * base.height)));
        const viewport = page.getViewport({ scale });
        canvas = new OffscreenCanvas(
          Math.max(1, Math.ceil(viewport.width)),
          Math.max(1, Math.ceil(viewport.height)),
        );
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Background PDF canvas is unavailable.");
        await page.render({ canvasContext: context, viewport }).promise;
        const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.78 });
        pages.push({ pageNumber, imageData: await blob.arrayBuffer() });
        self.postMessage({ type: "progress", completed: index + 1, total: pageNumbers.length, pageNumber });
      } finally {
        page.cleanup?.();
        if (canvas) { canvas.width = 1; canvas.height = 1; }
      }
    }
    self.postMessage({ type: "done", pages }, pages.map((page) => page.imageData));
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || "PDF page rendering failed." });
  } finally {
    await loadingTask?.destroy?.();
  }
};
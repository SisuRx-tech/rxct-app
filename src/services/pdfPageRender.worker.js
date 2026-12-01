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
        // Transmit a compact upper-page crop rather than a full-page scan.
        const cropHeight = Math.max(1, Math.ceil(canvas.height * 0.48));
        const crop = new OffscreenCanvas(canvas.width, cropHeight);
        const cropContext = crop.getContext("2d");
        if (!cropContext) throw new Error("Background PDF crop canvas is unavailable.");
        cropContext.drawImage(canvas, 0, 0, canvas.width, cropHeight, 0, 0, canvas.width, cropHeight);
        const blob = await crop.convertToBlob({ type: "image/jpeg", quality: 0.58 });
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = "";
        const chunkSize = 0x8000;
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
        }
        pages.push({ pageNumber, imageData: `data:image/jpeg;base64,${btoa(binary)}` });
        self.postMessage({ type: "progress", completed: index + 1, total: pageNumbers.length, pageNumber });
      } finally {
        page.cleanup?.();
        if (canvas) { canvas.width = 1; canvas.height = 1; }
      }
    }
    self.postMessage({ type: "done", pages });
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || "PDF page rendering failed." });
  } finally {
    await loadingTask?.destroy?.();
  }
};
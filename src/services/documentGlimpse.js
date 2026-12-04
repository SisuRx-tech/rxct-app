const pendingQueue = [];
const pendingResults = new Map();
let workers = null;
let nextId = 0;

function getWorkerCount() {
  const cores = Math.max(2, Number(globalThis.navigator?.hardwareConcurrency) || 4);
  return Math.min(4, Math.max(2, Math.floor(cores / 2)));
}

function dispatch() {
  if (!workers) return;
  for (const slot of workers) {
    if (slot.task || !pendingQueue.length) continue;
    const task = pendingQueue.shift();
    const id = ++nextId;
    let resolveResult;
    let rejectResult;
    const resultPromise = new Promise((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    pendingResults.set(task.key, resultPromise);
    task.resolve(resultPromise);
    slot.task = { id, key: task.key, resolve: resolveResult, reject: rejectResult };
    try {
      const buffer = task.bytes.byteOffset === 0 && task.bytes.byteLength === task.bytes.buffer.byteLength
        ? task.bytes.buffer
        : task.bytes.slice().buffer;
      slot.worker.postMessage({
        id,
        buffer,
        name: task.name,
        mimeType: task.mimeType,
        mode: task.mode,
      }, [buffer]);
    } catch (error) {
      slot.task = null;
      pendingResults.delete(task.key);
      rejectResult(error);
      dispatch();
    }
  }
}

function replaceWorker(slot) {
  try { slot.worker?.terminate(); } catch { /* worker already stopped */ }
  slot.worker = new Worker(new URL("./libraryPreparation.worker.js", import.meta.url), { type: "module" });
  slot.worker.onmessage = (event) => {
    const message = event.data || {};
    if (!slot.task || message.id !== slot.task.id) return;
    const task = slot.task;
    slot.task = null;
    if (message.error) {
      pendingResults.delete(task.key);
      task.reject(new Error(message.error));
    } else {
      task.resolve(message.result);
    }
    dispatch();
  };
  slot.worker.onerror = (event) => {
    if (slot.task) {
      const task = slot.task;
      slot.task = null;
      pendingResults.delete(task.key);
      task.reject(new Error(event.message || "The document glimpse worker stopped unexpectedly."));
    }
    replaceWorker(slot);
    dispatch();
  };
}

function ensureWorkers() {
  if (workers) return;
  workers = Array.from({ length: getWorkerCount() }, () => ({ worker: null, task: null }));
  workers.forEach(replaceWorker);
}

export function queueDocumentGlimpse({ key, bytes, name, mimeType, mode = "glimpse" }) {
  if (!key || !(bytes instanceof Uint8Array)) {
    return Promise.reject(new TypeError("A document key and validated byte buffer are required."));
  }
  const existing = pendingResults.get(key);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    ensureWorkers();
    pendingQueue.push({ key, bytes, name, mimeType, mode, resolve, reject });
    dispatch();
  });
}

export function getPendingDocumentGlimpse(key) {
  return pendingResults.get(key) || null;
}

export function clearPendingDocumentGlimpse(key) {
  pendingResults.delete(key);
}

export async function createDocumentGlimpseFromBlob(resource) {
  const key = resource.contentHash || resource.id;
  const existing = getPendingDocumentGlimpse(key);
  if (existing) return existing;
  if (!resource.blob || typeof resource.blob.arrayBuffer !== "function") {
    throw new Error("The saved document is not available for glimpse extraction.");
  }
  const bytes = new Uint8Array(await resource.blob.arrayBuffer());
  const resultPromise = await queueDocumentGlimpse({
    key,
    bytes,
    name: resource.name,
    mimeType: resource.mimeType || resource.blob.type,
  });
  return resultPromise;
}

/**
 * Organize-time sample: reads evidence spread across the whole document (see
 * organizeSample.js). Runs in the same worker pool as the upload glimpse.
 */
export async function createDocumentSampleFromBlob(resource) {
  if (!resource.blob || typeof resource.blob.arrayBuffer !== "function") {
    throw new Error("The saved document is not available for sampling.");
  }
  const key = `sample:${resource.contentHash || resource.id}`;
  const bytes = new Uint8Array(await resource.blob.arrayBuffer());
  try {
    return await queueDocumentGlimpse({
      key,
      bytes,
      name: resource.name,
      mimeType: resource.mimeType || resource.blob.type,
      mode: "sample",
    });
  } finally {
    pendingResults.delete(key);
  }
}

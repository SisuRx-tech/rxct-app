/**
 * Imports are processed incrementally; the library has no product-level
 * document-count limit. Keep this compatibility export for older callers.
 */
export const MAX_IMPORT_FILES = Number.POSITIVE_INFINITY;

export function validateImportBatchSize(items = []) {
  if (!Array.isArray(items)) {
    throw new TypeError("The import batch must be a list of documents.");
  }
  return true;
}

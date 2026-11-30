export const MAX_IMPORT_FILES = 20;

export function validateImportBatchSize(items = []) {
  if (items.length > MAX_IMPORT_FILES) {
    throw new Error(`You can import up to ${MAX_IMPORT_FILES} documents at a time. Please select fewer files and try again.`);
  }
  return true;
}

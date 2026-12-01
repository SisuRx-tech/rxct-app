import test from "node:test";
import assert from "node:assert/strict";
import { buildGeminiRequest } from "./geminiIntelligenceCore.js";

test("builds a bounded visual-evidence request without original document bytes", () => {
  const request = buildGeminiRequest({
    filename: "scan.pdf",
    contentHash: "a".repeat(64),
    existingText: "PHA 201",
    profile: { level: "200", semester: "harmattan" },
    pages: [
      { pageNumber: 1, imageData: "data:image/jpeg;base64,abc" },
      { pageNumber: 2, data: new Uint8Array([1, 2, 3]), mimeType: "image/png" },
      { pageNumber: 3, imageData: "data:image/jpeg;base64,def" },
      { pageNumber: 4, imageData: "data:image/jpeg;base64,ignored" },
    ],
  });

  assert.equal(request.action, "understand");
  assert.equal(request.pages.length, 3);
  assert.equal(request.pages[0].page_number, 1);
  assert.match(request.pages[1].image_data, /^data:image\/png;base64,/);
  assert.equal(request.existing_text, "PHA 201");
  assert.equal(request.pages[3], undefined);
});

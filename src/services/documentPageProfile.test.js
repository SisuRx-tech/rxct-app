import test from "node:test";
import assert from "node:assert/strict";
import { classifyPageProfile, summarizePageProfiles, textQuality } from "./documentPageProfile.js";

test("classifies text, mixed, image and empty pages", () => {
  assert.equal(classifyPageProfile({ text: "A clear lecture page with useful words and headings." }), "text");
  assert.equal(classifyPageProfile({ text: "A clear lecture page with useful words and headings.", imageCount: 1 }), "mixed");
  assert.equal(classifyPageProfile({ imageCount: 2 }), "image");
  assert.equal(classifyPageProfile({}), "empty");
});

test("summarizes sampled page classes", () => {
  const result = summarizePageProfiles([
    { pageClass: "text" },
    { pageClass: "mixed" },
    { pageClass: "image" },
  ]);
  assert.equal(result.sampledPages, 3);
  assert.equal(result.dominantKind, "mixed");
  assert.equal(result.textPageRatio, 2 / 3);
  assert.equal(result.imagePageRatio, 2 / 3);
});

test("junk-only text has low quality", () => {
  assert.ok(textQuality("%%%% %%%% 1234") < 0.45);
  assert.ok(textQuality("Anatomy lecture: body planes and organ systems") > 0.45);
});

import test from "node:test";
import assert from "node:assert/strict";
import { getLibrarySectionOrder } from "./librarySections.js";

test("keeps the five library views in a stable order", () => {
  const sections = getLibrarySectionOrder([
    { id: "a" },
    { id: "b", documentType: "past-question" },
  ]);
  assert.deepEqual(sections.map((section) => section.key), ["All", "Organized", "Past Questions", "Unorganized", "Coverage"]);
});

test("counts organized, past-question, and unorganized documents independently", () => {
  const sections = getLibrarySectionOrder([
    { id: "a", subjectId: "anatomy" },
    { id: "b", documentType: "past-question" },
    { id: "c" },
  ]);
  assert.equal(sections.find((section) => section.key === "Organized").count, 1);
  assert.equal(sections.find((section) => section.key === "Past Questions").count, 1);
  assert.equal(sections.find((section) => section.key === "Unorganized").count, 2);
  assert.equal(sections.find((section) => section.key === "Coverage").count, 1);
});

test("keeps empty views available", () => {
  assert.deepEqual(getLibrarySectionOrder([]).map((item) => item.key), ["All", "Organized", "Past Questions", "Unorganized", "Coverage"]);
});

test("uses the stored past-question type without changing it", () => {
  const sections = getLibrarySectionOrder([{ id: "a", documentType: "past-question" }]);
  assert.equal(sections.find((item) => item.key === "Past Questions").count, 1);
});

import test from "node:test";
import assert from "node:assert/strict";
import { getLibrarySectionOrder } from "./librarySections.js";

test("shows All documents first before the library has organized documents", () => {
  const sections = getLibrarySectionOrder([
    { id: "a" },
    { id: "b", documentType: "past-question" },
  ]);
  assert.deepEqual(sections.map((section) => section.key), ["All", "Practice questions", "Unorganized"]);
});

test("moves Organized first after the first successful placement", () => {
  const sections = getLibrarySectionOrder([
    { id: "a", subjectId: "anatomy" },
    { id: "b", documentType: "past-question" },
    { id: "c" },
  ]);
  assert.deepEqual(sections.map((section) => section.key), ["Organized", "Practice questions", "Unorganized", "All"]);
});

test("hides empty sections but always keeps All documents", () => {
  assert.deepEqual(getLibrarySectionOrder([]), [{ key: "All", label: "All documents", count: 0 }]);
  assert.deepEqual(getLibrarySectionOrder([{ id: "a", subjectId: "anatomy" }]).map((item) => item.key), ["Organized", "All"]);
});

test("uses the stored past-question type without changing it", () => {
  const sections = getLibrarySectionOrder([{ id: "a", documentType: "past-question" }]);
  assert.equal(sections.find((item) => item.key === "Practice questions").count, 1);
});

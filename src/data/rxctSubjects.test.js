import test from "node:test";
import assert from "node:assert/strict";
import { OAU_PHARMD_COURSES } from "./oauPharmdCourses.js";
import { getSubjectForCourse, getSubjectForCourseId } from "./rxctSubjects.js";

test("every PCT course resolves to Pharmaceutics", () => {
  const pctCourses = OAU_PHARMD_COURSES.filter((course) => course.code.startsWith("PCT "));
  assert.ok(pctCourses.length > 0);
  for (const course of pctCourses) {
    assert.equal(getSubjectForCourse(course)?.id, "pharmaceutics", course.code);
  }
});

test("course titles disambiguate overlapping course-code subjects", () => {
  assert.equal(getSubjectForCourse(OAU_PHARMD_COURSES.find((course) => course.id === "pch-302"))?.id, "pharmaceutical-analysis");
  assert.equal(getSubjectForCourse(OAU_PHARMD_COURSES.find((course) => course.id === "pch-601"))?.id, "radiopharmacy");
  assert.equal(getSubjectForCourse(OAU_PHARMD_COURSES.find((course) => course.id === "paa-502"))?.id, "veterinary-pharmacy");
  assert.equal(getSubjectForCourse(OAU_PHARMD_COURSES.find((course) => course.id === "paa-504"))?.id, "pharmacy-informatics");
  assert.equal(getSubjectForCourse(OAU_PHARMD_COURSES.find((course) => course.id === "paa-602"))?.id, "research-statistics");
});

test("ambiguous legacy course ids are not silently assigned to the first matching subject", () => {
  assert.equal(getSubjectForCourseId("pch-302"), null);
  assert.equal(getSubjectForCourse(OAU_PHARMD_COURSES.find((course) => course.id === "paa-399")), null);
});

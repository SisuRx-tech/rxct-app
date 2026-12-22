import catalogue from "./oauPharmdCourses.json" with { type: "json" };
import bpharmCatalogue from "./oauBpharmCourses.json" with { type: "json" };

export const OAU_PHARMD_COURSES = Object.freeze(catalogue.courses);
export const OAU_BPHARM_COURSES = Object.freeze(bpharmCatalogue.courses);
// Keep programme-specific IDs intact. This combined view is for recognition,
// not for presenting one programme's registration list as another's.
export const OAU_PHARMACY_COURSES = Object.freeze([
  ...OAU_PHARMD_COURSES,
  ...OAU_BPHARM_COURSES,
]);
export const OAU_PHARMD_CATALOGUE_META = Object.freeze({
  ...catalogue,
  courses: undefined,
});

export function getCoursesForProfile({ programme = "PharmD", level, semester } = {}) {
  return getCoursesForProgramme({ programme, level, semester });
}

export function getCoursesForProgramme({ programme = "PharmD", level, semester } = {}) {
  const courses = String(programme).toLowerCase() === "bpharm"
    ? OAU_BPHARM_COURSES
    : OAU_PHARMD_COURSES;
  return courses.filter((course) => {
    if (level && Number(course.level) !== Number(level)) return false;
    if (semester && course.semester && course.semester !== semester && course.examinationSemester !== semester) return false;
    return true;
  });
}

export function findCourseByCode(code) {
  const normalized = String(code || "").trim().toUpperCase().replace(/\\s+/g, " ");
  return OAU_PHARMD_COURSES.find((course) => course.code === normalized) || null;
}

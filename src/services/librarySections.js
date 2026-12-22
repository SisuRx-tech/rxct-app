function hasSubjectPlacement(resource = {}) {
  return Boolean(resource.subjectId || resource.courseId || resource.subject || resource.course);
}

export function getLibrarySectionOrder(resources = []) {
  const documents = Array.isArray(resources) ? resources : [];
  const organized = documents.filter(hasSubjectPlacement).length;
  const practiceQuestions = documents.filter((resource) => resource.documentType === "past-question").length;
  const unorganized = documents.filter((resource) => !hasSubjectPlacement(resource)).length;
  return [
    { key: "All", label: "All Documents", count: documents.length },
    { key: "Organized", label: "Organized", count: organized },
    { key: "Past Questions", label: "Past Questions", count: practiceQuestions },
    { key: "Unorganized", label: "Unorganized", count: unorganized },
    { key: "Coverage", label: "Coverage", count: organized },
  ];
}

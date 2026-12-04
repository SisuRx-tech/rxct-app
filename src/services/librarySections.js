function hasSubjectPlacement(resource = {}) {
  return Boolean(resource.subjectId || resource.courseId || resource.subject || resource.course);
}

export function getLibrarySectionOrder(resources = []) {
  const documents = Array.isArray(resources) ? resources : [];
  const organized = documents.filter(hasSubjectPlacement).length;
  const practiceQuestions = documents.filter((resource) => resource.documentType === "past-question").length;
  const unorganized = documents.length - organized;
  const sections = organized
    ? [
      { key: "Organized", label: "Organized", count: organized },
      { key: "Practice questions", label: "Practice questions", count: practiceQuestions },
      { key: "Unorganized", label: "Unorganized", count: unorganized },
      { key: "All", label: "All documents", count: documents.length },
    ]
    : [
      { key: "All", label: "All documents", count: documents.length },
      { key: "Practice questions", label: "Practice questions", count: practiceQuestions },
      { key: "Organized", label: "Organized", count: organized },
      { key: "Unorganized", label: "Unorganized", count: unorganized },
    ];
  return sections.filter((section) => section.key === "All" || section.count > 0);
}

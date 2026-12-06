import styles from "./Resources.module.css";

const previewSubjects = [
  { code: "ENT 211", title: "Entrepreneurship and Innovation" },
  { code: "ANA 201", title: "Basic Anatomy" },
];

const previewTabs = [
  ["Organized", "0"],
  ["Past questions", "0"],
  ["Unorganized", "0"],
  ["All documents", "0"],
];

function Resources() {
  return (
    <div className={styles.page}>
      <section className={styles.hero}>
        <div className={styles.heroCopy}>
          <span className={styles.eyebrow}>YOUR STUDY LIBRARY</span>
          <h1>Keep the useful close.</h1>
          <p>Upload your course materials and RxCT will help keep them organized.</p>
          <div className={styles.heroActions}>
            <button className={styles.primaryAction} type="button">
              <i className="fa-solid fa-cloud-arrow-up" aria-hidden="true" />
              Upload documents
            </button>
            <span>200L · harmattan</span>
          </div>
        </div>

        <aside className={styles.heroAside}>
          <span className={styles.heroLabel}>
            <i className="fa-solid fa-book-open" aria-hidden="true" /> SUGGESTIONS
          </span>
          {previewSubjects.map((subject) => (
            <div className={styles.courseSuggestion} key={subject.code}>
              <strong>{subject.code}</strong>
              <small>{subject.title}</small>
            </div>
          ))}
        </aside>
      </section>

      <section className={styles.resumeSection}>
        <div>
          <span className={styles.sectionKicker}>LAST RESOURCE SESSION</span>
          <h2>Pick up where you left off</h2>
          <p>Your recent documents will appear here once you open a resource.</p>
        </div>
        <span className={styles.resumePlaceholder}>
          <i className="fa-regular fa-clock" aria-hidden="true" />
        </span>
      </section>

      <section className={styles.libraryShell} aria-label="Your resource library">
        <div className={styles.libraryToolbar}>
          <div>
            <span className={styles.sectionKicker}>YOUR LIBRARY</span>
            <h2>Resources &amp; documents</h2>
          </div>
          <label className={styles.search}>
            <i className="fa-solid fa-magnifying-glass" aria-hidden="true" />
            <input type="search" placeholder="Search your library" aria-label="Search your library" readOnly />
          </label>
        </div>

        <div className={styles.libraryTabs} aria-label="Library sections">
          {previewTabs.map(([label, count], index) => (
            <button
              type="button"
              key={label}
              className={index === 0 ? styles.activeTab : ""}
              aria-current={index === 0 ? "page" : undefined}
            >
              {label}<span>{count}</span>
            </button>
          ))}
        </div>

        <div className={styles.libraryContent}>
          <div className={styles.emptyState}>
            <div className={styles.emptyIcon}>
              <i className="fa-regular fa-folder-open" aria-hidden="true" />
            </div>
            <div>
              <span className={styles.emptyEyebrow}>A SPACE FOR YOUR MATERIALS</span>
              <h3>Your library is ready.</h3>
              <p>Lecture notes, textbooks, handouts and past questions will live here.</p>
            </div>
          </div>
        </div>
      </section>

      <div className={styles.libraryActions} aria-label="Library actions">
        <div className={styles.librarySecondaryActions}>
          <button className={styles.librarySecondaryAction} type="button">
            <i className="fa-solid fa-arrow-up-from-bracket" aria-hidden="true" />
            Import
          </button>
          <button className={styles.librarySecondaryAction} type="button">
            <i className="fa-solid fa-arrow-down-to-bracket" aria-hidden="true" />
            Export
          </button>
        </div>
        <button className={styles.primaryAction} type="button">
          <i className="fa-solid fa-cloud-arrow-up" aria-hidden="true" />
          Upload documents
        </button>
      </div>
    </div>
  );
}

export default Resources;

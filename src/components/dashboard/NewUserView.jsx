import SectionHeading from "./SectionHeading";
import StartAction from "./StartAction";
import styles from "./Dashboard.module.css";

function NewUserView() {
  return (
    <section className={styles.startSection} aria-labelledby="start-title">
      <SectionHeading
        id="start-title"
        eyebrow="Start here"
        title="Choose what you want to do"
      />

      <div className={styles.startActions}>
        <StartAction
          icon="fa-pills"
          tone="medicineAction"
          title="Browse medicines"
          description="Explore medicine sections, sources, and Nigerian brand names."
          action="Open Medicines"
          to="/medicines"
        />
      </div>
    </section>
  );
}

export default NewUserView;

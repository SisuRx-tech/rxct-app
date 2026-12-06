import { OAU_PHARMD_COURSES } from "./oauPharmdCourses.js";
import { OAU_PHARMD_COURSE_KNOWLEDGE } from "./oauPharmdCourseKnowledge.js";

// Subject identity is independent of course-code identity. Course codes are
// used only to attach verified curriculum context; they are never folder names.
const DEFINITIONS = [
  { id:"anatomy", name:"Anatomy", aliases:["human anatomy","gross anatomy","neuroanatomy"], courseCodes:["ANA 201","ANA 202","ANA 203"], keywords:["anatomical terminology","body planes","organ systems","musculoskeletal system","gross anatomy","regional anatomy","neuroanatomy","brainstem","spinal cord"] },
  { id:"histology", name:"Histology", aliases:["microscopic anatomy","tissue biology"], courseCodes:["ANA 203"], keywords:["tissue structure","epithelial tissue","connective tissue","muscle tissue","nervous tissue","histology slides","microscopic tissue identification","exocrine glands"] },
  { id:"physiology", name:"Physiology", aliases:["human physiology","neurophysiology"], courseCodes:["PIO 201","PIO 202"], keywords:["homeostasis","cardiac cycle","blood pressure","renal physiology","respiratory mechanics","neurophysiology","muscle physiology","endocrine physiology","membrane transport"] },
  { id:"biochemistry", name:"Biochemistry", aliases:["medical biochemistry","biological chemistry"], courseCodes:["BCH 201","BCH 202"], keywords:["amino acids","protein structure","glycolysis","lipid metabolism","nucleic acids","DNA replication","protein synthesis","metabolism","enzymes"] },
  { id:"pharmaceutics", name:"Pharmaceutics", aliases:["physical pharmaceutics","pharmaceutical technology","pharmaceutical preparations","dispensing","pharmacy practice","extemporaneous dispensing"], courseCodes:["PCT 201","PCT 202","PCT 203","PCT 204","PCT 301","PCT 302","PCT 303","PCT 304","PCT 306","PCT 401","PCT 402","PCT 501","PCT 601","PCT 603"], keywords:["dosage forms","formulation","granulation","tablet compression","capsule filling","rheology","emulsions","suspensions","drug delivery systems","sterile products","pharmaceutical manufacturing","prescription reading","dispensing procedure","medicine labels","extemporaneous preparation","compounding","inpatient dispensing","outpatient dispensing"] },
  { id:"pharmaceutical-chemistry", name:"Pharmaceutical Chemistry", aliases:["medicinal chemistry","organic pharmaceutical chemistry","inorganic pharmaceutical chemistry"], courseCodes:["PCH 201","PCH 202","PCH 301","PCH 302","PCH 401","PCH 402","PCH 501","PCH 502","PCH 601"], keywords:["aromaticity","benzene substitution","stereochemistry","heterocyclic compounds","drug synthesis","structure activity relationship","medicinal chemistry","coordination compounds","pharmaceutical impurities"] },
  { id:"pharmaceutical-analysis", name:"Pharmaceutical Analysis", aliases:["analytical pharmacy","instrumental analysis","pharmaceutical quality analysis"], courseCodes:["PCH 302","PCH 401","PCH 501"], keywords:["qualitative analysis","quantitative analysis","limit tests","spectroscopy","chromatography","HPLC","NMR","mass spectrometry","drug assay","analytical calibration"] },
  { id:"pharmacokinetics", name:"Pharmacokinetics", aliases:["clinical pharmacokinetics","biopharmaceutics","drug disposition"], courseCodes:["CLI 301","CLI 504"], keywords:["drug absorption","drug distribution","drug metabolism","drug elimination","bioavailability","bioequivalence","drug clearance","compartment models","therapeutic drug monitoring","dose individualisation"] },
  { id:"pharmacognosy", name:"Pharmacognosy", aliases:["natural products","medicinal plants","herbal drugs"], courseCodes:["PCG 201","PCG 301","PCG 302","PCG 401","PCG 402","PCG 501","PCG 502"], keywords:["crude drugs","plant taxonomy","plant morphology","fixed oils","gums","mucilages","phytochemicals","alkaloids","glycosides","herbarium","medicinal plant extraction"] },
  { id:"pharmaceutical-microbiology", name:"Pharmaceutical Microbiology", aliases:["microbiology","medical microbiology","microbial pharmacy"], courseCodes:["PHM 201","PHM 301","PHM 501","PHM 502"], keywords:["bacterial cell","bacterial spores","culture media","microbial enumeration","fungi","viruses","parasitology","microbial contamination","sterilization","antimicrobial resistance","fermentation"] },
  { id:"clinical-pharmacy", name:"Clinical Pharmacy", aliases:["pharmaceutical care","patient-oriented pharmacy","clinical pharmacy practice"], courseCodes:["CLI 401","CLI 502","CLI 503","CLI 601","CLI 602","CLI 603","CLI 604"], keywords:["patient medication profile","medication history","patient counselling","drug therapy monitoring","pharmaceutical care","ward rounds","clinical case presentation","medication review"] },
  { id:"pharmacotherapeutics", name:"Pharmacotherapeutics", aliases:["therapeutics","rational drug therapy"], courseCodes:["CLI 501","CLI 604"], keywords:["rational drug therapy","therapeutic outcomes","cardiovascular therapeutics","renal therapeutics","infectious diseases","paediatric therapeutics","geriatric therapeutics","disease management"] },
  { id:"pathology", name:"Pathology", aliases:["general pathology","human pathology"], courseCodes:["PAT 401","PAT 402","PAT 502"], keywords:["cell injury","necrosis","apoptosis","inflammation","tissue repair","neoplasia","haemodynamic disorders","infectious disease pathology"] },
  { id:"immunology", name:"Immunology", aliases:["pharmaceutical immunology","immune science"], courseCodes:["CLI 402"], keywords:["antigens","antibodies","antigen antibody reactions","immunisation","vaccines","allergy","immune response"] },
  { id:"toxicology", name:"Toxicology", aliases:["clinical toxicology","poison science"], courseCodes:["PHA 404"], keywords:["poisoning","drug toxicity","plant poisoning","heavy metals","chelating agents","pesticides","poison management","toxicants"] },
  { id:"pharmacy-law-ethics", name:"Pharmacy Law & Ethics", aliases:["pharmacy legislation","professional ethics"], courseCodes:["SAP 401"], keywords:["NAFDAC","NDLEA","PCN","drug regulation","pharmacy law","poisons law","professional registration","dispensing regulations"] },
  { id:"pharmacy-administration", name:"Pharmacy Administration", aliases:["pharmacy management","pharmacy business"], courseCodes:["SAP 301","SAP 501"], keywords:["pharmacy management","personnel management","leadership","business planning","procurement","inventory control","financial records","pharmacy enterprise"] },
  { id:"public-health", name:"Public Health", aliases:["public health pharmacy","pharmacoepidemiology"], courseCodes:["CLI 606"], keywords:["epidemiology","primary health care","communicable diseases","noncommunicable diseases","sample size","public health education","health promotion"] },
  { id:"pharmaceutical-biotechnology", name:"Pharmaceutical Biotechnology", aliases:["biotechnology","biopharmaceuticals"], courseCodes:["BTG 401","BTG 501","BTG 601"], keywords:["recombinant DNA","PCR","monoclonal antibodies","gene therapy","recombinant insulin","pharmacogenetics","pharmacogenomics","vaccine production"] },
  { id:"pharmacoeconomics", name:"Pharmacoeconomics", aliases:["health economics","economic evaluation"], courseCodes:["SAP 502"], keywords:["cost minimisation","cost effectiveness","cost utility","cost benefit analysis","healthcare costs","health economics"] },
  { id:"research-statistics", name:"Research & Biostatistics", aliases:["biostatistics","research methodology","pharmacy research"], courseCodes:["PSM 402","PAA 602"], keywords:["study design","sampling","hypothesis testing","ANOVA","regression","correlation","research dissertation","statistical analysis"] },
  { id:"nutrition", name:"Nutrition", aliases:["clinical nutrition","nutritional support"], courseCodes:["CLI 403"], keywords:["amino acids","total parenteral nutrition","nutritional products","enteral nutrition","parenteral nutrition"] },
  { id:"pharmacology", name:"Pharmacology", aliases:["general pharmacology","systemic pharmacology","neuropharmacology"], courseCodes:[], keywords:["pharmacodynamics","drug receptors","agonists","antagonists","dose response","signal transduction","cholinergic receptors","adrenergic receptors","autonomic pharmacology","cardiovascular pharmacology","CNS pharmacology"] },
  { id:"pharmacogenomics", name:"Pharmacogenomics", aliases:["pharmacogenetics","personalised medicine"], courseCodes:["BTG 601"], keywords:["genotyping","phenotyping","genetic variation","drug metabolising enzymes","interindividual drug response","personalised medicine"] },
  { id:"veterinary-pharmacy", name:"Veterinary Pharmacy", aliases:["veterinary medicine","animal medicines"], courseCodes:["PAA 502"], keywords:["veterinary formulation","animal medicines","ruminant diseases","poultry diseases","fish diseases","veterinary antibiotics"] },
  { id:"radiopharmacy", name:"Radiopharmacy", aliases:["radiopharmaceuticals","nuclear pharmacy"], courseCodes:["PCH 601"], keywords:["radioactivity","radioactive decay","radioisotopes","nuclear medicine","radiation safety","radiotherapy"] },
  { id:"pharmacy-informatics", name:"Pharmacy Informatics", aliases:["drug informatics","epharmacy","digital pharmacy"], courseCodes:["PAA 504","SAP 504"], keywords:["electronic dispensing","electronic prescriptions","pharmacy EMR","drug information services","drug information centres","health information technology"] },
];

const courseByCode = new Map(OAU_PHARMD_COURSES.map((course) => [course.code, course]));

export const RXCT_SUBJECTS = Object.freeze(DEFINITIONS.map((definition) => {
  const curriculumCourses = definition.courseCodes
    .map((code) => courseByCode.get(code))
    .filter(Boolean);
  const curriculumTopics = definition.courseCodes.flatMap((code) =>
    OAU_PHARMD_COURSE_KNOWLEDGE[code]?.topics || [],
  );
  return Object.freeze({
    ...definition,
    curriculumCourses: Object.freeze(curriculumCourses.map((course) => Object.freeze({
      id: course.id,
      title: course.title,
      level: course.level,
      semester: course.semester,
    }))),
    curriculumTopics: Object.freeze([...new Set([...definition.keywords, ...curriculumTopics])]),
    curriculumStatus: curriculumCourses.length ? "curriculum-aligned" : "external-reference",
  });
}));

export const RXCT_SUBJECT_BY_ID = Object.freeze(
  Object.fromEntries(RXCT_SUBJECTS.map((subject) => [subject.id, subject])),
);

export function getSubjectById(id) {
  if (RXCT_SUBJECT_BY_ID[id]) return RXCT_SUBJECT_BY_ID[id];
  if (typeof id === "string" && id.startsWith("external-")) {
    const name = id.slice("external-".length).split("-").filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
    return Object.freeze({
      id,
      name: name || "Additional Subject",
      aliases: [],
      keywords: [],
      curriculumCourses: [],
      curriculumTopics: [],
      curriculumStatus: "external-reference",
    });
  }
  return null;
}

export function getSubjectForCourseId(courseId) {
  const matches = RXCT_SUBJECTS.filter((subject) =>
    subject.curriculumCourses.some((course) => course.id === courseId),
  );
  return matches.length === 1 ? matches[0] : null;
}

export function getSubjectForCourse(course) {
  if (!course) return null;
  const codePrefix = String(course.code || "").trim().split(/\s+/)[0].toUpperCase();
  const title = String(course.title || "").toLowerCase();
  if (codePrefix === "PCT") return getSubjectById("pharmaceutics");
  const titleRules = [
    [/biopharmaceutics|pharmacokinetic/, "pharmacokinetics"],
    [/histolog/, "histology"],
    [/neuroanatomy|anatomy/, "anatomy"],
    [/molecular biology/, "external-molecular-biology"],
    [/pharmaceutical analysis|drug quality assurance|quality assurance|quality control/, "pharmaceutical-analysis"],
    [/radiopharmaceutical/, "radiopharmacy"],
    [/medicinal chemistry|drug design|physical pharmaceutical chemistry|inorganic pharmaceutical chemistry|organic pharmaceutical chemistry/, "pharmaceutical-chemistry"],
    [/pharmacotherapeutics/, "pharmacotherapeutics"],
    [/clinical pharmacy|pharmaceutical care/, "clinical-pharmacy"],
    [/clinical pharmacokinetic/, "pharmacokinetics"],
    [/veterinary pharmacy|veterinary medicine/, "veterinary-pharmacy"],
    [/electronic pharmacy|pharmacy informatics/, "pharmacy-informatics"],
    [/pharmacoeconomic|health economics/, "pharmacoeconomics"],
    [/pharmacy law|professional ethics|pharmacy legislation/, "pharmacy-law-ethics"],
    [/pharmacy management|pharmacy administration|administrative pharmacy|social and administrative pharmacy/, "pharmacy-administration"],
    [/public health|pharmacoepidemiology/, "public-health"],
    [/pharmacogenomics|pharmacogenetics/, "pharmacogenomics"],
    [/pharmaceutical biotechnology|biopharmaceutical/, "pharmaceutical-biotechnology"],
    [/pharmacognosy|natural products|medicinal plants/, "pharmacognosy"],
    [/pharmaceutical microbiology|microbiology/, "pharmaceutical-microbiology"],
    [/toxicology|poison science/, "toxicology"],
    [/immunology/, "immunology"],
    [/pathology/, "pathology"],
    [/physiology/, "physiology"],
    [/biochemistry/, "biochemistry"],
    [/nutrition/, "nutrition"],
    [/research methodology|biostatistics|project/, "research-statistics"],
    [/pharmaceutics|dispensing|pharmaceutical preparations/, "pharmaceutics"],
  ];
  for (const [pattern, subjectId] of titleRules) {
    if (!pattern.test(title)) continue;
    return getSubjectById(subjectId);
  }
  const matches = RXCT_SUBJECTS.filter((subject) =>
    subject.curriculumCourses.some((candidate) => candidate.id === course.id),
  );
  return matches.length === 1 ? matches[0] : null;
}

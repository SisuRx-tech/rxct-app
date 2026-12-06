/**
 * RxCT organizer eval harness
 *
 * Runs a folder of real documents through the SAME recognition code the app
 * uses (recognizeSubject + canSilentlyPlace) and scores it against a label sheet.
 * Nothing is uploaded anywhere. Everything runs locally in Node.
 *
 * Usage (from the project root):
 *   node eval/run-eval.mjs <docs-folder> <labels.csv> [--profile=part2]
 *
 * labels.csv (first row is a header):
 *   filename,course
 *   lecture 5.pdf,Pharmacology
 *   ANA201 notes.docx,Anatomy
 *
 * "course" can be a subject name or id from src/data/rxctSubjects.js.
 *
 * Two passes are scored side by side:
 *   AS-APP  = exactly the text the app sees today (PDF page 1, first docx
 *             paragraph, first pptx slide, 1,500 chars max)
 *   MORE    = the same classifier given more text (first pages / whole file,
 *             6,000 chars max). If MORE scores much higher, the classifier is
 *             not the main problem. The tiny upload-time glimpse is.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";

import { RXCT_SUBJECTS } from "../src/data/rxctSubjects.js";
import { recognizeSubject } from "../src/services/subjectRecognition.js";
import { canSilentlyPlace } from "../src/services/organizeRunPolicy.js";
import {
  ORGANIZE_SAMPLE_PAGE_CHARS,
  buildPdfSample,
  classifyOfficeSampleKind,
  classifyPdfSampleKind,
  pickSamplePages,
  sampleText,
} from "../src/services/organizeSample.js";
import {
  getDocumentFormat,
  extractDocumentGlimpse,
  extractDocumentContent,
} from "../src/services/documentExtraction.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const AS_APP_CHARS = 1_500;
const SCANNED_THRESHOLD = 180;

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const norm = (value = "") =>
  String(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function parseCsv(text) {
  const rows = [];
  let cells = [];
  let current = "";
  let quoted = false;

  text = text.replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      cells.push(current.trim());
      current = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && text[i + 1] === "\n") i++;
      cells.push(current.trim());
      if (cells.some((cell) => cell.length)) rows.push(cells);
      cells = [];
      current = "";
    } else {
      current += char;
    }
  }

  if (quoted) throw new Error("Malformed CSV: unterminated quoted field");

  if (current.length || cells.length) {
    cells.push(current.trim());
    if (cells.some((cell) => cell.length)) rows.push(cells);
  }

  return rows;
}

function resolveSubject(label) {
  const key = norm(label);
  return (
    RXCT_SUBJECTS.find((subject) => norm(subject.id) === key || norm(subject.name) === key) || null
  );
}

async function readPdfText(bytes, { maxPages, maxChars, adaptive }) {
  const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
  const doc = await task.promise;
  try {
    const pageCount = Number(doc.numPages) || 1;
    const readPage = async (n) => {
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        return (content.items || [])
          .map((item) => String(item.str || "").trim())
          .filter(Boolean)
          .join(" ");
      } finally {
        page.cleanup?.();
      }
    };

    const pages = [];
    if (adaptive) {
      // Mirrors libraryPreparation.worker.js: page 1, plus page 2 only when
      // page 1 has under 200 characters.
      const first = await readPage(1);
      pages.push(first);
      if (pageCount > 1 && first.length < 200) pages.push(await readPage(2));
    } else {
      for (let n = 1; n <= Math.min(maxPages, pageCount); n += 1) pages.push(await readPage(n));
    }
    const text = pages.filter(Boolean).join("\n").replace(/\s+/g, " ").trim().slice(0, maxChars);
    return { text, pageCount };
  } finally {
    await doc.destroy?.();
    await task.destroy?.();
  }
}

function makeFile(filePath, bytes) {
  return {
    name: path.basename(filePath),
    size: bytes.byteLength,
    type: "",
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

/** Text as the app sees it today. */
async function glimpseAsApp(filePath, bytes) {
  const file = makeFile(filePath, bytes);
  const format = getDocumentFormat(file);
  if (format.key === "pdf") {
    const { text } = await readPdfText(bytes, { maxPages: 2, maxChars: AS_APP_CHARS, adaptive: true });
    return { text, kind: text.length >= SCANNED_THRESHOLD ? "text" : "scanned" };
  }
  const glimpse = await extractDocumentGlimpse(file, bytes);
  return { text: glimpse.text || "", kind: glimpse.kind };
}

/** Same classifier, more evidence. */
async function glimpseMore(filePath, bytes) {
  // Same rules the app's organize step uses (src/services/organizeSample.js).
  const file = makeFile(filePath, bytes);
  const format = getDocumentFormat(file);
  if (format.key === "pdf") {
    const task = pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true });
    const doc = await task.promise;
    try {
      const pageTexts = [];
      for (const n of pickSamplePages(doc.numPages)) {
        const page = await doc.getPage(n);
        try {
          const content = await page.getTextContent();
          pageTexts.push((content.items || []).map((i) => String(i.str || "").trim()).filter(Boolean).join(" ").slice(0, ORGANIZE_SAMPLE_PAGE_CHARS * 2));
        } finally {
          page.cleanup?.();
        }
      }
      return { text: buildPdfSample(pageTexts), kind: classifyPdfSampleKind(pageTexts) };
    } finally {
      await doc.destroy?.();
      await task.destroy?.();
    }
  }
  if (["png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff"].includes(format.key)) return { text: "", kind: "scanned" };
  const content = await extractDocumentContent(file, bytes);
  const text = sampleText(content.text);
  return { text, kind: classifyOfficeSampleKind(text) };
}

/**
 * Mirrors classifyPrepared() in src/services/libraryOrganizer.js:
 * a document is only placed when recognition is high-confidence AND the
 * confidence clears the silent-placement threshold.
 */
function classify(filename, text, profile) {
  const recognition = recognizeSubject({ filename, text, visualEvidence: {} }, profile);
  const placed = Boolean(
    recognition.highConfidence && canSilentlyPlace(recognition.confidence) && recognition.best,
  );
  return {
    placed,
    subjectId: placed ? recognition.best.subjectId : null,
    guessId: recognition.best?.subjectId || null,
    guessName: recognition.best?.name || "",
    confidence: recognition.confidence,
    runnerUp: recognition.suggestions?.[1]?.name || "",
  };
}

function outcomeOf(result, expectedId, kind) {
  if (kind === "scanned") return "scanned";
  if (!result.placed) return result.guessId === expectedId ? "unorganized-but-right-guess" : "unorganized";
  return result.subjectId === expectedId ? "correct" : "wrong";
}

const pct = (n, d) => (d ? `${((n / d) * 100).toFixed(0)}%` : "n/a");

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function splitForFilename(filename) {
  const hash = createHash("sha1").update(filename, "utf8").digest();
  return hash.readUInt32BE(0) % 3 === 0 ? "holdout" : "dev";
}

/* -------------------------------------------------------------------------- */
/* Main                                                                       */
/* -------------------------------------------------------------------------- */

async function main() {
  const args = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
  const flags = Object.fromEntries(
    process.argv.slice(2).filter((arg) => arg.startsWith("--")).map((arg) => {
      const [key, value = "true"] = arg.replace(/^--/, "").split("=");
      return [key, value];
    }),
  );
  const [folder, labelsPath] = args;

  if (!folder || !labelsPath) {
    console.error("Usage: node eval/run-eval.mjs <docs-folder> <labels.csv> [--profile=part2] [--only=dev|holdout]");
    process.exit(1);
  }

  if (flags.only && !["dev", "holdout"].includes(flags.only)) {
    console.error("--only must be either dev or holdout");
    process.exit(1);
  }

  const profile = flags.profile ? { part: flags.profile } : {};
  const allLabelRows = parseCsv(await fs.readFile(labelsPath, "utf8")).slice(1);
  const labelRows = allLabelRows.filter(
    ([filename]) => filename && (!flags.only || splitForFilename(filename) === flags.only),
  );
  const records = [];
  const problems = [];

  for (const [filename, courseLabel] of labelRows) {
    if (!filename) continue;
    const subject = resolveSubject(courseLabel);
    if (!subject) {
      problems.push(`Unknown course "${courseLabel}" for ${filename} (use a name or id from rxctSubjects.js)`);
      continue;
    }
    const filePath = path.join(folder, filename);
    let bytes;
    try {
      bytes = new Uint8Array(await fs.readFile(filePath));
    } catch {
      problems.push(`File not found: ${filename}`);
      continue;
    }

    try {
      const asApp = await glimpseAsApp(filePath, bytes);
      const more = await glimpseMore(filePath, bytes);
      const appResult = classify(filename, asApp.text, profile);
      const moreResult = classify(filename, more.text, profile);
      records.push({
        filename,
        split: splitForFilename(filename),
        expected: subject.name,
        expectedId: subject.id,
        appKind: asApp.kind,
        appChars: asApp.text.length,
        appOutcome: outcomeOf(appResult, subject.id, asApp.kind),
        appGuess: appResult.guessName,
        appConfidence: appResult.confidence,
        moreKind: more.kind,
        moreChars: more.text.length,
        moreOutcome: outcomeOf(moreResult, subject.id, more.kind),
        moreGuess: moreResult.guessName,
        moreConfidence: moreResult.confidence,
        moreRunnerUp: moreResult.runnerUp,
      });
    } catch (error) {
      problems.push(`Could not read ${filename}: ${error.message}`);
    }
  }

  /* ---------------------------- Report ---------------------------------- */

  function summarize(rows, key) {
    const count = (value) => rows.filter((r) => r[key] === value).length;
    return {
      correct: count("correct"),
      wrong: count("wrong"),
      unorganized: count("unorganized") + count("unorganized-but-right-guess"),
      scanned: count("scanned"),
    };
  }

  function printSummary(label, rows) {
    const total = rows.length;
    const app = summarize(rows, "appOutcome");
    const more = summarize(rows, "moreOutcome");

    console.log(`\n${label}: ${total} documents`);
    console.log("                        AS-APP          NEW-SAMPLER");
    console.log(`Placed correctly        ${String(app.correct).padEnd(3)} ${pct(app.correct, total).padEnd(8)} ${String(more.correct).padEnd(3)} ${pct(more.correct, total)}`);
    console.log(`Placed WRONG (worst)    ${String(app.wrong).padEnd(3)} ${pct(app.wrong, total).padEnd(8)} ${String(more.wrong).padEnd(3)} ${pct(more.wrong, total)}`);
    console.log(`Left unorganized        ${String(app.unorganized).padEnd(3)} ${pct(app.unorganized, total).padEnd(8)} ${String(more.unorganized).padEnd(3)} ${pct(more.unorganized, total)}`);
    console.log(`Needs Gemini (scanned)  ${String(app.scanned).padEnd(3)} ${pct(app.scanned, total).padEnd(8)} ${String(more.scanned).padEnd(3)} ${pct(more.scanned, total)}`);
  }

  console.log("\nRxCT organizer evaluation");
  for (const split of ["dev", "holdout"]) {
    const rows = records.filter((r) => r.split === split);
    if (rows.length) printSummary(split.toUpperCase(), rows);
  }

  console.log("\nAS-APP is the current upload glimpse. NEW-SAMPLER is organize-time sampling.");
  console.log("'Needs Gemini' files are not scored locally.\n");

  // Per-course breakdown (AS-APP)
  const byCourse = new Map();
  for (const r of records) {
    const row = byCourse.get(r.expected) || { total: 0, correct: 0, wrong: 0, unorganized: 0, scanned: 0 };
    row.total += 1;
    if (r.appOutcome === "correct") row.correct += 1;
    else if (r.appOutcome === "wrong") row.wrong += 1;
    else if (r.appOutcome === "scanned") row.scanned += 1;
    else row.unorganized += 1;
    byCourse.set(r.expected, row);
  }
  console.log("Per course (AS-APP):  correct / wrong / unorganized / scanned");
  for (const [course, row] of [...byCourse.entries()].sort((a, b) => b[1].total - a[1].total)) {
    console.log(`  ${course.padEnd(30)} ${row.correct} / ${row.wrong} / ${row.unorganized} / ${row.scanned}   (of ${row.total})`);
  }

  // Confusions: what real course gets mistaken for what
  const confusions = new Map();
  for (const r of records.filter((x) => x.appOutcome === "wrong")) {
    const key = `${r.expected}  ->  ${r.appGuess}`;
    confusions.set(key, (confusions.get(key) || 0) + 1);
  }
  if (confusions.size) {
    console.log("\nWrong placements (real course -> what RxCT chose):");
    for (const [key, n] of [...confusions.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${n}x  ${key}`);
  }

  // The failures, listed
  const failures = records.filter((r) => ["wrong", "unorganized", "unorganized-but-right-guess"].includes(r.appOutcome));
  if (failures.length) {
    console.log("\nFailures (AS-APP):");
    for (const r of failures.slice(0, 40)) {
      console.log(`  ${r.filename}`);
      console.log(`     real: ${r.expected} | app saw ${r.appChars} chars | guessed: ${r.appGuess || "nothing"} (${r.appConfidence}) | ${r.appOutcome}`);
      if (r.moreOutcome !== r.appOutcome) console.log(`     with more text: ${r.moreOutcome} (${r.moreGuess || "nothing"}, ${r.moreConfidence})`);
    }
    if (failures.length > 40) console.log(`  ...and ${failures.length - 40} more (see results.csv)`);
  }

  if (problems.length) {
    console.log("\nProblems:");
    for (const problem of problems) console.log(`  ! ${problem}`);
  }

  // Save everything to CSV for sorting in a spreadsheet
  const headers = Object.keys(records[0] || { filename: "" });
  const csv = [headers.join(","), ...records.map((r) => headers.map((h) => csvCell(r[h])).join(","))].join("\n");
  const outPath = path.join(__dirname, "results.csv");
  await fs.writeFile(outPath, csv);
  console.log(`\nFull results saved to ${path.relative(process.cwd(), outPath)}\n`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

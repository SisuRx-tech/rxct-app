import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { RXCT_SUBJECTS } from "../src/data/rxctSubjects.js";
import { recognizeSubject } from "../src/services/subjectRecognition.js";

const ROOT = process.cwd();
const DOCS = path.resolve(process.env.RXCT_EVAL_DOCS || path.join(ROOT, "../eval-docs"));
const LABELS = path.join(DOCS, "labels.csv");
const ENDPOINT_NAME = "rxct-document-intelligence";
const BATCH_SIZE = 10;
const PROFILE = { part: "part2" };
const SILENT_THRESHOLD = 90;

function normalize(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function parseCsv(input) {
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows;
}

function splitForFilename(filename) {
  const hash = crypto.createHash("sha1").update(filename).digest("hex");
  return parseInt(hash.slice(0, 8), 16) % 3 === 0 ? "holdout" : "dev";
}

function resolveSubject(label) {
  const wanted = normalize(label);
  return RXCT_SUBJECTS.find((s) =>
    normalize(s.id) === wanted ||
    normalize(s.name) === wanted ||
    (Array.isArray(s.aliases) && s.aliases.some((a) => normalize(a) === wanted))
  );
}

async function loadEnv() {
  for (const file of [".env", ".env.local"]) {
    try {
      const content = await fs.readFile(path.join(ROOT, file), "utf8");
      for (const line of content.split(/\r?\n/)) {
        const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
        if (!match) continue;
        const key = match[1];
        let value = match[2].trim();
        if ((value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
        if (!process.env[key]) process.env[key] = value;
      }
    } catch {}
  }
}

function samplePageNumbers(count) {
  if (count <= 8) return Array.from({ length: count }, (_, i) => i + 1);
  const chosen = new Set([1, 2, 3, 4, count]);
  for (let i = 0; i < 3; i++) {
    chosen.add(Math.max(1, Math.min(count, Math.round(1 + i * (count - 1) / 3))));
  }
  return [...chosen].sort((a, b) => a - b).slice(0, 8);
}

async function extractPdfText(bytes) {
  const task = pdfjs.getDocument({ data: bytes, useSystemFonts: true });
  let pdf;
  try {
    pdf = await task.promise;
    const pageNumbers = samplePageNumbers(pdf.numPages);
    const sections = [];
    for (const pageNumber of pageNumbers) {
      try {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        const text = content.items.map((item) => item.str || "").join(" ").replace(/\s+/g, " ").trim();
        if (text) sections.push(`[Page ${pageNumber}]\n${text}`);
        page.cleanup();
      } catch {}
    }
    return {
      pageCount: pdf.numPages,
      text: sections.join("\n\n").slice(0, 12000),
    };
  } finally {
    try { await pdf?.destroy(); } catch {}
    try { await task.destroy(); } catch {}
  }
}

function csvCell(value) {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

async function hiddenTokenPrompt() {
  if (process.env.RXCT_EVAL_ACCESS_TOKEN) return process.env.RXCT_EVAL_ACCESS_TOKEN;

  if (!stdin.isTTY) throw new Error("No terminal available for secure token input.");
  stdout.write("Paste your Supabase session access token (input hidden): ");

  stdin.setRawMode(true);
  stdin.resume();
  let token = "";
  try {
    for await (const chunk of stdin) {
      for (const char of chunk.toString("utf8")) {
        if (char === "\u0003") throw new Error("Cancelled.");
        if (char === "\r" || char === "\n") {
          stdout.write("\n");
          return token.trim();
        }
        if (char === "\u007f" || char === "\b") token = token.slice(0, -1);
        else token += char;
      }
    }
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
  return token.trim();
}

async function callGeminiBatch(batch, config, token, subjects) {
  const form = new FormData();
  const documents = batch.map((doc) => ({
    id: doc.id,
    filename: doc.filename,
    content_hash: doc.contentHash,
    existing_text: doc.text,
    pages: [],
  }));

  form.append("payload", JSON.stringify({
    action: "understand_batch",
    pass_level: "pass2",
    subjects,
    documents,
  }));

  const started = Date.now();
  const response = await fetch(`${config.url}/functions/v1/${ENDPOINT_NAME}`, {
    method: "POST",
    headers: {
      apikey: config.anonKey,
      Authorization: `Bearer ${token}`,
    },
    body: form,
  });
  const elapsedMs = Date.now() - started;
  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(`Gemini function returned HTTP ${response.status}: ${JSON.stringify(body).slice(0, 1200)}`);
  }
  if (body.error) throw new Error(String(body.error));

  return { body, elapsedMs };
}

async function main() {
  await loadEnv();

  const url = process.env.VITE_SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error("Missing VITE_SUPABASE_URL or VITE_SUPABASE_ANON_KEY in local .env/.env.local.");
  }

  const labels = parseCsv(await fs.readFile(LABELS, "utf8"));
  const rows = labels.slice(1).filter((r) => r[0] && splitForFilename(r[0]) === "dev");
  const subjects = RXCT_SUBJECTS.map(({ id, name }) => ({ id, name }));
  const token = await hiddenTokenPrompt();
  if (!token) throw new Error("No access token supplied.");

  console.log(`\nGemini evaluation — DEV ONLY`);
  console.log(`Documents labelled for dev: ${rows.length}`);
  console.log(`Subject catalogue entries: ${subjects.length}`);
  console.log("Preparing sampled text...\n");

  const prepared = [];
  const excluded = [];
  for (const [filename, label] of rows) {
    const subject = resolveSubject(label);
    if (!subject) {
      excluded.push({ filename, reason: `Unknown label: ${label}` });
      continue;
    }

    const filePath = path.join(DOCS, filename);
    try {
      const bytes = new Uint8Array(await fs.readFile(filePath));
      if (path.extname(filename).toLowerCase() !== ".pdf") {
        excluded.push({ filename, reason: "Non-PDF: not handled by this text-only harness" });
        continue;
      }

      const extracted = await extractPdfText(bytes);
      if (!extracted.text.trim()) {
        excluded.push({ filename, reason: "No extractable text; scanned/image-only document" });
        continue;
      }

      const contentHash = crypto.createHash("sha256").update(bytes).digest("hex");
      prepared.push({
        id: `eval-${contentHash.slice(0, 24)}`,
        filename,
        expected: subject.name,
        expectedId: subject.id,
        contentHash,
        text: extracted.text,
        pageCount: extracted.pageCount,
        chars: extracted.text.length,
      });
      console.log(`Prepared: ${filename} (${extracted.text.length} chars)`);
    } catch (error) {
      excluded.push({ filename, reason: `Read/extraction error: ${error.message}` });
    }
  }

  console.log(`\nPrepared ${prepared.length}; excluded ${excluded.length}.`);
  if (!prepared.length) throw new Error("No text-bearing dev PDFs available to evaluate.");

  const results = [];
  let totalLatency = 0;
  let cacheHits = 0;
  let cacheMisses = 0;

  for (let offset = 0; offset < prepared.length; offset += BATCH_SIZE) {
    const batch = prepared.slice(offset, offset + BATCH_SIZE);
    console.log(`\nGemini batch ${Math.floor(offset / BATCH_SIZE) + 1}: ${batch.length} documents`);

    const { body, elapsedMs } = await callGeminiBatch(batch, { url, anonKey }, token, subjects);
    totalLatency += elapsedMs;
    cacheHits += Number(body.cacheHits || 0);
    cacheMisses += Number(body.cacheMisses || 0);

    const returned = Array.isArray(body.results) ? body.results : [];
    for (const doc of batch) {
      const item = returned.find((r) => r.id === doc.id);
      if (!item) {
        results.push({
          ...doc, status: "missing-result", guess: "", guessConfidence: "",
          placed: false, finalSubject: "", finalConfidence: "", outcome: "unresolved",
          model: body.model || "",
        });
        console.log(`  No result: ${doc.filename}`);
        continue;
      }

      const evidence = item.evidence || item.classification || item;
      const candidates = Array.isArray(evidence.subjectCandidates) ? evidence.subjectCandidates : [];
      const topCandidate = [...candidates].sort(
        (a, b) => Number(b.confidence || 0) - Number(a.confidence || 0)
      )[0];

      const recognition = recognizeSubject({
        filename: doc.filename,
        text: doc.text,
        visualEvidence: evidence,
      }, PROFILE);

      const placed = Boolean(
        recognition.best &&
        recognition.highConfidence &&
        Number(recognition.confidence) >= Number(recognition.placementThreshold ?? SILENT_THRESHOLD)
      );

      const finalId = placed ? recognition.best.subjectId : "";
      const outcome = placed
        ? finalId === doc.expectedId ? "correct" : "wrong"
        : "unresolved";

      const record = {
        ...doc,
        status: item.status || "returned",
        guess: topCandidate?.name || topCandidate?.subject || "",
        guessConfidence: topCandidate?.confidence ?? "",
        placed,
        finalSubject: placed ? recognition.best.name : recognition.best?.name || "",
        finalConfidence: recognition.confidence,
        outcome,
        model: body.model || item.model || "",
        cacheHit: Boolean(item.cacheHit),
        latencyMs: elapsedMs,
      };
      results.push(record);

      console.log(
        `  ${outcome.toUpperCase().padEnd(10)} ${doc.filename} → ` +
        `${record.finalSubject || "no placement"} (${record.finalConfidence})`
      );
    }
  }

  const correct = results.filter((r) => r.outcome === "correct").length;
  const wrong = results.filter((r) => r.outcome === "wrong").length;
  const unresolved = results.filter((r) => r.outcome === "unresolved").length;
  const placed = correct + wrong;

  console.log("\n========== GEMINI + RXCT DEV RESULTS ==========");
  console.log(`Text-bearing dev documents: ${prepared.length}`);
  console.log(`Correct silent placements:  ${correct}`);
  console.log(`Wrong silent placements:    ${wrong}`);
  console.log(`Unresolved / not placed:    ${unresolved}`);
  console.log(`Silent placement precision: ${placed ? (correct / placed * 100).toFixed(1) : "N/A"}%`);
  console.log(`Dev coverage:               ${(correct / prepared.length * 100).toFixed(1)}%`);
  console.log(`Cache hits / misses:        ${cacheHits} / ${cacheMisses}`);
  console.log(`Total request latency:      ${(totalLatency / 1000).toFixed(1)}s`);
  console.log(`Excluded from text test:    ${excluded.length}`);

  if (wrong) {
    console.log("\nWRONG SILENT PLACEMENTS — investigate these first:");
    for (const r of results.filter((x) => x.outcome === "wrong")) {
      console.log(`  ${r.filename}: expected ${r.expected}, placed ${r.finalSubject}`);
    }
  }

  if (excluded.length) {
    console.log("\nEXCLUDED — not scored:");
    for (const item of excluded) console.log(`  ${item.filename}: ${item.reason}`);
  }

  const output = path.join(DOCS, "gemini-dev-results.csv");
  const headers = [
    "filename", "expected", "status", "guess", "guessConfidence",
    "placed", "finalSubject", "finalConfidence", "outcome",
    "model", "cacheHit", "latencyMs", "chars", "pageCount",
  ];
  const csv = [
    headers.join(","),
    ...results.map((r) => headers.map((h) => csvCell(r[h])).join(",")),
  ].join("\n");
  await fs.writeFile(output, csv);

  console.log(`\nDetailed results: ${output}`);
  console.log("Holdout was not read or evaluated.");
}

main().catch((error) => {
  console.error("\nEVALUATION FAILED:", error.message);
  process.exitCode = 1;
});

import assert from "node:assert/strict";
import {
  buildContentSignature,
  hasMeaningfulDocumentText,
  isCautiousNearDuplicate,
  normalizeDocumentContent,
} from "./documentIdentity.js";

assert.equal(hasMeaningfulDocumentText("[PDF_PAGE 1]\n[PDF_PAGE 2]\n"), false);
assert.equal(hasMeaningfulDocumentText("[PDF_PAGE 1]\n" + "pharmacology principles ".repeat(8)), true);

const base = Array.from({ length: 80 }, (_, index) =>
  `Topic ${index}: pharmacokinetic clearance and therapeutic drug monitoring principles.`
).join("\n");

const withPageNumbers = `1\n${base}\n2\n`;
assert.equal(
  normalizeDocumentContent(base),
  normalizeDocumentContent(withPageNumbers),
);

const sameContent = buildContentSignature(base);
assert.equal(isCautiousNearDuplicate(sameContent, sameContent), true);

const revised = `${base}\nAdditional revised section on renal dose adjustment and hepatic impairment.`;
assert.equal(isCautiousNearDuplicate(sameContent, buildContentSignature(revised)), true);

const sharedIntroduction = `${Array.from({ length: 12 }, () =>
  "This introductory pharmacy material defines general pharmaceutical terminology."
).join(" ")} ${Array.from({ length: 80 }, (_, index) =>
  `Distinct topic ${index}: formulation rheology and non Newtonian flow measurements.`
).join(" ")}`;
const differentDocument = `${Array.from({ length: 12 }, () =>
  "This introductory pharmacy material defines general pharmaceutical terminology."
).join(" ")} ${Array.from({ length: 80 }, (_, index) =>
  `Different topic ${index}: bacterial culture media and antimicrobial resistance mechanisms.`
).join(" ")}`;
assert.equal(
  isCautiousNearDuplicate(
    buildContentSignature(sharedIntroduction),
    buildContentSignature(differentDocument),
  ),
  false,
);

import test from "node:test";
import assert from "node:assert/strict";
import {
  DOCUMENT_PIPELINE_STAGES,
  getPipelineStage,
  isPipelineExpired,
  expirePipelineResource,
  isPipelineWorkItem,
  setPipelineStage,
} from "./documentPipeline.js";

test("legacy unfinished records remain processing work", () => {
  const resource = { organizationStatus: "unorganized", pass2Completed: false };
  assert.equal(getPipelineStage(resource), DOCUMENT_PIPELINE_STAGES.SCORED);
  assert.equal(isPipelineWorkItem(resource), true);
});

test("legacy manual records are terminal by explicit student decision", () => {
  const resource = { organizationStatus: "unorganized", assignmentStatus: "manual", pass2Completed: true };
  assert.equal(getPipelineStage(resource), DOCUMENT_PIPELINE_STAGES.UNORGANIZED);
  assert.equal(isPipelineWorkItem(resource), false);
});

test("stage updates are explicit and durable", () => {
  const updated = setPipelineStage({ id: "doc-1" }, DOCUMENT_PIPELINE_STAGES.PROFILED);
  assert.equal(updated.pipelineStage, "profiled");
  assert.ok(updated.pipelineUpdatedAt);
});

test("expired work remains retryable instead of becoming abandoned", () => {
  const old = { pipelineStage: "escalated", pipelineUpdatedAt: new Date(Date.now() - 20 * 60_000).toISOString() };
  assert.equal(isPipelineExpired(old), true);
  const expired = expirePipelineResource(old);
  assert.equal(expired.pipelineStage, DOCUMENT_PIPELINE_STAGES.ESCALATED);
  assert.equal(expired.pipelineReason, "processing-timeout-retryable");
  assert.equal(expired.pass2Completed, false);
  assert.equal(isPipelineWorkItem(expired), true);
});

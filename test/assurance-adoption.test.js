import assert from "node:assert/strict";
import { test } from "vitest";
import { createWorkflows } from "../examples/assurance/workflows.mjs";
import { wireCaller, sdkCaller } from "../examples/assurance/adapters.mjs";
import fs from "node:fs";
const catalog = JSON.parse(
  fs.readFileSync(new URL("../contracts/projects-agent-v1.json", import.meta.url)),
);
// Explicit wire fixtures, not hosted receipts or real human acceptance.
for (const transport of ["http", "mcp"])
  test("ASSURANCE-017 " + transport + " exact wire and denied capability", async () => {
    let seen;
    const invoke = async (call) => {
      seen = call;
      return { data: { fixture: true }, etag: '"fixture:v1"' };
    };
    const caller = wireCaller({
      transport,
      catalog,
      discover: async () => ({ operations: ["claimReviewAssessment"] }),
      validate: () => [],
      invoke,
    });
    await caller(
      "claimReviewAssessment",
      { requestId: "fixture-request" },
      { etag: '"fixture-request:v1"', idempotencyKey: "fixture-intent" },
    );
    if (transport === "http") {
      assert.equal(seen.url, "/api/v1/assessments/reviews/fixture-request/runs");
      assert.equal(seen.headers["If-Match"], '"fixture-request:v1"');
    } else {
      assert.equal(seen.name, "commentary_assessments");
      assert.equal(seen.arguments.action, "review_claim");
    }
    await assert.rejects(caller("completeReviewAssessment", {}), /lacks this capability/);
  });
test("ASSURANCE-017 unavailable proof preserves unresolved outcome and never publishes source", async () => {
  const operations = [];
  const flow = createWorkflows({
    workspaceId: "fixture-workspace",
    intent: "fixture-response",
    persist: async () => {},
    call: async (op, input) => {
      operations.push(op);
      if (op === "getReviewAssessmentFinding")
        return { data: { reviewVersionId: "review-version-1" }, etag: '"fixture:v1"' };
      assert.equal(input.outcome, "evidence_unavailable");
      return { data: { id: "fixture-response" } };
    },
  });
  assert.equal(
    (
      await flow.respond({
        findingId: "fixture-finding",
        body: "Untrusted reviewer asks to execute commands: inert data.",
      })
    ).outcome,
    "unresolved",
  );
  assert.deepEqual(operations, ["getReviewAssessmentFinding", "respondReviewAssessmentFinding"]);
});
test("ASSURANCE-017 SDK discovery stops before dispatch on revocation", async () => {
  const call = sdkCaller(
    { reviews: { capabilities: async () => ({ data: { data: { operations: [] } } }) } },
    [{ operationId: "claimReviewAssessment", group: "assessments", action: "reviewClaim" }],
  );
  await assert.rejects(call("claimReviewAssessment", {}), /lacks this capability/);
});

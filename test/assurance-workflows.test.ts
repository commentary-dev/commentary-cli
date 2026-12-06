import { expect, it } from "vitest";
import { runAssuranceWorkflow } from "../src/assurance-commands.js";
import { CliError, ExitCode } from "../src/errors.js";

it("ASSURANCE-017 persists exact retries before sending and stops on lost capabilities", async () => {
  const steps = [
    {
      operationId: "claimReviewAssessment",
      input: { requestId: "request-1" },
      etag: '"request-1:v1"',
      idempotencyKey: "intent-1",
    },
  ];
  let saved: Parameters<typeof runAssuranceWorkflow>[3]["receipt"];
  const keys: unknown[] = [];
  const client = {
    projectOperation: async (operationId: string, input = {}) => {
      if (operationId === "getAssuranceCapabilities")
        return {
          body: { data: { operations: ["claimReviewAssessment"] } },
          etag: null,
          correlationId: null,
          idempotencyReplayed: null,
        };
      keys.push(input);
      throw new CliError("Response lost", ExitCode.Network);
    },
  };
  const options = {
    timeoutMs: 1000,
    onReceipt: async (value: NonNullable<typeof saved>) => {
      saved = value;
    },
  };
  await expect(runAssuranceWorkflow(client, "assessReview", steps, options)).rejects.toMatchObject({
    exitCode: ExitCode.Network,
  });
  await expect(
    runAssuranceWorkflow(client, "assessReview", steps, { ...options, receipt: saved! }),
  ).rejects.toMatchObject({ exitCode: ExitCode.Network });
  expect(keys).toHaveLength(2);
  expect(saved!.acknowledged).toBe(0);
  await expect(
    runAssuranceWorkflow(
      client,
      "assessReview",
      [{ ...steps[0]!, input: { requestId: "other" } }],
      {
        ...options,
        receipt: saved!,
      },
    ),
  ).rejects.toMatchObject({ code: "version_conflict" });
});

it("ASSURANCE-017 missing capability and cancellation never become success", async () => {
  const client = {
    projectOperation: async () => ({
      body: { data: { operations: [] } },
      etag: null,
      correlationId: null,
      idempotencyReplayed: null,
    }),
  };
  const steps = [{ operationId: "getReviewAgentAssessment", input: { requestId: "request-1" } }];
  const options = { timeoutMs: 1000, onReceipt: async () => {} };
  await expect(runAssuranceWorkflow(client, "assessReview", steps, options)).rejects.toMatchObject({
    code: "capability_unsupported",
  });
  const controller = new AbortController();
  controller.abort();
  await expect(
    runAssuranceWorkflow(client, "assessReview", steps, {
      ...options,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ exitCode: ExitCode.Interrupted });
});

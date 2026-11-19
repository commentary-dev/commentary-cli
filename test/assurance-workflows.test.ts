import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../src/cli.js";
import { expect, it } from "vitest";
import { runAssuranceWorkflow } from "../src/assurance-commands.js";
import { CliError, ExitCode } from "../src/errors.js";

it("ASSURANCE-017 persists exact retries before sending and stops on lost capabilities", async () => {
  const steps = [
    {
      operationId: "claimAssessment",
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
          body: { data: { operations: ["claimAssessment"] } },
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
  await expect(runAssuranceWorkflow(client, "assess", steps, options)).rejects.toMatchObject({
    exitCode: ExitCode.Network,
  });
  await expect(
    runAssuranceWorkflow(client, "assess", steps, { ...options, receipt: saved! }),
  ).rejects.toMatchObject({ exitCode: ExitCode.Network });
  expect(keys).toHaveLength(2);
  expect(saved!.acknowledged).toBe(0);
  await expect(
    runAssuranceWorkflow(client, "assess", [{ ...steps[0]!, input: { requestId: "other" } }], {
      ...options,
      receipt: saved!,
    }),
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
  const steps = [{ operationId: "evaluateChangeCompletion", input: { changeId: "change-1" } }];
  const options = { timeoutMs: 1000, onReceipt: async () => {} };
  await expect(
    runAssuranceWorkflow(client, "checkReadiness", steps, options),
  ).rejects.toMatchObject({ code: "capability_unsupported" });
  const controller = new AbortController();
  controller.abort();
  await expect(
    runAssuranceWorkflow(client, "checkReadiness", steps, {
      ...options,
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ exitCode: ExitCode.Interrupted });
});

it.each([
  { currentOutcome: "indeterminate", current: true, usable: false, expected: 10 },
  { currentOutcome: "allowed", current: false, usable: false, expected: 10 },
  { currentOutcome: "allowed", current: true, usable: true, expected: 0 },
])(
  "ASSURANCE-017 release explanations preserve readiness exit status: $currentOutcome/$current",
  async ({ expected, ...state }) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "commentary-readiness-"));
    try {
      const file = path.join(cwd, "steps.json");
      await writeFile(
        file,
        JSON.stringify({
          steps: [
            {
              operationId: "explainReleaseCandidate",
              input: { candidateId: "candidate-1", evaluationId: "evaluation-1" },
            },
          ],
        }),
      );
      let errors = "";
      const code = await runCli(
        [
          "--token",
          "fixture-token",
          "--workspace",
          "workspace-1",
          "--base-url",
          "https://commentary.test",
          "--json",
          "assurance",
          "check-readiness",
          "--file",
          file,
          "--receipt",
          path.join(cwd, "receipt.json"),
        ],
        {
          cwd,
          stdout: { write: () => undefined },
          stderr: {
            write: (value) => {
              errors += String(value);
            },
          },
          fetchImpl: async (input) =>
            Response.json({
              data: String(input).endsWith("/capabilities")
                ? { operations: ["explainReleaseCandidate"] }
                : {
                    ...state,
                    deploymentAuthority: "unavailable",
                    requirements: [],
                    evaluation: {
                      id: "evaluation-1",
                      candidateId: "candidate-1",
                      candidateSha256: "a".repeat(64),
                      environment: "production",
                      policyVersions: [],
                      requirements: [],
                      exceptionRefs: [],
                      dependencies: [],
                      coverage: "unknown",
                      evaluatedAt: "2026-11-18T00:00:00Z",
                      evaluatorVersion: "release-v1",
                      outcome: "allowed",
                      inputsSha256: "b".repeat(64),
                      diagnosticOnly: true,
                    },
                  },
            }),
        },
      );
      expect(code, errors).toBe(expected);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

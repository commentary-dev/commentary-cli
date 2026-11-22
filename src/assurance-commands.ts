import { readFile, writeFile, rename } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Command } from "commander";
import catalog from "./projects-contract.json" with { type: "json" };
import { PROJECT_OPERATIONS, validateProjectInput } from "./project-payload.js";
import { makeClient, type CommandRuntime, type GlobalOptions } from "./commands.js";
import type { CommentaryApiClient } from "./api-client.js";
import { readAgentPayload, writeAgentResponse } from "./agent-command-helpers.js";
import { CliError, ExitCode } from "./errors.js";

type Step = {
  operationId: string;
  input: Record<string, unknown>;
  etag?: string;
  idempotencyKey?: string;
};
type Receipt = { version: number; workflow: string; steps: Step[]; acknowledged: number };
type Options = GlobalOptions & {
  file?: string;
  stdin?: boolean;
  receipt: string;
  timeoutMs: string;
};

/** Finite transport orchestration. No command in reviewer prose is executable. */
export async function runAssuranceWorkflow(
  client: Pick<CommentaryApiClient, "projectOperation">,
  workflow: string,
  steps: Step[],
  options: {
    receipt?: Receipt;
    timeoutMs: number;
    signal?: AbortSignal | undefined;
    onReceipt: (value: Receipt) => Promise<void>;
  },
) {
  const allowed = catalog.workflows[workflow as keyof typeof catalog.workflows] as
    | readonly string[]
    | undefined;
  if (
    !allowed ||
    !Array.isArray(steps) ||
    !steps.length ||
    steps.length > 20 ||
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 3600000
  )
    throw new CliError(
      "Choose a workflow with 1 to 20 exact steps and a bounded timeout.",
      ExitCode.Usage,
    );
  const plan = structuredClone(steps);
  const operations = plan.map((step) => {
    const op = PROJECT_OPERATIONS.find((op) => op.operationId === step.operationId);
    if (
      !op ||
      !allowed.includes(op.operationId) ||
      op.humanOnly ||
      (op.ifMatch && !step.etag) ||
      (op.idempotencyKey && !step.idempotencyKey)
    )
      throw new CliError("Step is unavailable or lacks exact retry controls.", ExitCode.Validation);
    validateProjectInput(op.inputSchema, step.input);
    return op;
  });
  const receipt: Receipt = options.receipt
    ? structuredClone(options.receipt)
    : { version: 1, workflow, steps: plan, acknowledged: 0 };
  if (
    receipt.version !== 1 ||
    receipt.workflow !== workflow ||
    !isDeepStrictEqual(receipt.steps, plan) ||
    !Number.isSafeInteger(receipt.acknowledged) ||
    receipt.acknowledged < 0 ||
    receipt.acknowledged > plan.length
  )
    throw new CliError("Receipt differs from the exact workflow intent.", ExitCode.StaleRevision, {
      code: "version_conflict",
    });
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, options.timeoutMs);
  const stopped = () => {
    if (controller.signal.aborted)
      throw new CliError(
        options.signal?.aborted ? "Workflow interrupted." : "Workflow timed out.",
        options.signal?.aborted ? ExitCode.Interrupted : ExitCode.Timeout,
      );
  };
  try {
    stopped();
    const caps = await client.projectOperation("getAssuranceCapabilities", {
      signal: controller.signal,
    });
    const data = caps.body.data as { operations?: string[] } | undefined;
    if (
      !Array.isArray(data?.operations) ||
      plan.some((step) => !data.operations!.includes(step.operationId))
    )
      throw new CliError(
        "Server does not advertise this authorized capability.",
        ExitCode.Validation,
        { code: "capability_unsupported" },
      );
    const results = [];
    for (const [index, step] of plan.entries()) {
      if (index < receipt.acknowledged && index !== plan.length - 1) continue;
      stopped();
      await options.onReceipt(structuredClone(receipt));
      const op = operations[index]!;
      const params: Record<string, string> = {};
      const input = { ...step.input };
      for (const match of op.path.matchAll(/\{(\w+)\}/gu)) {
        params[match[1]!] = String(input[match[1]!]);
        delete input[match[1]!];
      }
      const result = await client.projectOperation(op.operationId, {
        params,
        ...(op.method === "GET"
          ? {
              query: Object.fromEntries(
                Object.entries(input).map(([key, value]) => [
                  key,
                  typeof value === "object" ? JSON.stringify(value) : String(value),
                ]),
              ),
            }
          : { body: input }),
        etag: step.etag,
        idempotencyKey: step.idempotencyKey,
        signal: controller.signal,
      });
      stopped();
      validateProjectInput(op.outputSchema, result.body);
      results.push(result);
      receipt.acknowledged = Math.max(receipt.acknowledged, index + 1);
      await options.onReceipt(structuredClone(receipt));
    }
    return { receipt, results };
  } catch (error) {
    stopped();
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  }
}

export function addAssuranceCommands(program: Command, runtime: CommandRuntime) {
  const root = program
    .command("assurance")
    .description(
      "Resumable Changes, Review guides, expectations and release diagnostic workflows. Receipts contain protected context; keep them private.",
    );
  for (const workflow of Object.keys(catalog.workflows)) {
    root
      .command(workflow === "checkReadiness" ? "check-readiness" : workflow)
      .description(
        "Run exact canonical steps. Human Decisions require the eligible browser path; readiness is diagnostic.",
      )
      .option("--file <path>", "Exact JSON steps, including ETags and retry identities.")
      .option("--stdin", "Read the same plan from standard input.")
      .requiredOption(
        "--receipt <path>",
        "Private durable retry receipt; resume with identical intent.",
      )
      .option("--timeout-ms <ms>", "Total workflow budget.", "60000")
      .action(async function (this: Command) {
        const options = this.optsWithGlobals<Options>();
        const payload = await readAgentPayload(runtime, options);
        const location = path.resolve(runtime.cwd, options.receipt);
        let receipt: Receipt | undefined;
        try {
          receipt = JSON.parse(await readFile(location, "utf8")) as Receipt;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        // Reserve a private receipt before any remote operation. An uncertain
        // response resumes by replaying the same server-side idempotency keys.
        if (!receipt)
          await writeFile(
            location,
            `${JSON.stringify({ version: 1, workflow, steps: payload.steps, acknowledged: 0 })}\n`,
            { flag: "wx", mode: 0o600 },
          );
        const client = await makeClient(runtime, options);
        const interruption = new AbortController();
        const interrupt = () => interruption.abort();
        process.once("SIGINT", interrupt);
        process.once("SIGTERM", interrupt);
        const result = await runAssuranceWorkflow(client, workflow, payload.steps as Step[], {
          ...(receipt ? { receipt } : {}),
          timeoutMs: Number(options.timeoutMs),
          signal: runtime.signal
            ? AbortSignal.any([runtime.signal, interruption.signal])
            : interruption.signal,
          onReceipt: async (value) => {
            const pending = `${location}.pending`;
            await writeFile(pending, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
            await rename(pending, location);
          },
        }).finally(() => {
          process.removeListener("SIGINT", interrupt);
          process.removeListener("SIGTERM", interrupt);
        });
        const final = result.results.at(-1)!;
        writeAgentResponse(runtime, options, { ...final, body: { data: result } });
        const data = final.body.data as
          | {
              outcome?: string;
              canComplete?: boolean;
              currentOutcome?: string;
              current?: boolean;
              usable?: boolean;
            }
          | undefined;
        const ready =
          data?.canComplete === true ||
          data?.outcome === "allowed" ||
          (data?.currentOutcome === "allowed" && data.current === true && data.usable === true);
        if (workflow === "checkReadiness" && !ready)
          throw new CliError(
            "Readiness is blocked or indeterminate; no deployment authority was issued.",
            ExitCode.TerminalNegative,
          );
      });
  }
}

import type { Command } from "commander";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { makeClient, type CommandRuntime, type GlobalOptions } from "./commands.js";
import { writeAgentResponse } from "./agent-command-helpers.js";
import { CliError, ExitCode } from "./errors.js";

type Options = GlobalOptions & {
  review?: string;
  decision?: string;
  pass?: string;
  knowledge?: string;
  suggestion?: string;
  draft?: string;
  project?: string;
  interaction?: string;
  thread?: string;
  cursor?: string;
  limit?: string;
  timeout?: string;
};

function scope(options: Options) {
  const values = [
    ["review", options.review],
    ["decisions", options.decision],
    ["decision_pass", options.pass],
    ["knowledge", options.knowledge],
    ["knowledge_suggestion", options.suggestion],
    ["draft_review", options.draft],
    ["project", options.project],
    ["interaction", options.interaction],
    ["thread", options.thread],
  ].filter(([, id]) => Boolean(id));
  if (values.length > 1)
    throw new CliError("Choose one communication resource filter.", ExitCode.Usage);
  const [kind, resourceId] = values[0] ?? [];
  return { kind, resourceId };
}

function scoped(command: Command) {
  return command
    .option("--review <id>")
    .option("--decision <id>")
    .option("--pass <id>")
    .option("--knowledge <id>", "Knowledge workspace ID.")
    .option("--suggestion <id>", "Exact Knowledge suggestion ID.")
    .option("--draft <id>")
    .option("--project <id>")
    .option("--interaction <id>")
    .option("--thread <id>");
}

function timeout(value: string | undefined) {
  if (!value) return 300000;
  const match = /^(\d+)(ms|s|m|h)$/u.exec(value);
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60000, h: 3600000 };
  const duration = match ? Number(match[1]) * units[match[2]!]! : NaN;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 3600000)
    throw new CliError("Choose a timeout from 1ms to 1h (for example 5m).", ExitCode.Usage);
  return duration;
}

export function addCommunicationCommands(program: Command, runtime: CommandRuntime) {
  const group = program
    .command("messages")
    .description("Discover and follow human and agent communication.");
  for (const action of ["check", "wait", "watch"] as const) {
    const command = scoped(
      group
        .command(action)
        .description(
          action === "check"
            ? "Check outstanding messages."
            : "Wait for the first relevant message batch.",
        ),
    )
      .option("--cursor <cursor>", "Resume an opaque continuation.")
      .option("--limit <count>", "Page size, 1–100.");
    if (action !== "check")
      command.option("--timeout <duration>", "Total waiting budget (default 5m).");
    command.action(async function (this: Command) {
      const options = this.optsWithGlobals<Options>();
      const client = await makeClient(runtime, options);
      const target = scope(options);
      let cursor = options.cursor;
      const deadline = Date.now() + (action === "check" ? 0 : timeout(options.timeout));
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once("SIGINT", stop);
      const signal = runtime.signal
        ? AbortSignal.any([runtime.signal, controller.signal])
        : controller.signal;
      const runtimeId = randomUUID();
      let retryDelay = 500;
      try {
        while (true) {
          if (signal.aborted)
            throw new CliError("Communication wait canceled.", ExitCode.Interrupted);
          const remaining = Math.max(0, deadline - Date.now());
          const response = await client
            .agentOperation("communicationRead", {
              query: {
                action: action === "check" ? "check" : "wait",
                ...target,
                cursor,
                limit: options.limit,
                waitMs: Math.min(10000, remaining),
                ...(action === "check" ? {} : { runtimeId }),
              },
              signal:
                action === "check"
                  ? signal
                  : AbortSignal.any([signal, AbortSignal.timeout(remaining + 1000)]),
            })
            .catch(async (error: unknown) => {
              if (signal.aborted)
                throw new CliError("Communication wait canceled.", ExitCode.Interrupted);
              if (
                action === "check" ||
                !(error instanceof CliError) ||
                !(
                  error.retryable ||
                  error.status === 429 ||
                  error.exitCode === ExitCode.Network ||
                  error.exitCode === ExitCode.Server
                )
              )
                throw error;
              const pause = Math.max(retryDelay, error.retryAfterMs ?? 0);
              if (Date.now() + pause >= deadline) throw error;
              retryDelay = Math.min(retryDelay * 2, 5000);
              await delay(pause, undefined, { signal });
              return null;
            });
          if (!response) continue;
          retryDelay = 500;
          const page = response.body.data as {
            items?: unknown[];
            hasMore?: boolean;
            nextCursor?: string;
            outcome?: string;
          };
          if (
            action === "check" ||
            page.items?.length ||
            page.outcome === "canceled" ||
            Date.now() >= deadline
          ) {
            const timedOut =
              action !== "check" &&
              !page.items?.length &&
              !page.hasMore &&
              page.outcome !== "canceled" &&
              Date.now() >= deadline;
            writeAgentResponse(
              runtime,
              options,
              timedOut
                ? { ...response, body: { ...response.body, data: { ...page, outcome: "timeout" } } }
                : response,
            );
            return;
          }
          if (page.hasMore && (!page.nextCursor || page.nextCursor === cursor))
            throw new CliError("Communication continuation did not advance.", ExitCode.Server);
          cursor = page.nextCursor;
        }
      } finally {
        process.removeListener("SIGINT", stop);
      }
    });
  }
  for (const action of ["follow", "unfollow"] as const)
    scoped(group.command(action).description(`${action} an authorized resource.`)).action(
      async function (this: Command) {
        const options = this.optsWithGlobals<Options>(),
          target = scope(options);
        if (!target.kind) throw new CliError("Choose a communication resource.", ExitCode.Usage);
        const client = await makeClient(runtime, options);
        writeAgentResponse(
          runtime,
          options,
          await client.agentOperation("communicationWrite", { body: { action, ...target } }),
        );
      },
    );
  for (const action of ["following", "status"] as const)
    scoped(group.command(action).description("Inspect authorized communication state.")).action(
      async function (this: Command) {
        const options = this.optsWithGlobals<Options>(),
          client = await makeClient(runtime, options);
        writeAgentResponse(
          runtime,
          options,
          await client.agentOperation("communicationRead", {
            query: { action, ...scope(options) },
          }),
        );
      },
    );
  for (const action of ["ack", "failure"] as const)
    group
      .command(action)
      .argument("<deliveryId>")
      .description("Record an exact delivery disposition.")
      .action(async function (this: Command, deliveryId: string) {
        const options = this.optsWithGlobals<Options>(),
          client = await makeClient(runtime, options);
        writeAgentResponse(
          runtime,
          options,
          await client.agentOperation("communicationWrite", { body: { action, deliveryId } }),
        );
      });
}

import { setTimeout as sleep } from "node:timers/promises";
import { Option, type Command } from "commander";
import type { AgentOperation, AgentRequest, ReviewDecisionOrigin } from "./agent-api.js";
import { readAgentPayload, writeAgentResponse } from "./agent-command-helpers.js";
import { makeClient, type CommandRuntime, type GlobalOptions } from "./commands.js";
import { CliError, ExitCode } from "./errors.js";

type Options = GlobalOptions & {
  id?: string;
  scope?: "review" | "knowledge" | "decisions";
  revision?: string;
  audience?: "public" | "private";
  expectedVersion?: string;
  search?: string;
  project?: string;
  cursor?: string;
  before?: string;
  after?: string;
  at?: string;
  assigned?: boolean;
  compact?: boolean;
  file?: string;
  stdin?: boolean;
  idempotencyKey?: string;
  correlationId?: string;
};

type DecisionState = {
  phase: string;
  revision: number;
  fingerprint: string;
  supersededBy?: string | null;
  outcome?: { id: string; revision: number; fingerprint: string } | null;
};

function command(parent: Command, name: string, description: string) {
  return parent
    .command(name)
    .description(description)
    .option("--correlation-id <id>", "Request correlation id.");
}

function version(value: string, field: string) {
  const number = Number(value);
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(number))
    throw new CliError(`${field} requires a positive integer.`, ExitCode.Usage);
  return number;
}

function retryPayload(command: Command, payload = true) {
  command.requiredOption("--idempotency-key <key>", "Reuse for an identical retry.");
  if (payload)
    command
      .option("--file <path>", "Read the JSON payload from a file.")
      .option("--stdin", "Read the JSON payload from standard input.");
  return command;
}

function retryKey(options: Options) {
  const key = options.idempotencyKey ?? "";
  if (!/^[\w.:-]{1,200}$/u.test(key))
    throw new CliError(
      "Use a retry key of 1–200 letters, digits, dots, colons, underscores or hyphens.",
      ExitCode.Usage,
    );
  return key;
}

async function request(
  runtime: CommandRuntime,
  options: Options,
  operation: AgentOperation,
  input: AgentRequest,
) {
  const client = await makeClient(runtime, options);
  const response = await client.agentOperation(operation, {
    ...input,
    correlationId: options.correlationId,
    unknownReplay: input.body !== undefined,
  });
  writeAgentResponse(runtime, options, response);
}

function conversationHost(command: Command) {
  return command
    .addOption(
      new Option("--scope <host>", "Conversation host.")
        .choices(["review", "knowledge", "decisions"])
        .makeOptionMandatory(),
    )
    .requiredOption("--id <id>", "Review ID, Knowledge workspace ID, or Decision case ID.")
    .option("--revision <id>", "Required exact Review revision.");
}

function conversationQuery(options: Options) {
  if ((options.scope === "review") !== Boolean(options.revision))
    throw new CliError("Supply --revision for a Review conversation.", ExitCode.Usage);
  return {
    scope: options.scope,
    id: options.id,
    revision: options.revision,
    workspaceId:
      options.scope === "knowledge" ? (options.workspace ?? options.id) : options.workspace,
    audience: options.audience,
  };
}

export function addWorkspaceWorkflowCommands(program: Command, runtime: CommandRuntime) {
  const conversation = program
    .command("conversation")
    .description("Read and write scoped Review, Knowledge and Decision conversations.");
  for (const name of ["list", "invitations", "read"] as const) {
    const subcommand = conversationHost(
      command(
        conversation,
        name,
        {
          list: "List authorized threads.",
          invitations: "Read invitations for the registered agent.",
          read: "Read one conversation thread.",
        }[name],
      ),
    )
      .addOption(
        new Option("--audience <audience>", "Select the Review room audience.").choices([
          "public",
          "private",
        ]),
      )
      .option("--after <cursor>", "Continue from the previous response.");
    if (name === "read")
      subcommand
        .argument("<thread-id>")
        .option("--before <cursor>", "Read an older page.")
        .option("--at <message-id>", "Read around the triggering message.");
    subcommand.action(async function (this: Command, thread?: string) {
      const options = this.optsWithGlobals<Options>();
      if ([options.before, options.after, options.at].filter(Boolean).length > 1)
        throw new CliError("Choose one of --before, --after, or --at.", ExitCode.Usage);
      await request(runtime, options, "conversationRead", {
        query: {
          ...conversationQuery(options),
          thread: name === "read" ? thread : undefined,
          view: name === "invitations" ? "invitations" : undefined,
          before: options.before,
          after: options.after,
          at: options.at,
        },
      });
    });
  }
  for (const name of ["start", "reply"] as const) {
    const subcommand = conversationHost(
      retryPayload(
        command(
          conversation,
          name,
          name === "start" ? "Start a shared thread." : "Reply or return a structured draft.",
        ),
      ),
    );
    if (name === "reply") subcommand.argument("<thread-id>");
    subcommand.action(async function (this: Command, thread?: string) {
      const options = this.optsWithGlobals<Options>();
      const query = conversationQuery(options);
      const payload = await readAgentPayload(runtime, options, 60_000);
      if (name === "start" && payload.audience === "private")
        throw new CliError("Start private conversations in the application.", ExitCode.Validation);
      await request(runtime, options, "conversationWrite", {
        query,
        body: {
          ...payload,
          action: name === "start" ? "start" : "send",
          ...(name === "reply" ? { thread } : {}),
          retry: retryKey(options),
        },
      });
    });
  }

  const knowledge = program
    .command("knowledge")
    .description("Read cited guidance and handle Knowledge curation work.");
  command(knowledge, "search", "Find authorized guidance by title, path or source metadata.")
    .argument("<query>")
    .option("--project <id>", "Filter by Project.")
    .action(async function (this: Command, search: string) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "knowledgeRead", {
        query: { search, project: options.project },
      });
    });
  command(knowledge, "get", "Read an artifact at an exact Git revision.")
    .argument("<artifact-id>")
    .requiredOption("--revision <commit>", "Exact Git commit.")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "knowledgeRead", {
        query: { view: "artifact", id, revision: options.revision },
      });
    });
  command(knowledge.command("map"), "export", "Return the authorized relationship map as JSON.")
    .option("--search <query>", "Filter title, path or source metadata.")
    .option("--project <id>", "Filter by Project.")
    .action(async function (this: Command) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "knowledgeRead", {
        query: { view: "map", search: options.search, project: options.project },
      });
    });
  command(knowledge.command("suggestion"), "get", "Read an authorized suggestion and its history.")
    .argument("<suggestion-id>")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "knowledgeRead", { query: { view: "suggestion", id } });
    });
  retryPayload(
    command(knowledge, "claim", "Claim approved Knowledge work assigned to this agent."),
    false,
  ).action(async function (this: Command) {
    const options = this.optsWithGlobals<Options>();
    await request(runtime, options, "knowledgeWrite", {
      body: { action: "claim" },
      idempotencyKey: retryKey(options),
    });
  });
  retryPayload(
    command(knowledge, "suggest", "Suggest a change against an exact artifact revision."),
  )
    .argument("<artifact-id>")
    .requiredOption("--revision <commit>", "Exact source revision for the suggestion.")
    .action(async function (this: Command, artifact: string) {
      const options = this.optsWithGlobals<Options>();
      const payload = await readAgentPayload(runtime, options, 20_000);
      await request(runtime, options, "knowledgeWrite", {
        body: { ...payload, action: "create", artifact, revision: options.revision },
        idempotencyKey: retryKey(options),
      });
    });
  retryPayload(
    command(knowledge, "report", "Report a result using the assignment lease in the JSON payload."),
  )
    .argument("<suggestion-id>")
    .requiredOption("--expected-version <number>", "Current assignment version.")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      const payload = await readAgentPayload(runtime, options, 20_000);
      await request(runtime, options, "knowledgeWrite", {
        body: {
          ...payload,
          action: "result",
          id,
          version: version(options.expectedVersion!, "--expected-version"),
        },
        idempotencyKey: retryKey(options),
      });
    });
}

export function addDecisionCaseCommands(decision: Command, runtime: CommandRuntime) {
  const passes = decision.command("pass").description("Author and read guided Decision passes.");
  command(passes, "get", "Read the current guided pass, including exact revision status.")
    .argument("<pass-id>")
    .option("--compact", "Return current state without history or the full upcoming list.")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "decisionPassRead", {
        query: { id, view: options.compact ? "compact" : undefined },
      });
    });
  retryPayload(
    command(passes, "create", "Create a pass with ordered steps and optional Markdown notes."),
  ).action(async function (this: Command) {
    const options = this.optsWithGlobals<Options>();
    const payload = await readAgentPayload(runtime, options, 48_000);
    await request(runtime, options, "decisionPassWrite", {
      body: { ...payload, action: "create" },
      idempotencyKey: retryKey(options),
    });
  });
  retryPayload(command(passes, "update", "Replace upcoming steps and explain the change."))
    .argument("<pass-id>")
    .requiredOption("--expected-version <number>", "Current guided pass version.")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      const payload = await readAgentPayload(runtime, options, 48_000);
      await request(runtime, options, "decisionPassWrite", {
        body: {
          ...payload,
          action: "update",
          id,
          version: version(options.expectedVersion!, "--expected-version"),
        },
        idempotencyKey: retryKey(options),
      });
    });
  retryPayload(
    command(
      decision,
      "agreement",
      "Create a native Decision draft for one exact plan and its expectations.",
    ),
    false,
  )
    .argument("<reviewId>")
    .requiredOption("--revision <id>", "Exact Review publication.")
    .option("--open", "Open the Decision immediately.")
    .action(async function (this: Command, reviewId: string) {
      const options = this.optsWithGlobals<Options & { open?: boolean }>();
      const revision = options.revision!;
      if ([reviewId, revision].some((value) => !/^\S{1,180}$/u.test(value)))
        throw new CliError("Use exact Decision origin IDs up to 180 characters.", ExitCode.Usage);
      const origin: ReviewDecisionOrigin = { surface: "plan-agreement", reviewId, revision };
      await request(runtime, options, "decisionCaseWrite", {
        idempotencyKey: retryKey(options),
        body: {
          action: "create",
          open: options.open ?? false,
          terms: {
            question: "Agree to this plan?",
            context: "Review " + reviewId,
            start: "approve",
            origin,
            proposalId: "plan",
            alternatives: [
              {
                id: "plan",
                title: "Agree",
                terms:
                  "Agree to the plan, Intent and included expectations in Review revision " +
                  revision +
                  ".",
              },
            ],
          },
        },
      });
    });
  const cases = decision
    .command("case")
    .description("Read and contribute to workspace Decision cases.");
  command(cases, "list", "List authorized cases or assigned questions.")
    .option("--assigned", "Return unanswered questions for this agent.")
    .option("--project <id>", "Filter by Project.")
    .option("--search <query>", "Search case titles.")
    .option("--cursor <cursor>", "Continue from the previous page.")
    .action(async function (this: Command) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "decisionCaseRead", {
        query: {
          view: options.assigned ? "assigned" : undefined,
          project: options.project,
          q: options.search,
          cursor: options.cursor,
        },
      });
    });
  command(cases, "get", "Read an authorized case and its current proposal.")
    .argument("<case-id>")
    .option("--compact", "Return only the current case state and response summary.")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      await request(runtime, options, "decisionCaseRead", {
        query: { id, view: options.compact ? "compact" : undefined },
      });
    });
  retryPayload(
    command(
      cases,
      "create",
      "Create a Decision draft from exact terms, including origin and ordered comparison alternatives.",
    ),
  ).action(async function (this: Command) {
    const options = this.optsWithGlobals<Options>();
    const payload = await readAgentPayload(runtime, options, 95_000);
    await request(runtime, options, "decisionCaseWrite", {
      body: { ...payload, action: "create", open: false },
      idempotencyKey: retryKey(options),
    });
  });
  retryPayload(command(cases, "import", "Import or update a register of Decision drafts.")).action(
    async function (this: Command) {
      const options = this.optsWithGlobals<Options>();
      const payload = await readAgentPayload(runtime, options, 95_000);
      await request(runtime, options, "decisionCaseWrite", {
        body: { ...payload, action: "import" },
        idempotencyKey: retryKey(options),
      });
    },
  );
  for (const name of ["open", "amend", "contribute", "report", "report-effect"] as const) {
    const subcommand = retryPayload(
      command(
        cases,
        name,
        {
          open: "Open a draft and send its requests.",
          amend: "Amend a proposal against its current case version.",
          contribute: "Give evidence, an answer or a recommendation on the exact proposal.",
          report: "Report work released by an exact outcome.",
          "report-effect": "Report the source revision that implements an exact Decision effect.",
        }[name],
      ),
      name !== "open",
    )
      .argument("<case-id>")
      .requiredOption("--expected-version <number>", "Current case version.");
    if (name === "contribute")
      subcommand.requiredOption("--revision <number>", "Exact proposal revision.");
    subcommand.action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options>();
      const payload = name === "open" ? {} : await readAgentPayload(runtime, options, 95_000);
      await request(runtime, options, "decisionCaseWrite", {
        body: {
          ...payload,
          action: name === "report-effect" ? "report_effect" : name,
          id,
          version: version(options.expectedVersion!, "--expected-version"),
          ...(name === "contribute" ? { revision: version(options.revision!, "--revision") } : {}),
        },
        idempotencyKey: retryKey(options),
      });
    });
  }
  command(cases, "wait", "Wait for the committed outcome on one exact proposal revision.")
    .argument("<case-id>")
    .requiredOption("--outcome", "Wait for an authoritative outcome.")
    .requiredOption("--revision <number>", "Exact proposal revision.")
    .option("--timeout <seconds>", "Total deadline, 1–3600 seconds.", "60")
    .option("--poll-interval <ms>", "Time between reads, 250–60000 ms.", "2000")
    .action(async function (this: Command, id: string) {
      const options = this.optsWithGlobals<Options & { timeout: string; pollInterval: string }>();
      const revision = version(options.revision!, "--revision");
      const seconds = version(options.timeout, "--timeout");
      if (seconds > 3600)
        throw new CliError("--timeout must be between 1 and 3600.", ExitCode.Usage);
      const timeout = seconds * 1000;
      const interval = version(options.pollInterval, "--poll-interval");
      if (interval < 250 || interval > 60_000)
        throw new CliError("--poll-interval must be between 250 and 60000.", ExitCode.Usage);
      const deadline = AbortSignal.timeout(timeout);
      const interrupted = new AbortController();
      const interrupt = () => interrupted.abort();
      const signal = AbortSignal.any([
        deadline,
        interrupted.signal,
        ...(runtime.signal ? [runtime.signal] : []),
      ]);
      process.once("SIGINT", interrupt);
      try {
        const client = await makeClient(runtime, options);
        while (true) {
          signal.throwIfAborted();
          const response = await client.agentOperation<{ data: { decision: DecisionState } }>(
            "decisionCaseRead",
            {
              query: { id },
              signal,
              correlationId: options.correlationId,
            },
          );
          signal.throwIfAborted();
          const state = response.body?.data?.decision;
          if (
            !state ||
            typeof state.fingerprint !== "string" ||
            !Number.isSafeInteger(state.revision)
          )
            throw new CliError("The server did not return the exact Decision state.", ExitCode.Api);
          if (state.revision !== revision || state.phase === "superseded" || state.supersededBy)
            throw new CliError(
              "The expected Decision revision is stale or superseded. Read the current case.",
              ExitCode.StaleRevision,
            );
          if (["rejected", "withdrawn", "cancelled", "expired"].includes(state.phase))
            throw new CliError(`Decision case reached ${state.phase}.`, ExitCode.TerminalNegative);
          if (state.phase === "resolved") {
            if (
              !state.outcome?.id ||
              state.outcome.revision !== revision ||
              state.outcome.fingerprint !== state.fingerprint
            )
              throw new CliError(
                "The server did not return an outcome bound to the expected proposal.",
                ExitCode.Api,
              );
            writeAgentResponse(runtime, options, response);
            return;
          }
          await sleep(interval, undefined, { signal });
        }
      } catch (error) {
        if (interrupted.signal.aborted || runtime.signal?.aborted)
          throw new CliError("Decision case wait was interrupted.", ExitCode.Interrupted);
        if (deadline.aborted) throw new CliError("Decision case wait timed out.", ExitCode.Timeout);
        throw error;
      } finally {
        process.removeListener("SIGINT", interrupt);
      }
    });
}

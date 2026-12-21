import type { Command } from "commander";
import { makeClient, type CommandRuntime, type GlobalOptions } from "./commands.js";
import { readAgentPayload } from "./agent-command-helpers.js";
import { writeJson, writeText } from "./output.js";
import { CliError, ExitCode } from "./errors.js";
import type { ReviewRef } from "./types.js";

export function roomOptions(command: Command) {
  command
    .option("--cite <json>", "Exact ReviewRoomCitation JSON object.")
    .option("--request-agent <id>", "Mention one agent on a cited work message.")
    .option("--reply-to <id>", "Return a draft against the original work request.")
    .option("--work-kind <kind>", "contribute, challenge, investigate or synthesize.");
}
export function roomPayload(options: Record<string, unknown>, body: Record<string, unknown>) {
  if (!options.cite && !options.requestAgent && !options.replyTo && !options.workKind) return;
  if (typeof options.cite !== "string" || body.citations !== undefined || body.action !== "send")
    throw new CliError("Use --cite once on a send payload without citations.", ExitCode.Usage);
  let target: unknown;
  try {
    target = JSON.parse(options.cite);
  } catch {
    throw new CliError("--cite requires a JSON citation.", ExitCode.Usage);
  }
  body.citations = [target];
  if (!options.requestAgent && !options.replyTo && !options.workKind) return;
  if (
    Boolean(options.requestAgent) === Boolean(options.replyTo) ||
    body.work !== undefined ||
    body.mentions !== undefined ||
    typeof body.message !== "string" ||
    !body.thread ||
    !["contribute", "challenge", "investigate", "synthesize"].includes(String(options.workKind))
  )
    throw new CliError(
      "Supply thread, message, --work-kind and one of --request-agent or --reply-to. Omit work and mentions.",
      ExitCode.Usage,
    );
  if (options.requestAgent) {
    body.mentions = [options.requestAgent];
    body.message = String(options.workKind) + ": " + body.message;
  } else {
    body.mentions = [];
    body.work = {
      phase: "draft",
      kind: options.workKind,
      target,
      requestId: options.replyTo,
      title: body.title,
      body: body.message,
    };
    delete body.title;
  }
}
export function addReviewCollaborationCommands(program: Command, runtime: CommandRuntime) {
  const group = program
    .command("collaboration")
    .description("Read or configure collaboration on any review source.");
  for (const action of ["code-comments", "code-comment"] as const) {
    group
      .command(action)
      .description(
        action === "code-comments"
          ? "List review threads for an exact source path."
          : "Create a review comment for an exact code range.",
      )
      .option(
        "--file <path>",
        "Read review, filePath and optional code comment data from a JSON file.",
      )
      .option("--stdin", "Read JSON from standard input.")
      .action(async function (this: Command) {
        const opts = this.optsWithGlobals<GlobalOptions & { file?: string; stdin?: boolean }>();
        const body = await readAgentPayload(runtime, opts, 48 * 1024);
        if (
          !body.review ||
          typeof body.review !== "object" ||
          typeof body.filePath !== "string" ||
          !body.filePath
        ) {
          throw new CliError("Provide review and filePath.", ExitCode.Usage);
        }
        const client = await makeClient(runtime, opts);
        const result =
          action === "code-comments"
            ? await client.listCodeComments(body.review as ReviewRef, body.filePath)
            : await client.createCodeComment(body.review as ReviewRef, body);
        if (opts.json) writeJson(runtime.stdout, result);
        else if (!opts.quiet) writeText(runtime.stdout, JSON.stringify(result, null, 2));
      });
  }
  for (const action of [
    "settings",
    "configure",
    "decision",
    "decide",
    "polls",
    "poll",
    "gate",
  ] as const) {
    group
      .command(action)
      .description(
        action === "configure"
          ? "Conditionally update Polls and Consensus settings."
          : "Use the shared review collaboration API.",
      )
      .option(
        "--file <path>",
        "JSON request file; use review, threadId and revision as appropriate.",
      )
      .option("--stdin", "Read JSON from standard input.")
      .action(async function (this: Command) {
        const opts = this.optsWithGlobals<GlobalOptions & { file?: string; stdin?: boolean }>();
        const body = await readAgentPayload(runtime, opts, 48 * 1024);
        const client = await makeClient(runtime, opts);
        if (
          ["configure", "decide"].includes(action) &&
          (!Number.isSafeInteger(body.expectedVersion) || typeof body.operationKey !== "string")
        )
          throw new CliError(
            "expectedVersion and operationKey are required. Retry with the same key and intent.",
            ExitCode.Usage,
          );
        const threadId = typeof body.threadId === "string" ? body.threadId : "";
        if (["decision", "decide"].includes(action) && !threadId)
          throw new CliError("threadId is required.", ExitCode.Usage);
        const result =
          action === "settings"
            ? await client.getReviewSettings(body.review as ReviewRef)
            : action === "configure"
              ? await client.updateReviewSettings(body)
              : action === "decision"
                ? await client.getReviewDecision(threadId)
                : action === "decide"
                  ? await client.mutateReviewDecision(threadId, body)
                  : action === "polls"
                    ? await client.getReviewPolls({
                        ...(body.review ? { review: body.review as ReviewRef } : {}),
                        ...(body.action
                          ? { action: body.action as "get" | "list" | "markdown" }
                          : {}),
                        ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
                        ...(typeof body.pollId === "string" ? { pollId: body.pollId } : {}),
                        ...(typeof body.outcome === "string" ? { outcome: body.outcome } : {}),
                        ...(typeof body.after === "string" ? { after: body.after } : {}),
                      })
                    : action === "poll"
                      ? await client.mutateReviewPoll(body)
                      : await client.getReviewGate(
                          body.review as ReviewRef,
                          String(body.revision ?? ""),
                        );
        if (opts.json) writeJson(runtime.stdout, result);
        else if (!opts.quiet) writeText(runtime.stdout, JSON.stringify(result, null, 2));
      });
  }
}

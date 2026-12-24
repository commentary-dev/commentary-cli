import type { Command } from "commander";
import { isDeepStrictEqual } from "node:util";
import { makeClient, type CommandRuntime, type GlobalOptions } from "./commands.js";
import { readMarkdown, readProjectPayload, validateProjectInput } from "./project-payload.js";
import { pageLimit, writeAgentResponse } from "./agent-command-helpers.js";
import { CliError, ExitCode } from "./errors.js";
import { roomOptions, roomPayload } from "./review-collaboration-commands.js";

type Input = { file?: string; stdin?: boolean; [key: string]: unknown };
export function planningOptions(command: Command, id: string) {
  if (id === "createReview")
    command
      .option("--markdown <file>", "Planning Draft Markdown.")
      .option("--title <title>", "Planning Draft title.");
  if (id === "reviseReview" || id === "createReview")
    command
      .option("--guide <file>", "Guide Markdown including optional ReviewPath blocks.")
      .option("--intent <file>", "Intent narrative Markdown.")
      .option("--plan <file>", "Plan narrative Markdown. Supply plan.title in the payload.");
  if (id === "publishReviewComparison")
    command.option(
      "--markdown <file>",
      "Alternative narrative Markdown. Supply content.title and summary in the payload.",
    );
  if (id === "writeReviewRoom") roomOptions(command);
}

export async function planningPayload(runtime: CommandRuntime, id: string, options: Input) {
  const body: Record<string, unknown> =
    id === "createReview" && options.markdown && !options.file && !options.stdin
      ? {}
      : await readProjectPayload(runtime, options);
  if (id === "writeReviewRoom") roomPayload(options, body);
  if (id !== "createReview" && id !== "reviseReview" && id !== "publishReviewComparison")
    return body;
  function assign(target: Record<string, unknown>, key: string, value: string) {
    if (Object.hasOwn(target, key))
      throw new CliError(
        "Duplicate input for " + key + ". Choose flags or payload.",
        ExitCode.Usage,
      );
    target[key] = value;
  }
  if (typeof options.title === "string") assign(body, "title", options.title);
  if (typeof options.guide === "string")
    assign(body, "purposeMarkdown", await readMarkdown(runtime, options.guide));
  if (id === "createReview" && typeof options.markdown === "string")
    assign(body, "planningNarrative", await readMarkdown(runtime, options.markdown));
  for (const key of ["intent", "plan", "content"]) {
    const file = options[key === "content" ? "markdown" : key];
    if (typeof file !== "string" || (key === "content" && id !== "publishReviewComparison"))
      continue;
    const target = body[key] === undefined ? {} : body[key];
    if (!target || typeof target !== "object" || Array.isArray(target))
      throw new CliError("Expected an object for " + key, ExitCode.Usage);
    assign(target as Record<string, unknown>, "narrative", await readMarkdown(runtime, file));
    body[key] = target;
  }
  return body;
}

type Step = { id: string };
function changes(before: Step[], after: Step[]) {
  const left = new Map(before.map((step) => [step.id, step]));
  const right = new Map(after.map((step) => [step.id, step]));
  const retained = after.filter((step) => left.has(step.id));
  return {
    added: after.filter((step) => !left.has(step.id)).map((step) => step.id),
    removed: before.filter((step) => !right.has(step.id)).map((step) => step.id),
    edited: retained
      .filter((step) => !isDeepStrictEqual(left.get(step.id), step))
      .map((step) => step.id),
    reordered: !isDeepStrictEqual(
      before.filter((step) => right.has(step.id)).map((step) => step.id),
      retained.map((step) => step.id),
    ),
  };
}

export function addPlanningCommands(reviews: Command, runtime: CommandRuntime) {
  const plan = reviews
    .command("plan")
    .description("Read immutable Review publications and compare stable step IDs.");
  plan
    .command("check")
    .description("Check HTTP v1 Review and comparison capabilities for this caller.")
    .option("--write", "Require create, publish and comparison writes too.")
    .action(async function (this: Command) {
      const options = this.optsWithGlobals<GlobalOptions & { write?: boolean }>();
      const client = await makeClient(runtime, options);
      const result = await client.projectOperation("getAssuranceCapabilities", {
        signal: runtime.signal,
      });
      const data = result.body?.data as
        | { contractVersion?: string; operations?: string[] }
        | undefined;
      const required = [
        "getReview",
        "getReviewComparison",
        ...(options.write ? ["createReview", "reviseReview", "publishReviewComparison"] : []),
      ];
      if (
        data?.contractVersion !== "1" ||
        !Array.isArray(data.operations) ||
        !required.every((name) => data.operations!.includes(name))
      )
        throw new CliError(
          "This caller needs HTTP v1 Review and comparison capabilities. Check the endpoint and scopes.",
          ExitCode.Validation,
          { code: "capability_unsupported" },
        );
      validateProjectInput("getAssuranceCapabilitiesOutput", result.body);
      writeAgentResponse(runtime, options, result);
    });
  plan
    .command("progress")
    .description(
      "Read native execution progress and the current mapping revision for an exact plan.",
    )
    .argument("<reviewId>")
    .requiredOption("--revision-id <id>", "Exact Review publication.")
    .action(async function (this: Command, reviewId: string) {
      const options = this.optsWithGlobals<GlobalOptions & { revisionId: string }>();
      const query = { revision: options.revisionId };
      validateProjectInput("getReviewPlanTrackingInput", { reviewId, ...query });
      const client = await makeClient(runtime, options);
      const result = await client.projectOperation("getReviewPlanTracking", {
        params: { reviewId },
        query,
        signal: runtime.signal,
      });
      validateProjectInput("getReviewPlanTrackingOutput", result.body);
      writeAgentResponse(runtime, options, result);
    });
  for (const action of ["map", "track", "unmap"] as const) {
    const command = plan
      .command(action)
      .description(
        {
          map: "Link one plan step to an authorized native Tracker record.",
          track: "Create a checklist Tracker for the selected plan steps.",
          unmap: "Remove the native Tracker mapping from the selected plan steps.",
        }[action],
      )
      .argument("<reviewId>")
      .requiredOption("--revision-id <id>", "Exact Review publication.")
      .requiredOption("--mapping-version <number>", "Current mapping revision from plan progress.")
      .requiredOption("--step <ids...>", "Stable step IDs.")
      .requiredOption("--idempotency-key <key>", "Reuse only for the same mapping intent.");
    if (action === "map")
      command
        .requiredOption("--tracker <id>", "Tracker ID.")
        .requiredOption("--record <id>", "Tracker record ID.");
    command.action(async function (this: Command, reviewId: string) {
      const options = this.optsWithGlobals<
        GlobalOptions & {
          revisionId: string;
          mappingVersion: string;
          step: string[];
          tracker?: string;
          record?: string;
          idempotencyKey: string;
        }
      >();
      if (
        !/^\d+$/u.test(options.mappingVersion) ||
        !/^[\w.:-]{1,128}$/u.test(options.idempotencyKey)
      )
        throw new CliError(
          "Use an exact nonnegative mapping version and retry key.",
          ExitCode.Usage,
        );
      const body = {
        revision: options.revisionId,
        version: Number(options.mappingVersion),
        mode: { map: "link", track: "create", unmap: "remove" }[action],
        steps: options.step,
        ...(action === "map" && { trackerId: options.tracker, recordId: options.record }),
      };
      validateProjectInput("saveReviewPlanTrackingInput", { reviewId, ...body });
      const client = await makeClient(runtime, options);
      const result = await client.projectOperation("saveReviewPlanTracking", {
        params: { reviewId },
        body,
        idempotencyKey: options.idempotencyKey,
        signal: runtime.signal,
      });
      validateProjectInput("saveReviewPlanTrackingOutput", result.body);
      writeAgentResponse(runtime, options, result);
    });
  }
  for (const action of ["compare", "step", "baseline", "coverage"] as const) {
    const command = plan
      .command(action)
      .description(
        {
          compare: "Compare two exact publications, preserving both native records.",
          step: "Read one exact step.",

          baseline: "Read the baseline, Intent and plan for an exact publication.",
          coverage: "Read verification facts for an exact delivery and baseline.",
        }[action],
      )
      .argument("<reviewId>")
      .requiredOption("--revision-id <id>", "Exact Review publication.");
    if (action === "compare") command.requiredOption("--from <id>", "Earlier publication.");
    if (action === "step") command.requiredOption("--step <id>", "Stable step ID.");
    if (action === "coverage")
      command
        .requiredOption("--baseline <id>", "Baseline Review revision.")
        .option("--profile-version <id>")
        .option("--fact <fact>")
        .option("--limit <count>", "1 to 20.", "20")
        .option("--offset <offset>", "0 to 200.", "0");
    command.action(async function (this: Command, reviewId: string) {
      const options = this.optsWithGlobals<GlobalOptions & Record<string, string>>();
      const client = await makeClient(runtime, options);
      async function read(revisionId: string) {
        if (action === "coverage" && !/^\d+$/u.test(options.offset!))
          throw new CliError("Use an integer offset from 0 to 200.", ExitCode.Usage);
        const coverage =
          action === "coverage"
            ? {
                baselineRevisionId: options.baseline,
                profileVersionId: options.profileVersion,
                fact: options.fact,
                offset: Number(options.offset),
                limit: pageLimit(options.limit!, 20),
              }
            : undefined;
        const query = coverage
          ? { revisionId, coverage: JSON.stringify(coverage) }
          : { revisionId, includePlan: true, includeIntent: true };
        validateProjectInput("getReviewInput", {
          reviewId,
          ...query,
          ...(coverage ? { coverage } : {}),
        });
        const result = await client.projectOperation("getReview", {
          params: { reviewId },
          query,
          signal: runtime.signal,
        });
        const data = result.body?.data as
          | {
              id: string;
              revisionId: string;
              plan?: { steps?: Step[] };
              coverage?: { baselineRevisionId: string };
              baseline?: { revisionId: string };
            }
          | undefined;
        if (
          !data ||
          data.id !== reviewId ||
          data.revisionId !== revisionId ||
          (coverage && data.coverage?.baselineRevisionId !== options.baseline) ||
          (!coverage && data.baseline?.revisionId !== revisionId)
        )
          throw new CliError(
            "Exact publication or requested facts unavailable. Check server capabilities and access.",
            ExitCode.Validation,
            { code: "capability_unsupported" },
          );
        if (data.baseline) validateProjectInput("ReviewBaseline", data.baseline);
        if (data.coverage) validateProjectInput("DeliveryCoverage", data.coverage);
        if (data.plan) validateProjectInput("ReviewPlan", data.plan);
        return { result, data };
      }
      const { result, data } = await read(options.revisionId!);
      let output: unknown = data;
      if (action === "compare") {
        const prior = await read(options.from!);
        output = {
          from: prior.data,
          to: data,
          steps: changes(prior.data.plan?.steps ?? [], data.plan?.steps ?? []),
        };
      }
      if (action === "step") {
        const step = data.plan?.steps?.find((item) => item.id === options.step);
        if (!step)
          throw new CliError(
            "Step unavailable at this revision. Read the exact plan first.",
            ExitCode.Validation,
          );
        const citation = {
          kind: "planning",
          resource: "step",
          revision: data.revisionId,
          entry: step.id,
        };
        output = { reviewId, citation, step };
      }
      writeAgentResponse(runtime, options, { ...result, body: { ...result.body, data: output } });
    });
  }
}

import type { Command } from "commander";
import type { CommandRuntime, GlobalOptions } from "./commands.js";
import { readAgentPayload } from "./agent-command-helpers.js";
import { validateProjectInput } from "./project-payload.js";
import { rejectPackageCredentials } from "./package-files.js";
import { CliError, ExitCode } from "./errors.js";
import { writeJson, writeText } from "./output.js";

/** The native Review and Decision writers retain the declaration with their exact revision. */
export function componentDeclaration(payload: Record<string, unknown>) {
  validateProjectInput("ReviewComponentPlacement", payload);
  for (const field of ["title", "fallback"]) {
    const value = String(payload[field]);
    rejectPackageCredentials(value, `component ${field}`);
    if (/Bearer\s+\S+|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/iu.test(value))
      throw new CliError("Remove credentials from the component declaration.", ExitCode.Safety);
  }
  return (
    "```commentary-component\n" +
    JSON.stringify({ ...payload, title: String(payload.title).trim() }, null, 2) +
    "\n```"
  );
}

export function addReviewComponentCommands(reviews: Command, runtime: CommandRuntime) {
  reviews
    .command("components")
    .description("Prepare exact hosted components for a Review Guide or Decision alternative.")
    .command("declaration")
    .description("Validate the component pin and emit its portable Markdown declaration.")
    .option("--file <path>", "Read a component placement JSON file.")
    .option("--stdin", "Read a component placement JSON object from standard input.")
    .action(async function (this: Command) {
      const options = this.optsWithGlobals<GlobalOptions & { file?: string; stdin?: boolean }>();
      const payload = await readAgentPayload(runtime, options, 8 * 1024);
      const declaration = componentDeclaration(payload);
      if (options.json) writeJson(runtime.stdout, { declaration });
      else if (!options.quiet) writeText(runtime.stdout, declaration);
    });
}

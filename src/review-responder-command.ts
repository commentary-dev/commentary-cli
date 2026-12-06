import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Command } from "commander";
import { makeClient, type CommandRuntime, type GlobalOptions } from "./commands.js";
import { normalizeBaseUrl } from "./config.js";
import { CliError, ExitCode } from "./errors.js";
import {
  openAIReviewAnswer,
  respondOnce,
  ResponderWakeSignal,
  runResponderPolling,
  type ReviewAnswer,
} from "./review-responder.js";
import { listenForResponderWakeups } from "./review-responder-webhook.js";

type Options = GlobalOptions & {
  pollMinSeconds: string;
  pollMaxSeconds: string;
  fallbackSeconds: string;
  listenAddress: string;
  webhookPort?: string;
  once?: boolean;
};

function integer(raw: string, min: number, max: number, name: string) {
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || value < min || value > max)
    throw new CliError(`${name} must be a whole number from ${min} to ${max}.`, ExitCode.Usage);
  return value;
}

async function configureAnswer(runtime: CommandRuntime): Promise<ReviewAnswer> {
  const {
    COMMENTARY_RESPONDER_ADAPTER: adapter,
    OPENAI_API_KEY: apiKey,
    COMMENTARY_RESPONDER_MODEL: model,
  } = process.env;
  if (adapter) {
    const { answerReview } = (await import(pathToFileURL(resolve(runtime.cwd, adapter)).href)) as {
      answerReview?: ReviewAnswer;
    };
    if (typeof answerReview === "function") return answerReview;
    throw new CliError(
      "The configured adapter must export answerReview(context, signal).",
      ExitCode.Usage,
    );
  }
  if (!apiKey || !model)
    throw new CliError(
      "Set COMMENTARY_RESPONDER_ADAPTER or both OPENAI_API_KEY and COMMENTARY_RESPONDER_MODEL.",
      ExitCode.Usage,
    );
  return openAIReviewAnswer(apiKey, model, runtime.fetchImpl);
}

export function addReviewResponderCommand(parent: Command, runtime: CommandRuntime) {
  parent
    .command("run")
    .description(
      "Answer assigned Review conversations with adaptive polling and optional signed webhook wake-ups.",
    )
    .option("--poll-min-seconds <seconds>", "Starting poll interval in seconds (5–60).", "5")
    .option(
      "--poll-max-seconds <seconds>",
      "Maximum idle and error backoff in seconds (5–600).",
      "60",
    )
    .option(
      "--fallback-seconds <seconds>",
      "Idle poll interval when using webhooks (60–600).",
      "120",
    )
    .option("--webhook-port <port>", "Listen for signed POST requests at /review-responder/wakeup.")
    .option(
      "--listen-address <address>",
      "Webhook listener address behind an HTTPS proxy.",
      "127.0.0.1",
    )
    .option("--once", "Check for one job and exit.")
    .action(async function (this: Command) {
      const options = this.optsWithGlobals<Options>();
      const workspace = options.workspace ?? process.env.COMMENTARY_WORKSPACE_ID;
      if (!workspace?.trim())
        throw new CliError("Set --workspace for the dedicated responder.", ExitCode.Usage);
      const minMs = integer(options.pollMinSeconds, 5, 60, "--poll-min-seconds") * 1000;
      const maxMs = integer(options.pollMaxSeconds, minMs / 1000, 600, "--poll-max-seconds") * 1000;
      const fallbackMs = integer(options.fallbackSeconds, 60, 600, "--fallback-seconds") * 1000;
      const port =
        options.webhookPort === undefined
          ? undefined
          : integer(options.webhookPort, 1, 65535, "--webhook-port");
      const secret = process.env.COMMENTARY_RESPONDER_WEBHOOK_SECRET;
      if (port && (!secret?.trim() || options.once))
        throw new CliError(
          "--webhook-port needs COMMENTARY_RESPONDER_WEBHOOK_SECRET and a continuously running worker.",
          ExitCode.Usage,
        );
      const base = new URL(normalizeBaseUrl(options.baseUrl));
      const loopback =
        base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
      if (base.username || base.password || (base.protocol !== "https:" && !loopback))
        throw new CliError("Use an HTTPS Commentary URL or a loopback test URL.", ExitCode.Usage);
      const transport = runtime.fetchImpl ?? fetch;
      const client = await makeClient(
        {
          ...runtime,
          fetchImpl: (url, init) => transport(url, { ...init, redirect: "error" }),
        },
        { ...options, workspace },
      );
      const answer = await configureAnswer(runtime);
      const controller = new AbortController();
      const signal = runtime.signal
        ? AbortSignal.any([runtime.signal, controller.signal])
        : controller.signal;
      if (signal.aborted) return;
      const stop = () => controller.abort();
      const wake = new ResponderWakeSignal();
      const log = (event: string, delayMs?: number) => {
        if (options.quiet) return;
        const mode = port ? "webhook" : "poll";
        const message =
          event === "started"
            ? `Review responder started in ${mode} mode.`
            : event === "settled"
              ? "Review responder settled one job."
              : `Review responder will retry in ${Math.ceil((delayMs ?? 0) / 1000)} seconds.`;
        runtime.stdout.write(
          options.json
            ? JSON.stringify({ event, mode, ...(delayMs === undefined ? {} : { delayMs }) }) + "\n"
            : message + "\n",
        );
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      let listener: Awaited<ReturnType<typeof listenForResponderWakeups>> | undefined;
      try {
        if (port && secret)
          listener = await listenForResponderWakeups({
            address: options.listenAddress,
            port,
            workspace,
            secret,
            wake: () => wake.wake(),
          });
        log("started");
        await runResponderPolling({
          poll: () => respondOnce(client, answer, signal),
          minMs,
          maxMs,
          ...(port ? { fallbackMs } : {}),
          once: Boolean(options.once),
          signal,
          log,
          async wait(ms, interruptible) {
            if (port && interruptible) {
              await wake.wait(ms, signal);
              return;
            }
            // Node timers have a finite maximum. Preserve a longer server-directed wait.
            const deadline = Date.now() + ms;
            for (let remaining = ms; remaining > 0; remaining = deadline - Date.now())
              await sleep(Math.min(remaining, 2_147_483_647), undefined, { signal });
          },
        });
      } finally {
        process.removeListener("SIGINT", stop);
        process.removeListener("SIGTERM", stop);
        if (listener) {
          listener.close();
          listener.closeAllConnections();
        }
      }
    });
}

import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CommentaryApiClient } from "../src/api-client.js";
import { runCli } from "../src/cli.js";
import { CliError, ExitCode } from "../src/errors.js";
import { ResponderWakeSignal, runResponderPolling } from "../src/review-responder.js";
import {
  listenForResponderWakeups,
  RESPONDER_WAKEUP_PATH,
} from "../src/review-responder-webhook.js";

afterEach(() => vi.unstubAllEnvs());

it("backs off on empty polls, resets after work and treats Retry-After as a noninterruptible minimum", async () => {
  const controller = new AbortController();
  const schedule: [number, boolean][] = [];
  const poll = vi
    .fn()
    .mockResolvedValueOnce({ worked: false, pollAfterMs: 6000 })
    .mockResolvedValueOnce({ worked: false })
    .mockRejectedValueOnce(
      new CliError("claim budget", ExitCode.Api, { status: 429, retryAfterMs: 90_000 }),
    )
    .mockResolvedValueOnce({ worked: true })
    .mockResolvedValue({ worked: false });
  await runResponderPolling({
    poll,
    minMs: 5000,
    maxMs: 60_000,
    signal: controller.signal,
    once: false,
    random: () => 0,
    log: () => {},
    wait: async (ms, interruptible) => {
      schedule.push([ms, interruptible]);
      if (schedule.length === 6) controller.abort();
    },
  });
  expect(schedule).toEqual([
    [0, true],
    [6000, true],
    [8000, true],
    [90_000, false],
    [400, false],
    [5000, true],
  ]);
});

it("uses the slow fallback when no webhook arrives and preserves a wake-up during a claim", async () => {
  const controller = new AbortController();
  const wake = new ResponderWakeSignal();
  const delays: number[] = [];
  const poll = vi
    .fn()
    .mockImplementationOnce(async () => {
      wake.wake();
      wake.wake();
      return { worked: false, pollAfterMs: 5000 };
    })
    .mockResolvedValueOnce({ worked: true })
    .mockResolvedValue({ worked: false });
  await runResponderPolling({
    poll,
    minMs: 5000,
    maxMs: 60_000,
    fallbackMs: 120_000,
    signal: controller.signal,
    once: false,
    random: () => 0.5,
    log: () => {},
    wait: async (ms, interruptible) => {
      delays.push(ms);
      if (delays.length === 2 && interruptible) await wake.wait(ms, controller.signal);
      if (delays.length === 5) controller.abort();
    },
  });
  expect(delays).toEqual([2500, 120_000, 500, 120_000, 120_000]);
  expect(poll).toHaveBeenCalledTimes(4);
});

it("accepts one correctly signed wake per event and rejects invalid deliveries", async () => {
  const wake = vi.fn();
  const workspace = "workspace-1",
    secret = "local-test-signing-secret";
  const server = await listenForResponderWakeups({
    address: "127.0.0.1",
    port: 0,
    workspace,
    secret,
    wake,
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address.");
  const url = `http://127.0.0.1:${address.port}${RESPONDER_WAKEUP_PATH}`;
  const send = async (
    options: {
      id?: string;
      destination?: string;
      key?: string;
      age?: number;
      longest?: string;
    } = {},
  ) => {
    const id = "whe_review-test",
      delivery = options.id ?? "whd_review-test";
    const timestamp = String(Math.floor(Date.now() / 1000) - (options.age ?? 0));
    const body = JSON.stringify({
      version: "1",
      id,
      type: "review.responder.ready.v1",
      workspaceId: options.destination ?? workspace,
      extra: options.longest,
    });
    const signature = createHmac("sha256", options.key ?? secret)
      .update(`${timestamp}.${id}.${delivery}.${body}`)
      .digest("hex");
    return (
      await fetch(url, {
        method: "POST",
        body,
        headers: {
          "x-commentary-timestamp": timestamp,
          "x-commentary-event-id": id,
          "x-commentary-delivery-id": delivery,
          "x-commentary-signature": `v1=${signature}`,
        },
      })
    ).status;
  };
  try {
    expect(await send({ key: "wrong" })).toBe(401);
    expect(await send({ age: 301 })).toBe(401);
    expect(await send({ destination: "other-workspace" })).toBe(403);
    expect(await send({ longest: "z".repeat(8200) })).toBe(413);
    expect(await send()).toBe(204);
    expect(await send({ id: "whd_new-attempt" })).toBe(204);
    expect(wake).toHaveBeenCalledTimes(1);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

it("keeps numeric and date Retry-After values from the queue transport", async () => {
  const retriedAt = new Date(Date.now() + 120_000).toUTCString();
  const headers = ["90", retriedAt];
  const client = new CommentaryApiClient({
    baseUrl: "https://commentary.test",
    token: "local-test",
    workspaceId: "workspace-1",
    fetchImpl: async () =>
      new Response(null, { status: 429, headers: { "retry-after": headers.shift()! } }),
  });
  const claim = () =>
    client.projectOperation("processReviewResponderWork", { body: { action: "claim" } });
  await expect(claim()).rejects.toMatchObject({ status: 429, retryAfterMs: 90_000 });
  const before = Date.now();
  const failure = await claim().then(
    () => {
      throw new Error("Expected rate limit");
    },
    (error: CliError) => error,
  );
  expect(failure.retryAfterMs).toBeLessThanOrEqual(Date.parse(retriedAt) - before);
  expect(failure.retryAfterMs).toBeGreaterThan(118_000);
});

it("runs the actual CLI command with a configured adapter and preserves the lease after a lost reply acknowledgement", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "commentary-responder-"));
  let output = "",
    errors = "";
  try {
    await writeFile(
      join(cwd, "adapter.mjs"),
      `export async function answerReview(ctx) {
      if (ctx.trigger !== "Why is this safe?" || ctx.review.guide !== "Exact reasoning") throw Error("Unexpected Review");
      return "Because the first committed result is retained.";
    }`,
    );
    vi.stubEnv("COMMENTARY_RESPONDER_ADAPTER", "adapter.mjs");
    vi.stubEnv("COMMENTARY_TOKEN", "local-worker-test-token");
    const job = {
      review: "review-1",
      revision: "revision-1",
      thread: "thread-1",
      message: "message-1",
      lease: "lease-1",
    };
    const replies: unknown[] = [];
    const response = (data: unknown) => Response.json({ data });
    const exit = await runCli(
      [
        "--workspace",
        "workspace-1",
        "--base-url",
        "http://127.0.0.1:8080",
        "--json",
        "reviews",
        "responder",
        "run",
        "--once",
      ],
      {
        cwd,
        stdout: { write: (text) => void (output += text) },
        stderr: { write: (text) => void (errors += text) },
        fetchImpl: async (url, init) => {
          const parsed = new URL(String(url));
          const headers = new Headers(init?.headers);
          expect(headers.get("x-commentary-workspace-id")).toBe("workspace-1");
          expect(headers.get("authorization")).toBe("Bearer local-worker-test-token");
          expect(init?.redirect).toBe("error");
          if (parsed.pathname.endsWith("/room")) {
            expect(parsed.searchParams.get("revision")).toBe(job.revision);
            expect(parsed.searchParams.get("at")).toBe(job.message);
            return response({
              messages: [
                {
                  id: job.message,
                  agent: false,
                  text: "Why is this safe?",
                  citations: [],
                  unavailable: 0,
                },
              ],
            });
          }
          if (parsed.pathname.endsWith("/review-1")) {
            expect(parsed.searchParams.get("revisionId")).toBe(job.revision);
            return response({ purposeMarkdown: "Exact reasoning" });
          }
          const body = JSON.parse(String(init?.body));
          if (body.action === "claim") return response({ job });
          expect(body.action).toBe("reply");
          replies.push(body);
          if (replies.length === 1) throw new Error("Lost acknowledgement");
          return response({ replyId: "saved" });
        },
      },
    );
    expect(errors).toBe("");
    expect(exit).toBe(0);
    expect(replies).toEqual(
      Array.from({ length: 2 }, () => ({
        action: "reply",
        lease: job.lease,
        message: job.message,
        citations: [],
        reply: "Because the first committed result is retained.",
      })),
    );
    expect(
      output
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).event),
    ).toEqual(["started", "settled"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

it("evaluates an exact release diagnostically and explains its historical receipt", async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "commentary-release-cli-"));
  const calls: { url: string; body: unknown; etag: string | null }[] = [];
  vi.stubEnv("COMMENTARY_CONFIG_DIR", path.join(cwd, "config"));
  vi.stubEnv("COMMENTARY_TOKEN", "");
  const sha = "a".repeat(64);
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({
      url: String(url),
      body: init?.body ? JSON.parse(String(init.body)) : null,
      etag: new Headers(init?.headers).get("if-match"),
    });
    return Response.json({ data: { outcome: "indeterminate", diagnosticOnly: true } });
  };
  const invoke = (args: string[], body: unknown = {}) =>
    runCli(
      [
        "--token",
        "test-token",
        "--base-url",
        "https://commentary.test",
        "--workspace",
        "workspace-1",
        "--json",
        ...args,
      ],
      {
        cwd,
        stdin: Readable.from([JSON.stringify(body)]),
        stdout: { write() {} },
        stderr: { write() {} },
        fetchImpl,
      },
    );
  try {
    expect(
      await invoke(
        [
          "releases",
          "evaluate",
          "candidate-1",
          "--stdin",
          "--etag",
          '"candidate-1:v1"',
          "--idempotency-key",
          "evaluation-intent-1",
        ],
        { candidateSha256: sha },
      ),
    ).toBe(0);
    expect(calls[0]).toMatchObject({
      url: "https://commentary.test/api/v1/release-candidates/candidate-1/evaluations",
      body: { candidateSha256: sha },
      etag: '"candidate-1:v1"',
    });
    expect(await invoke(["releases", "explain", "candidate-1", "evaluation-1"])).toBe(0);
    expect(calls[1]?.url).toBe(
      "https://commentary.test/api/v1/release-candidates/candidate-1/evaluations/evaluation-1",
    );
    expect(await invoke(["releases", "authorize", "candidate-1"])).not.toBe(0);
  } finally {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, force: true });
  }
});

it("keeps attributed reports and independent observations in separate release evidence receipts", async () => {
  const candidate = { candidateSha256: "a".repeat(64), environment: "test" };
  const reported = { ...candidate, outcome: "succeeded", occurredAt: "2026-11-22T10:00:00Z" };
  const requested = { ...candidate, deploymentId: "123", statusId: "456" };
  const report = {
    id: "report-1",
    agentId: "agent-1",
    outcome: "succeeded",
    occurredAt: reported.occurredAt,
    recordedAt: reported.occurredAt,
  };
  const observation = {
    id: "observation-1",
    provider: "github",
    deploymentId: requested.deploymentId,
    statusId: requested.statusId,
    state: "failure",
    environment: candidate.environment,
    statusAt: reported.occurredAt,
    observedAt: reported.occurredAt,
    publisherAppId: "12345",
    publisherBotId: "67890",
    buildReceiptId: "build-1",
  };
  const route = "/api/v1/release-candidates/candidate%2F1/deployments";
  const fetchImpl = vi.fn<typeof fetch>();
  const invoke = async (args: string[], body?: unknown) => {
    let output = "";
    let errors = "";
    const code = await runCli(
      [
        "--token",
        "test-token",
        "--base-url",
        "https://commentary.test",
        "--json",
        "releases",
        ...args,
      ],
      {
        stdin: Readable.from([JSON.stringify(body ?? {})]),
        stdout: { write: (chunk: string) => void (output += chunk) },
        stderr: { write: (chunk: string) => void (errors += chunk) },
        fetchImpl,
      },
    );
    return errors
      ? { code, error: JSON.parse(errors).error }
      : { code, data: output ? JSON.parse(output).data : undefined };
  };

  const reportArgs = [
    "deployment",
    "report",
    "candidate/1",
    "--stdin",
    "--idempotency-key",
    "report-1",
  ];
  const observeArgs = [
    "deployment",
    "observe",
    "candidate/1",
    "--stdin",
    "--idempotency-key",
    "observe-1",
  ];
  expect(await invoke(observeArgs, { ...requested, state: "success" })).toMatchObject({
    code: 8,
    error: { code: "validation_failed" },
  });
  expect(await invoke(reportArgs.slice(0, -2), reported)).toMatchObject({
    code: 2,
    error: { code: "usage_error" },
  });
  expect(fetchImpl).not.toHaveBeenCalled();

  fetchImpl.mockResolvedValueOnce(Response.json({ data: report }));
  fetchImpl.mockResolvedValueOnce(Response.json({ data: observation }));
  fetchImpl.mockResolvedValueOnce(
    Response.json({ data: { reports: [report], observations: [observation] } }),
  );
  fetchImpl.mockResolvedValueOnce(
    Response.json({ data: { reports: [], observations: [observation] } }),
  );

  expect(await invoke(reportArgs, reported)).toEqual({ code: 0, data: report });
  expect(await invoke(observeArgs, requested)).toEqual({ code: 0, data: observation });
  expect(await invoke(["deployments", "candidate/1"])).toEqual({
    code: 0,
    data: { reports: [report], observations: [observation] },
  });
  expect(await invoke(["deployments", "candidate/1", "--fact-id", observation.id])).toEqual({
    code: 0,
    data: { reports: [], observations: [observation] },
  });

  expect(
    fetchImpl.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname + new URL(String(url)).search,
      method: init?.method,
      idempotencyKey: new Headers(init?.headers).get("idempotency-key"),
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })),
  ).toEqual([
    { path: `${route}/reports`, method: "POST", idempotencyKey: "report-1", body: reported },
    { path: `${route}/observations`, method: "POST", idempotencyKey: "observe-1", body: requested },
    { path: route, method: "GET", idempotencyKey: null, body: null },
    { path: `${route}?factId=observation-1`, method: "GET", idempotencyKey: null, body: null },
  ]);
});

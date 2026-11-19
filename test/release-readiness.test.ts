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

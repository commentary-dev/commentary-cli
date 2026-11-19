import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

// ASSURANCE-003: CLI remains a thin HTTP adapter with exact source identities.
describe("ASSURANCE-003 expectations", () => {
  async function invoke(args: string[], body: unknown = {}) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    let errors = "";
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(JSON.stringify({ data: { items: [], nextCursor: null } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    const code = await runCli(
      [
        "--token",
        "fixture-token",
        "--base-url",
        "https://commentary.test",
        "--workspace",
        "workspace-1",
        "--json",
        "expectations",
        ...args,
      ],
      {
        cwd: process.cwd(),
        stdout: { write: () => undefined },
        stderr: {
          write: (text: string) => {
            errors += text;
          },
        },
        stdin: Readable.from([JSON.stringify(body)]),
        fetchImpl: fetchImpl as typeof fetch,
      },
    );
    return { code, calls, errors };
  }
  it("discovers exact effective expectations with the independently selected Change and checkpoint", async () => {
    const result = await invoke([
      "effective",
      "--change",
      "change-1",
      "--revision-id",
      "revision-1",
    ]);
    expect(result.code, result.errors).toBe(0);
    expect(result.calls[0]!.url).toBe(
      "https://commentary.test/api/v1/changes/change-1/expectations?revisionId=revision-1",
    );
  });
  it("lists a typed catalog scope without treating JSON as executable classification", async () => {
    const result = await invoke([
      "list",
      "--scope",
      JSON.stringify({ kind: "workspace", id: "workspace-1" }),
    ]);
    expect(result.code, result.errors).toBe(0);
    const url = new URL(result.calls[0]!.url);
    expect(JSON.parse(url.searchParams.get("scope")!)).toEqual({
      kind: "workspace",
      id: "workspace-1",
    });
    expect(url.searchParams.get("workspaceId")).toBe("workspace-1");
  });
  it("keeps strong conditional and retry controls on publishing an immutable profile version", async () => {
    const result = await invoke([
      "publish",
      "profile-1",
      "--etag",
      '"profile-1:v2"',
      "--idempotency-key",
      "exact-publish",
    ]);
    expect(result.code, result.errors).toBe(0);
    expect(result.calls[0]!.url).toBe(
      "https://commentary.test/api/v1/review-profiles/profile-1/versions",
    );
    const headers = new Headers(result.calls[0]!.init?.headers);
    expect(headers.get("If-Match")).toBe('"profile-1:v2"');
    expect(headers.get("Idempotency-Key")).toBe("exact-publish");
  });
  it("rejects mandatory activation before making a network request", async () => {
    const result = await invoke(["create", "--stdin", "--idempotency-key", "forbidden-mandate"], {
      scope: { kind: "workspace", id: "workspace-1" },
      mandatory: true,
    });
    expect(result.code).not.toBe(0);
    expect(result.calls).toHaveLength(0);
  });
});

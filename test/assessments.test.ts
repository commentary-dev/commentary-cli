import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

// ASSURANCE-005: thin HTTP requests/read only; no human Decision writer.
describe("exact assessments", () => {
  async function invoke(args: string[], body: unknown = {}) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    let errors = "";
    const fetchImpl = vi.fn(
      async (input: string | URL | Request, init: RequestInit | undefined) => {
        calls.push({ url: String(input), init });
        return Response.json({ data: { items: [], nextCursor: null } });
      },
    );
    const code = await runCli(
      [
        "--token",
        "fixture-token",
        "--base-url",
        "https://commentary.test",
        "--workspace",
        "workspace-1",
        "--json",
        "assessments",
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

  it("reads the exact Review assessment status", async () => {
    const result = await invoke(["review", "status", "request-1"]);
    expect(result.code, result.errors).toBe(0);
    expect(result.calls[0]!.url).toBe(
      "https://commentary.test/api/v1/assessments/reviews/request-1/status",
    );
  });

  it("requests an agent assessment for the exact Review version using conditional headers", async () => {
    const body = { reviewId: "review-1", revisionId: "revision-1", assignedAgentId: "assessor-1" };
    const args = [
      "review",
      "agent",
      "request",
      "--stdin",
      "--etag",
      '"review-1:v1"',
      "--idempotency-key",
      "assessment-intent-1",
    ];
    const result = await invoke(args, body);
    expect(result.code, result.errors).toBe(0);
    expect(result.calls[0]!.url).toBe(
      "https://commentary.test/api/v1/assessments/reviews/agent-requests",
    );
    expect(JSON.parse(String(result.calls[0]!.init!.body))).toEqual(body);
    expect(new Headers(result.calls[0]!.init!.headers).get("if-match")).toBe('"review-1:v1"');
    expect(new Headers(result.calls[0]!.init!.headers).get("idempotency-key")).toBe(
      "assessment-intent-1",
    );
    expect((await invoke(args, { ...body, humanAcceptance: "accepted" })).calls).toHaveLength(0);
  });

  it("does not register an agent human-Decision command", async () => {
    const result = await invoke(["review", "decide", "request-1"]);
    expect(result.code).not.toBe(0);
    expect(result.calls).toEqual([]);
  });

  it("preserves numeric fact history and opaque finding continuation", async () => {
    const detail = await invoke(["review", "finding", "get", "finding-1", "--before", "3"]);
    expect(detail.code, detail.errors).toBe(0);
    expect(new URL(detail.calls[0]!.url).pathname).toBe(
      "/api/v1/assessments/reviews/findings/finding-1",
    );
    expect(new URL(detail.calls[0]!.url).searchParams.get("before")).toBe("3");
    const list = await invoke([
      "review",
      "findings",
      "--review-id",
      "review-1",
      "--cursor",
      "opaque+/=",
    ]);
    expect(list.code, list.errors).toBe(0);
    expect(new URL(list.calls[0]!.url).searchParams.get("cursor")).toBe("opaque+/=");
  });

  it("reports missing evidence without an acceptance claim", async () => {
    const body = {
      body: "Evidence unavailable",
      revisionId: "revision-1",
      outcome: "evidence_unavailable",
      evidence: [],
    };
    const result = await invoke(
      [
        "review",
        "remediation",
        "report",
        "finding-1",
        "--stdin",
        "--etag",
        '"finding-1:v1"',
        "--idempotency-key",
        "finding-response-1",
      ],
      body,
    );
    expect(result.code, result.errors).toBe(0);
    expect(new URL(result.calls[0]!.url).pathname).toBe(
      "/api/v1/assessments/reviews/findings/finding-1/responses",
    );
    expect(JSON.parse(String(result.calls[0]!.init!.body))).toEqual(body);
  });
});

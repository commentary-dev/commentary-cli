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

  it("ASSURANCE-011 reads scheduling and sends an exact conditional pause", async () => {
    const read = await invoke(["scheduling", "get", "--change", "change-1"]);
    expect(read.code, read.errors).toBe(0);
    expect(new URL(read.calls[0]!.url).pathname).toBe("/api/v1/changes/change-1/scheduling");
    const paused = await invoke(
      [
        "scheduling",
        "control",
        "schedule-1",
        "--change",
        "change-1",
        "--etag",
        '"schedule-1:v1"',
        "--idempotency-key",
        "pause-intent",
        "--stdin",
      ],
      { action: "pause" },
    );
    expect(paused.code, paused.errors).toBe(0);
    expect(new URL(paused.calls[0]!.url).pathname).toBe(
      "/api/v1/changes/change-1/scheduling/schedule-1/control",
    );
    const invalid = await invoke(
      [
        "scheduling",
        "configure",
        "--change",
        "change-1",
        "--etag",
        '"change-1:v1"',
        "--idempotency-key",
        "forged-intent",
        "--stdin",
      ],
      { bindingId: "binding-1", assignedAgentId: "reviewer-1", enabled: true, humanDecision: true },
    );
    expect(invalid.code).not.toBe(0);
    expect(invalid.calls).toHaveLength(0);
  });

  it("ASSURANCE-010 reads exact currency and pages changes without a browser", async () => {
    const read = await invoke(["applicability", "get", "evaluation-1", "--change", "change-1"]);
    expect(read.code, read.errors).toBe(0);
    expect(new URL(read.calls[0]!.url).pathname).toBe(
      "/api/v1/changes/change-1/applicability/evaluation-1",
    );
    const changes = await invoke([
      "changes",
      "since",
      "assessment",
      "evaluation-1",
      "--change",
      "change-1",
      "--offset",
      "0",
    ]);
    expect(changes.code, changes.errors).toBe(0);
    expect(new URL(changes.calls[0]!.url).searchParams.get("offset")).toBe("0");
    const invalid = await invoke([
      "changes",
      "since",
      "assessment",
      "evaluation-1",
      "--change",
      "change-1",
      "--offset",
      "-1",
    ]);
    expect(invalid.code).not.toBe(0);
    expect(invalid.calls).toHaveLength(0);
  });

  it("ASSURANCE-010 evaluates exact scope with one durable retry key and no human authority", async () => {
    const sha256 = "a".repeat(64);
    const body = {
      subject: { kind: "agent_result", id: "result-1" },
      target: {
        version: "change_assessment_v1",
        changeId: "change-1",
        changeRevision: { id: "revision-1", sha256 },
        requirementsSnapshot: { id: "snapshot-1", sha256 },
        requirements: [],
        supportingRevisions: [],
        materials: [
          { resource: { type: "source_snapshot", id: "source-1" }, revisionId: "source-1", sha256 },
        ],
      },
      footprint: {
        paths: [],
        universe: [],
        negativeAssertion: false,
        completeness: "unavailable",
        provenance: "agent",
      },
    };
    const result = await invoke(
      [
        "applicability",
        "evaluate",
        "--change",
        "change-1",
        "--stdin",
        "--idempotency-key",
        "evaluation-retry-1",
      ],
      body,
    );
    expect(result.code, result.errors).toBe(0);
    expect(new URL(result.calls[0]!.url).pathname).toBe("/api/v1/changes/change-1/applicability");
    expect(JSON.parse(String(result.calls[0]!.init!.body))).toEqual(body);
    expect(new Headers(result.calls[0]!.init!.headers).get("idempotency-key")).toBe(
      "evaluation-retry-1",
    );
    const forged = await invoke(
      [
        "applicability",
        "evaluate",
        "--change",
        "change-1",
        "--stdin",
        "--idempotency-key",
        "evaluation-retry-2",
      ],
      { ...body, humanAcceptance: "accepted" },
    );
    expect(forged.code).not.toBe(0);
    expect(forged.calls).toHaveLength(0);
  });
  it("reads exact bound responses through HTTP", async () => {
    const result = await invoke(["responses", "request-1"]);
    expect(result.code, result.errors).toBe(0);
    expect(result.calls[0]!.url).toBe(
      "https://commentary.test/api/v1/assessments/request-1/responses",
    );
  });
  it("requests explicit scope using exact conditional headers", async () => {
    const body = {
      changeId: "change-1",
      revisionId: "revision-1",
      snapshotId: "snapshot-1",
      requirements: [],
      supportingRevisions: [],
      materials: [
        {
          resource: { type: "source_snapshot", id: "source-1" },
          revisionId: "source-1",
          sha256: "a".repeat(64),
        },
      ],
      consequence: "Assess selected source only.",
    };
    const result = await invoke(
      ["request", "--stdin", "--etag", '"change-1:v1"', "--idempotency-key", "assessment-intent-1"],
      body,
    );
    expect(result.code, result.errors).toBe(0);
    expect(result.calls[0]!.url).toBe("https://commentary.test/api/v1/assessments");
    expect(JSON.parse(String(result.calls[0]!.init!.body))).toEqual(body);
    expect(new Headers(result.calls[0]!.init!.headers).get("if-match")).toBe('"change-1:v1"');
  });
  it("does not register an agent human-Decision command", async () => {
    const result = await invoke(["decide", "request-1"]);
    expect(result.code).not.toBe(0);
    expect(result.calls).toEqual([]);
  });
  // ASSURANCE-007: finding continuation identities are opaque; fact sequences are numeric.
  it("reads finding history and preserves opaque finding-list continuation", async () => {
    const get = await invoke(["finding", "get", "finding-1", "--before", "3"]);
    expect(get.code, get.errors).toBe(0);
    expect(new URL(get.calls[0]!.url).pathname).toBe("/api/v1/assessments/findings/finding-1");
    expect(new URL(get.calls[0]!.url).searchParams.get("before")).toBe("3");
    const list = await invoke([
      "findings",
      "--change-id",
      "change-1",
      "--before",
      "00000001-finding",
    ]);
    expect(list.code, list.errors).toBe(0);
    expect(new URL(list.calls[0]!.url).searchParams.get("before")).toBe("00000001-finding");
  });
  it("reports missing evidence without an acceptance claim", async () => {
    const target = {
      version: "change_assessment_v1",
      changeId: "change-1",
      changeRevision: { id: "revision-1", sha256: "a".repeat(64) },
      requirementsSnapshot: { id: "snapshot-1", sha256: "b".repeat(64) },
      requirements: [],
      supportingRevisions: [],
      materials: [
        {
          resource: { type: "source_snapshot", id: "source-1" },
          revisionId: "source-1",
          sha256: "c".repeat(64),
        },
      ],
    };
    const result = await invoke(
      [
        "remediation",
        "report",
        "finding-1",
        "--stdin",
        "--etag",
        '"finding-1:v1"',
        "--idempotency-key",
        "finding-response-1",
      ],
      { body: "Evidence unavailable", outcome: "evidence_unavailable", target, evidence: [] },
    );
    expect(result.code, result.errors).toBe(0);
    expect(new URL(result.calls[0]!.url).pathname).toBe(
      "/api/v1/assessments/findings/finding-1/responses",
    );
    expect(JSON.parse(String(result.calls[0]!.init!.body)).outcome).toBe("evidence_unavailable");
  });
});

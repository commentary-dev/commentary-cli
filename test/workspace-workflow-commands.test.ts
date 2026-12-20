import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

type Reply = { body?: unknown; status?: number };

async function run(
  args: string[],
  replies: Reply[] = [{}],
  payload?: object,
  signal?: AbortSignal,
) {
  let output = "";
  let errors = "";
  const requests: { url: URL; method: string; headers: Headers; body?: unknown }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, options) => {
    requests.push({
      url: new URL(String(url)),
      method: options?.method ?? "GET",
      headers: new Headers(options?.headers),
      ...(typeof options?.body === "string" ? { body: JSON.parse(options.body) as unknown } : {}),
    });
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected request");
    return new Response(JSON.stringify(reply.body ?? { data: { items: [], cursor: "next" } }), {
      headers: { "content-type": "application/json", "x-correlation-id": "cor_test" },
      status: reply.status ?? 200,
    });
  });
  const status = await runCli(
    [
      "--token",
      "test-token",
      "--base-url",
      "https://commentary.test",
      "--workspace",
      "ws_1",
      "--json",
      ...args,
    ],
    {
      stdout: {
        write: (chunk) => {
          output += chunk;
        },
      },
      stderr: {
        write: (chunk) => {
          errors += chunk;
        },
      },
      fetchImpl,
      ...(signal ? { signal } : {}),
      ...(payload ? { stdin: Readable.from([JSON.stringify(payload)]) } : {}),
    },
  );
  return {
    status,
    requests,
    output: output ? JSON.parse(output) : null,
    errors: errors ? JSON.parse(errors) : null,
  };
}

const knowledgeHost = ["--scope", "knowledge", "--id", "ws_1"];
const caseHost = ["--scope", "decisions", "--id", "case_1"];
const retry = ["--idempotency-key", "same-write"];
const result = (
  phase: string,
  revision = 2,
  outcome: unknown = null,
  supersededBy: string | null = null,
) => ({
  body: { data: { decision: { phase, revision, fingerprint: "exact", outcome, supersededBy } } },
});

describe("workspace workflow commands", () => {
  it("authors guided pass notes and reads compact state with the selected workspace", async () => {
    const payload = {
      title: "Guided review",
      introduction: "Start **here**.",
      steps: [{ decisionId: "case_1", note: "Check the exact scope." }],
    };
    const created = await run(["decision", "pass", "create", "--stdin", ...retry], [{}], payload);
    expect(created.status).toBe(0);
    expect(created.requests[0]?.url.pathname).toBe("/api/v1/decision-passes");
    expect(created.requests[0]?.body).toEqual({ ...payload, action: "create" });
    expect(created.requests[0]?.headers.get("idempotency-key")).toBe("same-write");
    const read = await run(["decision", "pass", "get", "pass_1", "--compact"]);
    expect(read.status).toBe(0);
    expect(read.requests[0]?.url.searchParams.get("view")).toBe("compact");
    expect(read.requests[0]?.url.searchParams.get("id")).toBe("pass_1");
  });
  it("checks registered-agent messages through the scoped HTTP service", async () => {
    const response = await run(
      ["--agent", "agt_test", "messages", "check", "--decision", "case_1"],
      [
        {
          body: {
            data: { items: [{ deliveryId: "delivery_1" }], outcome: "events", hasMore: false },
          },
        },
      ],
    );
    expect(response.status).toBe(0);
    expect(response.requests[0]?.url.pathname).toBe("/api/v1/agents/me/messages");
    expect(response.requests[0]?.url.searchParams.get("resourceId")).toBe("case_1");
    expect(response.requests[0]?.headers.get("x-commentary-agent-id")).toBe("agt_test");
    expect(response.output.data.items[0].deliveryId).toBe("delivery_1");
  });

  it("waits through an idle batch to return a relevant event and resumes its cursor", async () => {
    const response = await run(
      ["messages", "watch", "--review", "rev_1", "--timeout", "5s"],
      [
        { body: { data: { items: [], outcome: "idle", hasMore: false, nextCursor: "next" } } },
        {
          body: {
            data: { items: [{ deliveryId: "delivery_2" }], outcome: "events", hasMore: false },
          },
        },
      ],
    );
    expect(response.status).toBe(0);
    expect(response.requests).toHaveLength(2);
    expect(response.requests[1]?.url.searchParams.get("cursor")).toBe("next");
    expect(response.requests[0]?.url.searchParams.get("runtimeId")).toBeTruthy();
    expect(response.requests[1]?.url.searchParams.get("runtimeId")).toBe(
      response.requests[0]?.url.searchParams.get("runtimeId"),
    );
    expect(response.output.data.items[0].deliveryId).toBe("delivery_2");
  });

  it("keeps checking a pass after a bounded empty continuation", async () => {
    const response = await run(
      ["messages", "wait", "--pass", "pass_1", "--timeout", "5s"],
      [
        { body: { data: { items: [], outcome: "events", hasMore: true, nextCursor: "next" } } },
        {
          body: {
            data: { items: [{ deliveryId: "pass_delivery" }], outcome: "events", hasMore: false },
          },
        },
      ],
    );
    expect(response.status).toBe(0);
    expect(response.requests[0]?.url.searchParams.get("kind")).toBe("decision_pass");
    expect(response.requests[1]?.url.searchParams.get("cursor")).toBe("next");
    expect(response.output.data.items[0].deliveryId).toBe("pass_delivery");
  });

  it("reads scoped Knowledge suggestion communication diagnostics", async () => {
    const result = await run(
      ["messages", "status", "--suggestion", "suggestion_1"],
      [{ body: { data: { pending: 2 } } }],
    );
    expect(result.status).toBe(0);
    expect(result.requests[0]?.url.searchParams.get("kind")).toBe("knowledge_suggestion");
    expect(result.requests[0]?.url.searchParams.get("resourceId")).toBe("suggestion_1");
  });

  it("acknowledges an exact delivery with a distinct native write operation", async () => {
    const response = await run(
      ["messages", "ack", "delivery_1"],
      [{ body: { data: { acknowledged: true } } }],
    );
    expect(response.status).toBe(0);
    expect(response.requests[0]?.method).toBe("POST");
    expect(response.requests[0]?.body).toEqual({ action: "ack", deliveryId: "delivery_1" });
  });
  it.each([
    [
      ["conversation", "list", ...knowledgeHost],
      "conversations",
      { scope: "knowledge", id: "ws_1" },
    ],
    [
      ["conversation", "invitations", ...caseHost, "--after", "cursor+/="],
      "conversations",
      { scope: "decisions", id: "case_1", view: "invitations", after: "cursor+/=" },
    ],
    [
      [
        "conversation",
        "read",
        "thread_1",
        "--at",
        "msg_1",
        "--scope",
        "review",
        "--id",
        "review_1",
        "--revision",
        "rv_2",
      ],
      "conversations",
      { scope: "review", id: "review_1", revision: "rv_2", thread: "thread_1", at: "msg_1" },
    ],
    [
      ["knowledge", "search", "rollback threshold", "--project", "project_1"],
      "knowledge",
      { search: "rollback threshold", project: "project_1" },
    ],
    [
      ["knowledge", "get", "artifact_1", "--revision", "git-sha"],
      "knowledge",
      { view: "artifact", id: "artifact_1", revision: "git-sha" },
    ],
    [["knowledge", "map", "export"], "knowledge", { view: "map" }],
    [
      ["knowledge", "suggestion", "get", "suggestion_1"],
      "knowledge",
      { view: "suggestion", id: "suggestion_1" },
    ],
    [
      ["decision", "case", "list", "--assigned", "--cursor", "cursor+/="],
      "decisions",
      { view: "assigned", cursor: "cursor+/=" },
    ],
    [["decision", "case", "get", "case_1"], "decisions", { id: "case_1" }],
  ] as [string[], string, Record<string, string>][])(
    "routes %j to its scoped HTTP read",
    async (args, route, query) => {
      const read = await run(args);
      expect(read.status).toBe(0);
      expect(read.requests).toHaveLength(1);
      const call = read.requests[0]!;
      expect(call.url.pathname).toBe(`/api/v1/${route}`);
      expect(Object.fromEntries(call.url.searchParams)).toMatchObject(query);
      expect(call.headers.get("x-commentary-workspace-id")).toBe("ws_1");
      expect(read.output).toMatchObject({
        data: { cursor: "next" },
        ok: true,
        correlationId: "cor_test",
      });
    },
  );

  it("replies with the same structured draft and body retry identity", async () => {
    const work = {
      phase: "draft",
      kind: "decision-alternative",
      target: { kind: "decision", resource: "case", entry: "case_1", revision: "2" },
      requestId: "msg_1",
      title: "Phased rollout",
      body: "Start with a pilot.",
    };
    const args = ["conversation", "reply", "thread_1", ...caseHost, ...retry, "--stdin"];
    const payload = { message: "Draft is ready.", work, citations: [], mentions: [] };
    const first = await run(args, [{}], payload);
    const replay = await run(args, [{}], payload);
    expect([first.status, replay.status]).toEqual([0, 0]);
    expect(first.requests[0]).toMatchObject({
      method: "POST",
      body: { ...payload, action: "send", thread: "thread_1", retry: "same-write" },
    });
    expect(replay.requests[0]?.body).toEqual(first.requests[0]?.body);
    expect(first.requests[0]?.headers.has("idempotency-key")).toBe(false);
  });

  it.each([
    [
      ["conversation", "start", ...knowledgeHost],
      "conversations",
      { title: "Rollout guidance" },
      { action: "start", retry: "same-write" },
    ],
    [
      ["decision", "case", "create"],
      "decisions",
      { terms: { question: "How should we roll out?" }, open: true },
      { action: "create", open: false },
    ],
    [
      ["decision", "case", "import"],
      "decisions",
      {
        register: "delivery-plan",
        project: "project_1",
        items: [{ key: "default-time", terms: { question: "When should the report run?" } }],
      },
      { action: "import", register: "delivery-plan", project: "project_1" },
    ],
    [
      ["decision", "case", "open", "case_1", "--expected-version", "2"],
      "decisions",
      undefined,
      { action: "open", id: "case_1", version: 2 },
    ],
    [
      ["decision", "case", "amend", "case_1", "--expected-version", "3"],
      "decisions",
      { terms: { question: "What is the pilot?" } },
      { action: "amend", id: "case_1", version: 3 },
    ],
    [
      ["decision", "case", "contribute", "case_1", "--expected-version", "3", "--revision", "2"],
      "decisions",
      { kind: "answer", body: "Use the authorization record." },
      { action: "contribute", id: "case_1", version: 3, revision: 2 },
    ],
    [
      ["decision", "case", "report", "case_1", "--expected-version", "4"],
      "decisions",
      { outcomeId: "outcome_1", relationId: "knowledge:work_1", status: "partial" },
      { action: "report", outcomeId: "outcome_1", relationId: "knowledge:work_1" },
    ],
    [
      ["decision", "case", "report-effect", "case_1", "--expected-version", "5"],
      "decisions",
      { outcomeId: "outcome_1", effectId: "delivery-time", sourceRevision: "revision_2" },
      {
        action: "report_effect",
        id: "case_1",
        version: 5,
        outcomeId: "outcome_1",
        effectId: "delivery-time",
        sourceRevision: "revision_2",
      },
    ],
    [
      ["knowledge", "suggest", "artifact_1", "--revision", "git-sha"],
      "knowledge",
      { kind: "conflict", title: "Conflicting thresholds" },
      { action: "create", artifact: "artifact_1", revision: "git-sha" },
    ],
    [["knowledge", "claim"], "knowledge", undefined, { action: "claim" }],
    [
      ["knowledge", "report", "suggestion_1", "--expected-version", "3"],
      "knowledge",
      {
        lease: "lease_1",
        result: { kind: "publication", expectedRevision: "commit_1", sha256: "digest" },
      },
      { action: "result", id: "suggestion_1", version: 3, lease: "lease_1" },
    ],
  ] as [string[], string, object | undefined, object][])(
    "routes %j to its native writer",
    async (args, route, payload, body) => {
      const write = await run([...args, ...retry, ...(payload ? ["--stdin"] : [])], [{}], payload);
      expect(write.status).toBe(0);
      expect(write.requests[0]).toMatchObject({
        method: "POST",
        url: expect.objectContaining({ pathname: `/api/v1/${route}` }),
        body,
      });
      if (route !== "conversations")
        expect(write.requests[0]?.headers.get("idempotency-key")).toBe("same-write");
    },
  );

  it("rejects private starts before sending a request", async () => {
    const denied = await run(["conversation", "start", ...knowledgeHost, ...retry, "--stdin"], [], {
      title: "Private",
      audience: "private",
    });
    expect(denied.status).toBe(8);
    expect(denied.requests).toHaveLength(0);
  });

  const wait = [
    "decision",
    "case",
    "wait",
    "case_1",
    "--outcome",
    "--revision",
    "2",
    "--poll-interval",
    "250",
  ];
  const outcome = { id: "outcome_1", revision: 2, fingerprint: "exact" };
  it("keeps waiting until the server commits the matching outcome", async () => {
    const waited = await run(wait, [result("open"), result("resolved", 2, outcome)]);
    expect(waited.status).toBe(0);
    expect(waited.requests).toHaveLength(2);
    expect(waited.output).toMatchObject({ data: { decision: { outcome } } });
  });
  it.each([
    [result("open", 3), 7],
    [result("resolved", 2, outcome, "case_2"), 7],
    [result("superseded", 2, outcome), 7],
    [result("rejected"), 10],
    [result("resolved", 2, { ...outcome, fingerprint: "other" }), 5],
    [{ status: 403, body: { error: { code: "insufficient_scope", message: "Scope denied." } } }, 3],
  ] as [Reply, number][])("does not authorize continuation for %j", async (reply, exit) => {
    const waited = await run(wait, [reply]);
    expect(waited.status).toBe(exit);
    expect(waited.output).toBeNull();
  });
  it("aborts polling on a bounded timeout or caller interrupt", async () => {
    expect(
      (await run([...wait, "--timeout", "1", "--poll-interval", "5000"], [result("open")])).status,
    ).toBe(124);
    expect((await run(wait, [], undefined, AbortSignal.abort())).status).toBe(130);
  });
});

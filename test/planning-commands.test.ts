import example from "../examples/planning-candidate.json" with { type: "json" };
import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { ExitCode } from "../src/errors.js";
import { validateProjectInput } from "../src/project-payload.js";
const sha256 = "a".repeat(64);
const targets = [
  { resource: { type: "draft_review", id: "draft" }, revisionId: "draft-1", sha256 },
];
const pin = { kind: "alternative", reviewId: "r", id: "a", revisionId: "a1", sha256 };
const alternative = { kind: "alternative", title: "Private link", summary: "Expire after use" };
const write = ["--idempotency-key", "key-1", "--stdin"];
const conditional = [...write, "--etag", '"revision:1"'];
const token = "test-planning-auth";
async function invoke(
  args: string[],
  body: unknown = {},
  data: unknown = {},
  status = 200,
  version = "1",
) {
  let out = "",
    err = "";
  const calls: { url: URL; headers: Headers; body: unknown; method: string }[] = [];
  const code = await runCli(
    [
      "--json",
      "--token",
      token,
      "--base-url",
      "https://commentary.test",
      "--workspace",
      "w",
      ...args,
    ],
    {
      cwd: process.cwd(),
      stdout: { write: (value) => void (out += value) },
      stderr: { write: (value) => void (err += value) },
      stdin: Readable.from([typeof body === "string" ? body : JSON.stringify(body)]),
      fetchImpl: async (url, init) => {
        const address = new URL(String(url));
        calls.push({
          url: address,
          headers: new Headers(init?.headers),
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
          method: init?.method ?? "GET",
        });
        const result = typeof data === "function" ? data(address) : data;
        return Response.json(status >= 400 ? { error: result } : { data: result }, {
          status,
          headers: {
            "x-commentary-contract-version": version,
            etag: '"v2"',
            "idempotency-replayed": "true",
          },
        });
      },
    },
  );
  expect(out + err).not.toContain(token);
  return { code, calls, out, err };
}

it("snapshots discoverable JSON help without credentials or requests", async () => {
  for (const path of [
    "reviews plan",
    "reviews comparison list",
    "reviews comparison publish",
    "reviews publish",
    "reviews room write",
    "assessments review agent request",
    "decision agreement",
  ]) {
    const r = await invoke([...path.split(" "), "--help"]);
    expect(r.calls).toHaveLength(0);
    expect(JSON.parse(r.out)).toMatchSnapshot(path);
  }
});

it("creates a planning Draft from Markdown and publishes exact steps from core YAML", async () => {
  const draft = await invoke([
    "reviews",
    "create",
    "--markdown",
    "examples/planning.md",
    "--title",
    "Invitations",
    "--idempotency-key",
    "draft",
  ]);
  expect(draft.calls[0]?.body).toEqual({
    title: "Invitations",
    workspaceId: "w",
    planningNarrative: expect.stringContaining("recipients"),
  });
  const body =
    "targets: " +
    JSON.stringify(targets) +
    "\nplan:\n  title: Pilot\n  steps:\n    - {id: ship, title: Send, description: Invite ten}\n";
  const r = await invoke(
    [
      "reviews",
      "publish",
      "r",
      "--plan",
      "examples/planning.md",
      "--intent",
      "examples/planning.md",
      ...conditional,
    ],
    body,
  );
  expect(r.code, r.err).toBe(0);
  expect(r.calls[0]?.body).toMatchObject({
    targets,
    plan: { title: "Pilot", steps: [{ id: "ship" }], narrative: expect.any(String) },
    intent: { narrative: expect.any(String) },
  });
  expect(r.calls[0]?.headers.get("if-match")).toBe('"revision:1"');
  expect(r.calls[0]?.url.pathname).toBe("/api/v1/reviews/r/versions");
});

it("keeps ordinary 0.7 Review publication and old reads unchanged", async () => {
  const legacy = await invoke(["reviews", "publish", "r", ...conditional], { targets });
  expect(legacy.calls[0]?.body).toEqual({ targets });
  const read = await invoke(
    ["reviews", "get", "r", "--revision-id", "old"],
    {},
    { id: "r", revisionId: "old" },
  );
  expect(read.calls[0]?.url.search).toBe("?revisionId=old");
  expect(JSON.parse(read.out).data.revisionId).toBe("old");
});

it("compares two authorized publications without changing step identity or treating insertion as a move", async () => {
  const result = await invoke(
    ["reviews", "plan", "compare", "r", "--revision-id", "v2", "--from", "v1"],
    {},
    (url: URL) => {
      const revisionId = url.searchParams.get("revisionId");
      expect(url.searchParams.get("includePlan")).toBe("true");
      return {
        id: "r",
        revisionId,
        baseline: {
          revisionId,
          selection: [],
          manifestSha256: sha256,
          expectations: null,
          status: "proposed",
        },
        plan: {
          title: "Pilot",
          narrative: "Draft",
          steps: (revisionId === "v1" ? ["a", "b"] : ["new", "a", "b"]).map((id) => ({
            id,
            title: id,
            description: id === "a" ? revisionId : id,
          })),
        },
      };
    },
  );
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.out).data.steps).toEqual({
    added: ["new"],
    removed: [],
    edited: ["a"],
    reordered: false,
  });
  expect(result.calls).toHaveLength(2);
});

it("preserves missing evidence, partial coverage and the server pagination boundary", async () => {
  const coverage = {
    baselineRevisionId: "base",
    deliveryManifestSha256: sha256,
    agreement: "agreed",
    acceptance: "unrecorded",
    receiptIds: [],
    partial: true,
    nextOffset: 20,
    agreementReceiptIds: [],
    responses: [],
    profiles: [],
    assessments: [],
    rows: [
      {
        id: "c",
        lineage: "unresolved",
        facts: ["missing"],
        profileVersionIds: [],
        assessmentIds: [],
        truncated: false,
        records: [],
      },
    ],
  };
  const args = [
    "reviews",
    "plan",
    "coverage",
    "r",
    "--revision-id",
    "d",
    "--baseline",
    "base",
    "--profile-version",
    "pv",
  ];
  const result = await invoke(args, {}, { id: "r", revisionId: "d", coverage });
  expect(result.code, result.err).toBe(0);
  expect(JSON.parse(result.calls[0]!.url.searchParams.get("coverage")!)).toEqual({
    baselineRevisionId: "base",
    profileVersionId: "pv",
    limit: 20,
    offset: 0,
  });
  expect(JSON.parse(result.out).data.coverage).toEqual(coverage);
  expect((await invoke([...args, "--limit", "21"])).calls).toHaveLength(0);
  expect((await invoke(args, {}, { id: "r", revisionId: "other", coverage })).code).not.toBe(0);
});

it("validates independent contributions, exact revision, evaluation and synthesis, retaining native pins", async () => {
  const args = ["reviews", "comparison", "publish", "r", ...write];
  const second = { ...pin, id: "b", revisionId: "b1" };
  for (const body of [
    { content: alternative },
    { content: alternative, previous: pin, reason: "Shorten expiry" },
    { content: { ...alternative, inputs: [pin, second] } },
    { content: { kind: "dimension", name: "Privacy", scope: [pin] } },
    {
      content: {
        kind: "evaluation",
        option: pin,
        dimension: { ...pin, kind: "dimension", id: "privacy", revisionId: "p1" },
        conclusion: "Concern",
        rationale: "Forwardable",
      },
    },
  ]) {
    const data = { pin, author: { type: "agent", id: "critic" }, content: body.content };
    const r = await invoke(args, body, data);
    expect(r.code, r.err).toBe(0);
    expect(r.calls[0]?.body).toEqual(body);
    expect(r.calls[0]?.headers.get("idempotency-key")).toBe("key-1");
    expect(r.calls[0]?.headers.has("if-match")).toBe(false);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, data, idempotencyReplayed: true });
  }
  expect(
    (await invoke(args, { content: alternative, previous: { ...pin, sha256: "bad" } })).calls,
  ).toHaveLength(0);
});

it("reads ordered exact option revisions and limits discovery to 20", async () => {
  const args = ["reviews", "comparison", "list", "r"];
  const r = await invoke([...args, "--revision-ids", '["b1","a1"]'], {}, { items: [], next: null });
  expect(r.code, r.err).toBe(0);
  expect(r.calls[0]?.url.searchParams.get("revisionIds")).toBe('["b1","a1"]');
  expect(r.calls[0]?.url.searchParams.get("limit")).toBe("20");
  expect((await invoke([...args, "--limit", "21"])).calls).toHaveLength(0);
});

it("checks the caller's v1 operations and rejects mismatched servers", async () => {
  const args = ["reviews", "plan", "check"];
  const caps = {
    contractVersion: "1",
    operations: ["getReview", "getReviewComparison"],
    resourceAccess: "required_on_every_operation",
  };
  expect((await invoke(args, {}, caps)).code).toBe(0);
  for (const r of [
    await invoke([...args, "--write"], {}, caps),
    await invoke(args, {}, { ...caps, contractVersion: "2" }),
    await invoke(args, {}, caps, 200, "2"),
  ])
    expect(JSON.parse(r.err).error.code).toBe("capability_unsupported");
});

it.each([
  [403, "insufficient_scope", ExitCode.Auth],
  [412, "precondition_failed", ExitCode.StaleRevision],
] as const)(
  "preserves %i and never retries a different publication",
  async (status, code, exit) => {
    const r = await invoke(
      ["reviews", "publish", "r", ...conditional],
      { targets },
      { code, message: "Read the exact revision." },
      status,
    );
    expect(r.code).toBe(exit);
    expect(JSON.parse(r.err).error.code).toBe(code);
    expect(r.calls).toHaveLength(1);
  },
);
it("withholds reflected credentials on failure and success", async () => {
  for (const status of [200, 403])
    expect((await invoke(["reviews", "get", "r"], {}, { message: token }, status)).code).toBe(
      ExitCode.Safety,
    );
});
it("uses the native agreement origin and explicit opt-in to open", async () => {
  const r = await invoke([
    "decision",
    "agreement",
    "r",
    "--revision",
    "v1",
    "--idempotency-key",
    "agree",
  ]);
  expect(r.calls[0]?.url.pathname).toBe("/api/v1/decisions");
  expect(r.calls[0]?.body).toMatchObject({
    action: "create",
    open: false,
    terms: { origin: { surface: "plan-agreement", reviewId: "r", revision: "v1" } },
  });
});
it("sends an exact citation and replies with a draft at the same target", async () => {
  const target = {
    kind: "planning",
    revision: "v",
    resource: "cell",
    entry: "o1",
    dimension: "d1",
  };
  const args = [
    "reviews",
    "room",
    "write",
    "r",
    "--stdin",
    "--cite",
    JSON.stringify(target),
    "--work-kind",
    "challenge",
  ];
  const body = {
    action: "send",
    thread: "t",
    revision: "v",
    retry: "key",
    message: "Check forwarding",
  };
  const request = await invoke([...args, "--request-agent", "critic"], body);
  expect(request.calls[0]?.body).toMatchObject({ mentions: ["critic"], citations: [target] });
  const reply = await invoke([...args, "--reply-to", "m"], {
    ...body,
    retry: "reply",
    title: "Privacy",
  });
  expect(reply.calls[0]?.body).toMatchObject({
    mentions: [],
    work: { kind: "challenge", phase: "draft", requestId: "m", target },
  });
});
it("scopes assessment to an exact original binding without changing legacy requests", async () => {
  const args = ["assessments", "review", "agent", "request", ...conditional];
  const body = { reviewId: "r", revisionId: "d", assignedAgentId: "critic" };
  const selection = {
    baselineRevisionId: "base",
    criterionIds: ["c"],
    profileVersionId: "pv",
    bindingId: "b",
  };
  const result = await invoke(
    [
      ...args,
      "--baseline",
      "base",
      "--profile-version",
      "pv",
      "--binding",
      "b",
      "--criterion",
      "c",
    ],
    body,
  );
  expect(result.code, result.err).toBe(0);
  expect(result.calls[0]?.body).toEqual({ ...body, selection });
  expect((await invoke(args, body)).calls[0]?.body).toEqual(body);
  expect(() =>
    validateProjectInput("requestReviewAgentAssessmentInput", {
      ...body,
      selection: { ...selection, criterionIds: [] },
    }),
  ).toThrow();
});

it("runs the local two-actor candidate example against the CLI request schemas", async () => {
  for (const step of example) {
    const args = step.command.split(" ");
    if (step.body) args.push("--stdin");
    if (step.key) args.push("--idempotency-key", step.key);
    if (step.etag) args.push("--etag", step.etag);
    const result = await invoke(["--agent", step.actor, ...args], step.body);
    expect(result.code, step.command + " " + result.err).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]?.headers.get("x-commentary-agent-id")).toBe(step.actor);
    if (step.key) expect(result.calls[0]?.headers.get("idempotency-key")).toBe(step.key);
  }
});

it("persists exact native Tracker mappings and reads authorized progress", async () => {
  const common = ["reviews", "plan"];
  const args = [
    ...common,
    "map",
    "r",
    "--revision-id",
    "v1",
    "--mapping-version",
    "0",
    "--step",
    "s",
    "--tracker",
    "t",
    "--record",
    "row",
    "--idempotency-key",
    "map-1",
  ];
  const r = await invoke(args, {}, { version: 1 });
  expect(r.code, r.err).toBe(0);
  expect(r.calls).toHaveLength(1);
  expect(r.calls[0]?.method).toBe("POST");
  expect(r.calls[0]?.url.pathname).toBe("/api/v1/reviews/r/tracking");
  expect(r.calls[0]?.headers.get("idempotency-key")).toBe("map-1");
  expect(r.calls[0]?.body).toEqual({
    revision: "v1",
    version: 0,
    mode: "link",
    steps: ["s"],
    trackerId: "t",
    recordId: "row",
  });
  expect(JSON.parse(r.out).data).toEqual({ version: 1 });
  const progress = {
    version: 1,
    rows: [{ step: "s", status: "Incomplete", complete: false, trackerId: "t", recordId: "row" }],
    tracked: 1,
    complete: 0,
  };
  const read = await invoke([...common, "progress", "r", "--revision-id", "v1"], {}, progress);
  expect(read.code, read.err).toBe(0);
  expect(read.calls[0]?.url.searchParams.get("revision")).toBe("v1");
  expect(JSON.parse(read.out).data).toEqual(progress);
  for (const [action, mode] of [
    ["track", "create"],
    ["unmap", "remove"],
  ]) {
    const result = await invoke(
      [
        ...common,
        action!,
        "r",
        "--revision-id",
        "v1",
        "--mapping-version",
        "1",
        "--step",
        "s",
        "other",
        "--idempotency-key",
        "mapping-" + action,
      ],
      {},
      { version: 2 },
    );
    expect(result.code, result.err).toBe(0);
    expect(result.calls[0]?.body).toEqual({
      revision: "v1",
      version: 1,
      mode,
      steps: ["s", "other"],
    });
  }
  const stale = await invoke(
    args,
    {},
    { code: "precondition_failed", message: "Tracking changed." },
    412,
  );
  expect(stale.code).toBe(ExitCode.StaleRevision);
  const invalid = await invoke(args.map((value) => (value === "0" ? "-1" : value)));
  expect(invalid.code).not.toBe(0);
  expect(invalid.calls).toHaveLength(0);
});
it("replays the same publication after an unknown outcome without changing headers or selection", async () => {
  const args = ["reviews", "publish", "r", ...conditional];
  const body = { targets, selection: [pin] };
  const failed = await invoke(
    args,
    body,
    { code: "temporarily_unavailable", message: "Retry unchanged.", retryable: true },
    503,
  );
  const retried = await invoke(args, body, {
    id: "r",
    revisionId: "v2",
    planning: { selection: [pin], sha256 },
  });
  expect(failed.code).toBe(ExitCode.Server);
  expect(retried.code).toBe(0);
  expect(retried.calls[0]?.body).toEqual(failed.calls[0]?.body);
  for (const key of ["if-match", "idempotency-key"])
    expect(retried.calls[0]?.headers.get(key)).toBe(failed.calls[0]?.headers.get(key));
  expect(JSON.parse(retried.out).idempotencyReplayed).toBe(true);
});

it("keeps root and Decision examples out of JSON help", async () => {
  for (const args of [[], ["decision"]]) {
    const r = await invoke([...args, "--help"]);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, commands: expect.any(Array) });
  }
});

it("sends a formal focused request through the explicitly authorized native endpoint", async () => {
  const target = { kind: "planning", resource: "step", revision: "v1", entry: "step1" };
  const input = {
    revision: "v1",
    thread: "thread1",
    message: "Check the proposed step",
    citations: [target],
    recipientId: "agent2",
    work: { phase: "request", kind: "challenge", target },
  };
  const args = [
    "reviews",
    "room",
    "request",
    "r",
    "--stdin",
    "--idempotency-key",
    "focused-request",
  ];
  const result = await invoke(args, input, { id: "request1" });
  expect(result.code, result.err).toBe(0);
  expect(result.calls[0]?.url.pathname).toBe("/api/v1/reviews/r/room/requests");
  expect(result.calls[0]?.body).toEqual(input);
  expect(result.calls[0]?.headers.get("idempotency-key")).toBe("focused-request");
  const invalid = await invoke(args, { ...input, work: { ...input.work, phase: "draft" } });
  expect(invalid.code).not.toBe(0);
  expect(invalid.calls).toHaveLength(0);
});

it("preserves exact evidence support rows without inventing nested Review URLs", async () => {
  const items = [
    {
      requirementRevisionId: "criterion1",
      claimRevisionIds: [],
      evidenceRevisionIds: ["evidence1"],
      state: "supported",
      gaps: [],
    },
  ];
  const result = await invoke(
    ["reviews", "expectations", "support", "r", "--revision-id", "v1"],
    {},
    { items, records: [] },
  );
  expect(result.code, result.err).toBe(0);
  const data = JSON.parse(result.out).data;
  expect(data.items).toEqual(items);
  expect(data.canonicalUrl).toBe("https://commentary.test/review/collection/r");
  const version = { manifestVersion: 1, sessionId: "r", revisionId: "v1", targets: [] };
  const revisions = await invoke(["reviews", "versions", "list", "r"], {}, { items: [version] });
  expect(revisions.code, revisions.err).toBe(0);
  expect(JSON.parse(revisions.out).data.items[0]).toMatchObject({
    ...version,
    canonicalUrl: "https://commentary.test/review/collection/r?sessionRevision=v1",
  });
});

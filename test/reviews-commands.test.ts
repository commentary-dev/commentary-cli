import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

let cwd: string, output: string, errors: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "commentary-reviews-cli-"));
  output = "";
  errors = "";
  vi.stubEnv("COMMENTARY_CONFIG_DIR", path.join(cwd, "config"));
  vi.stubEnv("COMMENTARY_TOKEN", "");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true });
});
function invoke(args: string[], fetchImpl: typeof fetch, body: unknown = {}) {
  return runCli(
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
      fetchImpl,
      stdin: Readable.from([JSON.stringify(body)]),
      stdout: { write: (value: string) => void (output += value) },
      stderr: { write: (value: string) => void (errors += value) },
    },
  );
}
const subject = { kind: "native", review: { kind: "draft", id: "draft-1" } };
const material = {
  resource: { type: "draft_review", id: "draft-1" },
  revisionId: "draft-version-1",
  sha256: "a".repeat(64),
};
const response = (data: unknown) =>
  new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });

it("routes catalog-driven readonly Review choices without mutation precondition headers", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new URL(String(url)).pathname).toBe("/api/v1/reviews/native-context/choices");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      workspaceId: "workspace-1",
      subject,
      targets: [material],
    });
    expect(new Headers(init?.headers).has("Idempotency-Key")).toBe(false);
    expect(new Headers(init?.headers).has("If-Match")).toBe(false);
    return response({ items: [], nextCursor: null });
  });
  expect(
    await invoke(["reviews", "native", "choices", "--stdin"], fetchImpl as typeof fetch, {
      subject,
      targets: [material],
    }),
  ).toBe(0);
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("parses typed native subjects and exact arrays rather than broadening GET scope", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const target = new URL(String(url));
    expect(target.pathname).toBe("/api/v1/reviews/native-context");
    expect(JSON.parse(target.searchParams.get("subject")!)).toEqual(subject);
    expect(JSON.parse(target.searchParams.get("targets")!)).toEqual([material]);
    return response(null);
  });
  expect(
    await invoke(
      [
        "reviews",
        "native",
        "context",
        "--subject",
        JSON.stringify(subject),
        "--targets",
        JSON.stringify([material]),
      ],
      fetchImpl as typeof fetch,
    ),
  ).toBe(0);
});

it("retains exact response bindings and leaves the human response in the browser", async () => {
  const target = {
    kind: "review",
    reviewId: "review-1",
    reviewVersionId: "review-version-1",
    manifestSha256: "b".repeat(64),
    expectations: null,
  };
  const body = {
    target,
    question: "Which paragraph needs work?",
    recipientIds: ["viewer-1"],
    responseKind: "feedback",
  };
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new URL(String(url)).pathname).toBe("/api/v1/reviews/review-1/response-requests");
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(new Headers(init?.headers).get("If-Match")).toBe('"review:v1"');
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBe("exact-feedback-1");
    return response({
      interactionId: "interaction-1",
      interactionRevisionId: "request-version-1",
      actionId: "action-1",
      responseHref: "/inbox?item=inbox-entry-1",
    });
  });
  expect(
    await invoke(
      [
        "reviews",
        "request",
        "review-1",
        "--stdin",
        "--etag",
        '"review:v1"',
        "--idempotency-key",
        "exact-feedback-1",
      ],
      fetchImpl as typeof fetch,
      body,
    ),
  ).toBe(0);
  expect(JSON.parse(output).data.responseHref).toBe("/inbox?item=inbox-entry-1");
  const forbidden = vi.fn();
  expect(await invoke(["reviews", "approve", "review-1"], forbidden as typeof fetch)).toBe(2);
  expect(forbidden).not.toHaveBeenCalled();
  expect(errors).toContain("usage_error");
});

it("keeps legacy Session commands and canonical Review URLs independently exact", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/api/v1/reviews/review-1")
      return response({
        id: "review-1",
        revisionId: "review-version-1",
        subject: { kind: "composition" },
      });
    expect(pathname).toBe("/api/v1/project-review-sessions/session-1");
    return response({ id: "session-1", manifest: { revisionId: "legacy-version-1" } });
  });
  expect(await invoke(["reviews", "get", "review-1"], fetchImpl as typeof fetch)).toBe(0);
  expect(JSON.parse(output).data.canonicalUrl).toBe(
    "https://commentary.test/review/collection/review-1?sessionRevision=review-version-1",
  );
  output = "";
  expect(await invoke(["review-session", "get", "session-1"], fetchImpl as typeof fetch)).toBe(0);
  expect(JSON.parse(output).data.canonicalUrl).toBe(
    "https://commentary.test/review/project/session-1?sessionRevision=legacy-version-1",
  );
});

it("keeps organizer-only assessment discovery read-only at the HTTP boundary", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    expect(new URL(String(url)).pathname).toBe("/api/v1/reviews/subject/assessment-candidates");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      workspaceId: "workspace-1",
      subject,
      targets: [material],
    });
    expect(new Headers(init?.headers).has("If-Match")).toBe(false);
    expect(new Headers(init?.headers).has("Idempotency-Key")).toBe(false);
    return response({ items: [], nextCursor: null });
  });
  expect(
    await invoke(["reviews", "assessment", "candidates", "--stdin"], fetchImpl as typeof fetch, {
      subject,
      targets: [material],
    }),
  ).toBe(0);
});

it("retains exact recipient search and continuation before returning the next page", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const target = new URL(String(url));
    expect(target.pathname).toBe("/api/v1/reviews/review-1/response-recipients");
    expect(target.searchParams.get("search")).toBe("Review team");
    expect(target.searchParams.get("cursor")).toBe("opaque-next");
    expect(target.searchParams.get("limit")).toBe("2");
    return response({ items: [], nextCursor: "opaque-following-page" });
  });
  expect(
    await invoke(
      [
        "reviews",
        "recipients",
        "list",
        "review-1",
        "--search",
        "Review team",
        "--cursor",
        "opaque-next",
        "--limit",
        "2",
      ],
      fetchImpl as typeof fetch,
    ),
  ).toBe(0);
  expect(JSON.parse(output).data.nextCursor).toBe("opaque-following-page");
});

it("reads exact room source windows and requires a target before making the HTTP request", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    expect(target.pathname).toBe("/api/v1/reviews/review-1/room");
    expect(Object.fromEntries(target.searchParams)).toEqual({
      view: "source",
      revision: "review-version-1",
      target: "returned-target-key",
      file: "src/retry.ts",
      first: "17",
    });
    expect(init?.method).toBe("GET");
    return response({ window: { lines: [] } });
  });
  const args = [
    "reviews",
    "room",
    "read",
    "review-1",
    "--revision",
    "review-version-1",
    "--view",
    "source",
  ];
  expect(await invoke(args, fetchImpl as typeof fetch)).toBe(8);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(
    await invoke(
      [...args, "--target", "returned-target-key", "--file", "src/retry.ts", "--first", "17"],
      fetchImpl as typeof fetch,
    ),
  ).toBe(0);
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it("passes the room's exact revision and retry in the write body with no conditional headers", async () => {
  const body = {
    action: "start",
    revision: "review-version-1",
    title: "Check retry behavior",
    retry: "start-thread-1",
  };
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    expect(target.pathname + target.search).toBe("/api/v1/reviews/review-1/room");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual(body);
    expect(new Headers(init?.headers).has("Idempotency-Key")).toBe(false);
    expect(new Headers(init?.headers).has("If-Match")).toBe(false);
    return response({ id: "thread-1" });
  });
  expect(
    await invoke(
      ["reviews", "room", "write", "review-1", "--stdin"],
      fetchImpl as typeof fetch,
      body,
    ),
  ).toBe(0);
  expect(JSON.parse(output).data.id).toBe("thread-1");
});

it("reads expectations for the selected Review revision", async () => {
  const fetchImpl = vi.fn(async (url: string | URL | Request) => {
    const target = new URL(String(url));
    expect(target.pathname).toBe("/api/v1/reviews/review-1/expectations");
    expect(target.searchParams.get("revisionId")).toBe("review-version-1");
    return response({ items: [] });
  });
  expect(
    await invoke(
      ["reviews", "expectations", "get", "review-1", "--revision-id", "review-version-1"],
      fetchImpl,
    ),
  ).toBe(0);
  expect(fetchImpl).toHaveBeenCalledOnce();
});

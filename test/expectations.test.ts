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
  it("reads the selected draft round independently from its catalog and preview", async () => {
    const path = "/api/v1/review-profiles/reviews/draft-1/revisions/revision-1";
    const exact = await invoke(["round", "get", "draft-1", "revision-1"]);
    expect(exact.code, exact.errors).toBe(0);
    expect(new URL(exact.calls[0]!.url).pathname).toBe(path);
    const catalog = await invoke([
      "round",
      "catalog",
      "draft-1",
      "revision-1",
      "--search",
      "Recovery",
    ]);
    expect(catalog.code, catalog.errors).toBe(0);
    const catalogUrl = new URL(catalog.calls[0]!.url);
    expect(catalogUrl.pathname).toBe(`${path}/catalog`);
    expect(catalogUrl.searchParams.get("search")).toBe("Recovery");
    const preview = await invoke([
      "round",
      "preview",
      "draft-1",
      "revision-1",
      "--profile-id",
      "profile-1",
      "--profile-version-id",
      "version-1",
    ]);
    expect(preview.code, preview.errors).toBe(0);
    const previewUrl = new URL(preview.calls[0]!.url);
    expect(previewUrl.pathname).toBe(`${path}/preview`);
    expect(previewUrl.searchParams.get("profileVersionId")).toBe("version-1");
  });
  it("submits the selected profile version and preview digest with conditional retry controls", async () => {
    const payload = {
      profileId: "profile-1",
      profileVersionId: "version-1",
      previewSha256: "a".repeat(64),
    };
    const result = await invoke(
      [
        "round",
        "apply",
        "draft-1",
        "revision-1",
        "--stdin",
        "--etag",
        '"revision-1:v2"',
        "--idempotency-key",
        "exact-selection",
      ],
      payload,
    );
    expect(result.code, result.errors).toBe(0);
    const request = result.calls[0]!;
    expect(new URL(request.url).pathname).toBe(
      "/api/v1/review-profiles/reviews/draft-1/revisions/revision-1",
    );
    expect(request.init?.method).toBe("POST");
    expect(JSON.parse(String(request.init?.body))).toMatchObject(payload);
    const headers = new Headers(request.init?.headers);
    expect(headers.get("If-Match")).toBe('"revision-1:v2"');
    expect(headers.get("Idempotency-Key")).toBe("exact-selection");
    const invalid = await invoke(
      [
        "round",
        "apply",
        "draft-1",
        "revision-1",
        "--stdin",
        "--etag",
        '"revision-1:v2"',
        "--idempotency-key",
        "exact-selection",
      ],
      { ...payload, mandatory: true },
    );
    expect(invalid.code).not.toBe(0);
    expect(invalid.calls).toHaveLength(0);
  });
});

import { Readable } from "node:stream";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { runCli } from "../src/cli.js";

const pin = {
  id: "benchmark",
  title: "Pilot metrics",
  publicationId: "publication-one",
  digest: "a".repeat(64),
  packageId: "package-one",
  packageRevisionId: "version-one",
  anchorId: "results",
  fallback: "Median acknowledgment was 1.8 seconds.",
  operations: ["readContext", "addContext"],
};

async function invoke(body: object) {
  let out = "";
  const code = await runCli(["--json", "reviews", "components", "declaration", "--stdin"], {
    cwd: process.cwd(),
    stdin: Readable.from([JSON.stringify(body)]),
    stdout: { write: (chunk) => void (out += chunk) },
    stderr: { write: () => {} },
    fetchImpl: async () => {
      throw new Error("A local declaration never calls the server.");
    },
  });
  return { code, out };
}

it("emits a portable exact component declaration without requesting API authority", async () => {
  const result = await invoke(pin);
  expect(result.code).toBe(0);
  const block = JSON.parse(result.out).declaration;
  expect(block.startsWith("```commentary-component\n")).toBe(true);
  expect(JSON.parse(block.slice(block.indexOf("\n") + 1, block.lastIndexOf("\n")))).toEqual(pin);
  expect((await invoke({ ...pin, operations: ["approve"] })).code).not.toBe(0);
  expect((await invoke({ ...pin, fallback: "" })).code).not.toBe(0);
  expect((await invoke({ ...pin, fallback: "Bearer synthetic-credential-example" })).code).not.toBe(
    0,
  );
});

it("collects hosted client JavaScript only through the dedicated renderer upload path", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "review-component-"));
  try {
    await writeFile(
      path.join(directory, "index.html"),
      '<script type="module" src="app.js"></script>',
    );
    await writeFile(path.join(directory, "app.js"), "document.body.textContent = 'Example';");
    let out = "";
    const code = await runCli(
      ["--json", "package", "renderers", "upload", directory, "--dry-run"],
      {
        cwd: process.cwd(),
        stdout: { write: (chunk) => void (out += chunk) },
        stderr: { write: () => {} },
        fetchImpl: async () => {
          throw new Error("Dry run must stay local.");
        },
      },
    );
    expect(code).toBe(0);
    expect(JSON.parse(out).files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "app.js", mime: "text/javascript" }),
      ]),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

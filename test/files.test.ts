import { mkdtemp, rm, writeFile, mkdir, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectFiles, readTrackedFiles } from "../src/files.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "commentary-files-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("file collection", () => {
  it("collects supported files from folders and ignores noisy directories", async () => {
    await mkdir(path.join(dir, "docs"), { recursive: true });
    await mkdir(path.join(dir, "node_modules/pkg"), { recursive: true });
    await writeFile(path.join(dir, "docs/spec.md"), "# Spec\n", "utf8");
    await writeFile(path.join(dir, "docs/page.html"), "<main>Page</main>\n", "utf8");
    await writeFile(path.join(dir, "node_modules/pkg/readme.md"), "# Ignore\n", "utf8");

    const files = await collectFiles(["docs"], { root: dir });

    expect(files.map((file) => file.path)).toEqual(["docs/page.html", "docs/spec.md"]);
    expect(files.map((file) => file.contentType)).toEqual(["html", "markdown"]);
  });

  it("keeps directory, explicit and tracked source reads within the real review root", async () => {
    const root = path.join(dir, "workspace"),
      external = path.join(dir, "elsewhere");
    await mkdir(root);
    await mkdir(external);
    await writeFile(path.join(root, "valid.ts"), "const valid=true;");
    await writeFile(path.join(external, "other.ts"), "const outside=true;");
    await symlink(
      external,
      path.join(root, "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const source = { root, requestedContentType: "source_code" as const };
    expect((await collectFiles(["."], source)).map((file) => file.path)).toEqual(["valid.ts"]);
    await expect(collectFiles(["linked"], source)).rejects.toThrow(/outside the review root/);
    await expect(collectFiles(["linked/other.ts"], source)).rejects.toThrow(
      /outside the review root/,
    );
    await expect(
      readTrackedFiles(root, [
        { path: "linked/other.ts", contentType: "source_code", contentHash: "", sizeBytes: 0 },
      ]),
    ).rejects.toThrow(/outside the review root/);
  });

  it("preserves Form contracts beside code in explicitly selected source directories", async () => {
    await writeFile(path.join(dir, "access.form.yaml"), "title: Access");
    await writeFile(path.join(dir, "survey.form.json"), "{}");
    await writeFile(path.join(dir, "implementation.ts"), "export {};");
    const found = await collectFiles(["."], { root: dir, requestedContentType: "source_code" });
    expect(found.map((file) => [file.path, file.contentType])).toEqual([
      ["access.form.yaml", "markdown"],
      ["implementation.ts", "source_code"],
      ["survey.form.json", "markdown"],
    ]);
  });

  it("rejects unsupported direct files", async () => {
    await writeFile(path.join(dir, "image.png"), "not really png", "utf8");
    await expect(collectFiles(["image.png"], { root: dir })).rejects.toThrow(
      /Unsupported file type/,
    );
  });
});

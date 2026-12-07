import { expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";

it.each([
  ["changes", "get"],
  ["releases", "readiness"],
  ["assurance", "check-readiness"],
  ["reviews", "questions"],
])("does not send retired candidate command %j to a server", async (...args) => {
  const fetchImpl = vi.fn();
  const sink = { write: () => undefined };
  expect(
    await runCli(["--token", "fixture-token", ...args], {
      cwd: process.cwd(),
      stdout: sink,
      stderr: sink,
      fetchImpl,
    }),
  ).not.toBe(0);
  expect(fetchImpl).not.toHaveBeenCalled();
});

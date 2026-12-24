/** One list of runs answers every waiting delivery.  @covers KANBAN-76 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createSharedCommitCi } from "./commit-ci-green";

// The fake GitHub is a shell script.
describe.skipIf(process.platform === "win32")("the shared list of CI runs", () => {
  const dir = mkdtempSync(join(tmpdir(), "shared-ci-"));
  const oldPath = process.env.PATH;
  const shas = Array.from({ length: 60 }, (_, n) => String(n).padStart(40, "a"));
  const calls = () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n");

  beforeAll(() => {
    writeFileSync(join(dir, "runs.json"), JSON.stringify(shas.map((headSha, n) => ({ databaseId: n, headSha, status: "in_progress" }))));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$3" >> "${dir}/calls.log"\nif [ "$3" = --commit ]; then echo '[]'; else cat "${dir}/runs.json"; fi\n`);
    chmodSync(join(dir, "gh"), 0o755);
    process.env.PATH = `${dir}${delimiter}${oldPath}`;
  });
  afterAll(() => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }); });

  test("sixty commits cost one call, a commit outside the list is asked on its own", async () => {
    const ci = createSharedCommitCi(60_000);
    const states = await Promise.all(shas.map((sha) => ci(dir, sha)));
    expect(new Set(states.map((s) => s.state))).toEqual(new Set(["running"]));
    expect(calls()).toEqual(["--workflow"]);
    expect((await ci(dir, "b".repeat(40))).state).toBe("unlisted");
    expect(calls()).toEqual(["--workflow", "--commit"]);
    // Asked again, it waits for the list to carry it.
    expect((await ci(dir, "b".repeat(40))).state).toBe("unlisted");
    expect(calls()).toEqual(["--workflow", "--commit"]);
  });
});

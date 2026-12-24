/**
 * @covers GATE-13
 *
 * A server spawned by a test, with an env built from scratch, keeps the test's own temp folder. Without
 * it the daily self-check of a server alive past 07:00 left `topics-mcp` in the real `/tmp`, and the unit
 * runner failed merge groups that had no red test. Asked here to the real `mcpConfigDir` of a child, at any
 * hour: waiting for the self-check itself would make this pass before 07:00 for the wrong reason.
 */
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { PROJECT_ROOT, spawnedServerHostEnv, testTmpDir } from "./index";

test("a spawned server writes its MCP config under the test's temp folder", () => {
  const root = testTmpDir("spawned-server-env");
  const tmp = path.join(root, "tmp");
  mkdirSync(tmp, { recursive: true });
  const before = process.env.TMPDIR;
  const beforeTemp = process.env.TEMP;
  let env: Record<string, string>;
  try {
    process.env.TMPDIR = tmp;
    process.env.TEMP = tmp;
    env = spawnedServerHostEnv();
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    if (beforeTemp === undefined) delete process.env.TEMP; else process.env.TEMP = beforeTemp;
  }
  const module = path.join(PROJECT_ROOT, "server/providers/claude-code-session.ts");
  const child = Bun.spawnSync(["bun", "-e", `const m = await import(${JSON.stringify(module)}); console.log(m.mcpConfigDir()); process.exit(0);`], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", HOME: root, USERPROFILE: root, TOPICS_HOME: root, DATA_DIR: root, TOPICS_DATA_DIR: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), ...env },
  });
  expect({ code: child.exitCode, dir: child.stdout.toString().trim(), err: child.stderr.toString() }).toEqual({ code: 0, dir: path.join(tmp, "topics-mcp"), err: "" });
});

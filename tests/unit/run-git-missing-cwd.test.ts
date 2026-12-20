import { test, expect } from "bun:test";
import { runGit } from "../../server/services/turn-checkpoints";

/** @covers SUBAGENT-36 */
// A vanished cwd used to surface as `ENOENT posix_spawn 'git'` and a spawn_agent HTTP 500.
test("runGit answers a failed git (127) when the cwd does not exist, never throws", async () => {
  const r = await runGit(["remote", "get-url", "origin"], "/nonexistent/dir/for/test");
  expect(r.code).toBe(127);
  expect(r.stderr).toContain("does not exist");
});

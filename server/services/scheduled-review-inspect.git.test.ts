/**
 * The inspector's checkout runs a delivered test with the packages the
 * repository has installed, the client's included.
 *
 * @covers LAND-17
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { inspectDelivery } from "./scheduled-review-inspect";

const root = mkdtempSync(join(tmpdir(), "inspect-git-"));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]): string => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
};

function write(repo: string, path: string, content: string): void {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), content);
}

describe("the checkout of a delivery that touches a client test", () => {
  test("resolves a package installed only under client/, and leaves it installed", async () => {
    const remote = join(root, "remote");
    const repo = join(root, "repo");
    git(root, "init", "-q", "--bare", "-b", "main", remote);
    git(root, "clone", "-q", remote, repo);
    git(repo, "checkout", "-q", "-B", "main");
    write(repo, ".gitignore", "node_modules\n");
    write(repo, "client/src/probe.test.ts", [
      'import { expect, test } from "bun:test";',
      'import { answer } from "client-only-probe";',
      'test("sees the client install", () => expect(answer).toBe(42));',
      "",
    ].join("\n"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "delivery");
    git(repo, "push", "-q", "origin", "main");
    write(repo, "client/node_modules/client-only-probe/index.js", "export const answer = 42;\n");

    const report = await inspectDelivery(repo, "probe-card", git(repo, "rev-parse", "HEAD"), ["client/src/probe.test.ts"]);

    expect(report).toEqual({ kind: "green", tested: ["client/src/probe.test.ts"] });
    expect(existsSync(join(repo, "client/node_modules/client-only-probe/index.js"))).toBe(true);
  });
});

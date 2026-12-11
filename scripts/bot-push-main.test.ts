/**
 * @covers GATE-02
 *
 * The bots push to main with the deploy key when the secret is there, and with
 * today's `origin` (GITHUB_TOKEN) when it is not, so this can land before the
 * merge queue ruleset is switched on.
 *
 * @covers GATE-22
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const script = join(root, "scripts/bot-push-main.sh");
const tmp = mkdtempSync(join(tmpdir(), "bot-push-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// A fake git on PATH: records its args, GIT_SSH_COMMAND and the key file it points at.
const bin = join(tmp, "bin");
const log = join(tmp, "log");
Bun.spawnSync(["mkdir", "-p", bin]);
writeFileSync(
  join(bin, "git"),
  `#!/bin/bash
key="$(printf '%s' "$GIT_SSH_COMMAND" | sed -n 's/.*-i \\([^ ]*\\).*/\\1/p')"
{ echo "args=$*"; echo "ssh=$GIT_SSH_COMMAND"; [ -n "$key" ] && echo "key=$(cat "$key")" && echo "mode=$(stat -c %a "$key" 2>/dev/null || stat -f %Lp "$key")"; } > "${log}"
exit "\${FAKE_GIT_EXIT:-0}"
`,
);
chmodSync(join(bin, "git"), 0o755);

function run(env: Record<string, string | undefined>) {
  const res = Bun.spawnSync(["bash", script], {
    env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: tmp, GITHUB_REPOSITORY: "armonia/topics-app", ...env },
  });
  return { code: res.exitCode, log: readFileSync(log, "utf8") };
}

test("with the key: SSH push to the repo, key file 0600, pinned host key", () => {
  const { code, log } = run({ MAIN_PUSH_DEPLOY_KEY: "PRIVATE-KEY" });
  expect(code).toBe(0);
  expect(log).toContain("args=push git@github.com:armonia/topics-app.git HEAD:main");
  expect(log).toContain("key=PRIVATE-KEY");
  expect(log).toContain("mode=600");
  expect(log).toContain("StrictHostKeyChecking=yes");
});

test("without the key, or with an empty one: today's push through origin", () => {
  for (const env of [{}, { MAIN_PUSH_DEPLOY_KEY: "" }] as Record<string, string>[]) {
    const { code, log } = run(env);
    expect(code).toBe(0);
    expect(log).toContain("args=push origin HEAD:main");
    expect(log).toContain("ssh=\n");
  }
});

test("git's exit code reaches the caller (auto-bump's 'main moved' branch)", () => {
  expect(run({ MAIN_PUSH_DEPLOY_KEY: "K", FAKE_GIT_EXIT: "1" }).code).toBe(1);
  expect(run({ FAKE_GIT_EXIT: "1" }).code).toBe(1);
});

const workflow = (name: string) => readFileSync(join(root, ".github/workflows", name), "utf8");

test.each(["auto-bump.yml", "e2e-nightly.yml", "mutation.yml"])(
  "%s pushes main only through the script, with the secret in env",
  (name) => {
    const text = workflow(name);
    expect(text).toContain("bash scripts/bot-push-main.sh");
    expect(text).toContain("MAIN_PUSH_DEPLOY_KEY: ${{ secrets.MAIN_PUSH_DEPLOY_KEY }}");
    expect(text).not.toMatch(/^\s*(if !\s+)?git push origin/m);
  },
);

test("every bot commit on main carries the skip-ci marker: a deploy key push starts the CI", () => {
  for (const name of ["auto-bump.yml", "e2e-nightly.yml", "mutation.yml"]) {
    const commits = [...workflow(name).matchAll(/git commit [^\n]*-[a-z]*m "([^"]+)"/g)].map((m) => m[1]);
    expect(commits.length).toBeGreaterThan(0);
    for (const msg of commits) expect(msg).toContain("[skip ci]");
  }
});

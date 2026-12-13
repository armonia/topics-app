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
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const workflow = (name: string) => readFileSync(join(root, ".github/workflows", name), "utf8");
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
{ echo "args=$*"; echo "ssh=$GIT_SSH_COMMAND"; [ -n "$key" ] && echo "keypath=$key" && echo "key=$(cat "$key")" && echo "mode=$(stat -c %a "$key" 2>/dev/null || stat -f %Lp "$key")"; } > "${log}"
[ -n "\${FAKE_GIT_OUTPUT:-}" ] && printf '%s\n' "$FAKE_GIT_OUTPUT" >&2
exit "\${FAKE_GIT_EXIT:-0}"
`,
);
chmodSync(join(bin, "git"), 0o755);

function run(env: Record<string, string | undefined>) {
  const res = Bun.spawnSync(["bash", script], {
    env: { PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: tmp, GITHUB_REPOSITORY: "armonia/topics-app", ...env },
  });
  return { code: res.exitCode, log: readFileSync(log, "utf8"), out: res.stdout.toString() + res.stderr.toString() };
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

const GH013 = "remote: error: GH013: Repository rule violations found for refs/heads/main.\n ! [remote rejected] HEAD -> main (push declined due to repository rule violations)";
const NON_FAST_FORWARD = " ! [rejected]        HEAD -> main (fetch first)\nerror: failed to push some refs\nhint: Updates were rejected because the remote contains work that you do not have locally (non-fast-forward)";

test("a real non-fast-forward exits 2: the caller's 'main moved' branch", () => {
  for (const key of ["K", undefined]) {
    const r = run({ MAIN_PUSH_DEPLOY_KEY: key, FAKE_GIT_EXIT: "1", FAKE_GIT_OUTPUT: NON_FAST_FORWARD });
    expect(r.code).toBe(2);
    expect(r.out).not.toContain("::error::");
  }
});

test("a refused push (GH013, auth, unknown) exits 1 with an ::error::, never 'main moved'", () => {
  for (const output of [GH013, "git@github.com: Permission denied (publickey).", "fatal: something else"]) {
    for (const key of ["K", undefined]) {
      const r = run({ MAIN_PUSH_DEPLOY_KEY: key, FAKE_GIT_EXIT: "1", FAKE_GIT_OUTPUT: output });
      expect(r.code).toBe(1);
      expect(r.out).toContain("::error::");
    }
  }
});

test("the key file is gone after the script exits, pushed or refused", () => {
  for (const exit of ["0", "1"]) {
    const r = run({ MAIN_PUSH_DEPLOY_KEY: "K", FAKE_GIT_EXIT: exit, FAKE_GIT_OUTPUT: GH013 });
    const path = r.log.match(/^keypath=(.+)$/m)?.[1];
    expect(path).toBeTruthy();
    expect(existsSync(path!)).toBe(false);
  }
});

// The auto-bump push step, run for real against a stub script with each exit code.
test("auto-bump: exit 2 is a quiet 'main moved', exit 1 is a red job, 0 ships", () => {
  const block = workflow("auto-bump.yml").match(/ {10}rc=0; bash scripts\/bot-push-main\.sh[\s\S]*?echo "sha=[^\n]*\n/)![0];
  for (const [rc, want, ships] of [[0, 0, true], [2, 0, false], [1, 1, false]] as const) {
    const out = join(tmp, `gh-out-${rc}`);
    writeFileSync(out, "");
    const stub = join(tmp, "scripts");
    Bun.spawnSync(["mkdir", "-p", stub]);
    writeFileSync(join(stub, "bot-push-main.sh"), `exit ${rc}\n`);
    const res = Bun.spawnSync(["bash", "-c", `set -e\n${block}`], {
      cwd: tmp,
      env: { ...process.env, GITHUB_OUTPUT: out, APPROVED_SHA: "abc" },
    });
    expect(res.exitCode).toBe(want);
    expect(readFileSync(out, "utf8").includes("sha=")).toBe(ships);
  }
});


// The nightly and the mutation job moved to ci-state (GATE-36): only the release bump still pushes main.
test.each(["auto-bump.yml"])(
  "%s pushes main only through the script, with the secret in env",
  (name) => {
    const text = workflow(name);
    expect(text).toContain("bash scripts/bot-push-main.sh");
    expect(text).toContain("MAIN_PUSH_DEPLOY_KEY: ${{ secrets.MAIN_PUSH_DEPLOY_KEY }}");
    expect(text).not.toMatch(/^\s*(if !\s+)?git push origin/m);
  },
);

test("every bot commit on main carries the skip-ci marker: a deploy key push starts the CI", () => {
  for (const name of ["auto-bump.yml"]) {
    const commits = [...workflow(name).matchAll(/git commit [^\n]*-[a-z]*m "([^"]+)"/g)].map((m) => m[1]);
    expect(commits.length).toBeGreaterThan(0);
    for (const msg of commits) expect(msg).toContain("[skip ci]");
  }
});

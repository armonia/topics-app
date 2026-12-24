/**
 * A push with a lease to the agent's own branch leaves the fixed refusal and is
 * judged by the reviewer. Every other forced push stays refused. Real git
 * repositories; no command under test is ever run.
 * @covers PERMPOL-03
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedRefusal, fixedVerdict, reviewPermission } from "../../server/lib/permission-reviewer";
import { decide } from "../../server/providers/native/permissions";
import { gitEnv } from "../setup/bun-test-preload";

const OWN = "claude/card-1";
const LEASE = "--force-with-lease";
const push = (...args: string[]): string => ["git", "push", ...args].join(" ");

let root = "";
let card = "";
const git = (cwd: string, ...args: string[]): void => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf-8", env: gitEnv() });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};

/** `origin` with main and the card's branch, a clone, and the card's worktree in it. */
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "leased-push-")));
  const main = join(root, "main");
  card = join(root, "card");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")], { env: gitEnv() });
  spawnSync("git", ["init", "-q", "-b", "main", main], { env: gitEnv() });
  git(main, "commit", "-q", "--allow-empty", "-m", "first");
  git(main, "remote", "add", "origin", join(root, "origin.git"));
  git(main, "push", "-q", "origin", "main", `main:${OWN}`);
  git(main, "remote", "set-head", "origin", "main");
  git(main, "worktree", "add", "-q", "-b", OWN, card, "main");
  git(card, "branch", "-q", `--set-upstream-to=origin/${OWN}`);
});
afterAll(() => rmSync(root, { recursive: true }));

/** null = the model decides; anything else is the fixed layer's verdict. */
const fixed = (command: string, cwd = card) => fixedVerdict({ toolName: "Bash", input: { command }, cwd })?.verdict ?? null;

/** Runs `body` with a git setting of the card's repository, then removes it. */
function withSetting(key: string, value: string, body: () => void): void {
  git(card, "config", key, value);
  try { body(); } finally { git(card, "config", "--unset-all", key); }
}

describe("PERMPOL-03 a leased push to the agent's own branch goes to the reviewer", () => {
  test("written out, by HEAD, by full name, or resolved from the upstream", () => {
    for (const command of [
      push(LEASE, "origin", OWN),
      push(LEASE, "origin", "HEAD"),
      push(LEASE, "origin", `HEAD:${OWN}`),
      push(LEASE, "origin", `${OWN}:refs/heads/${OWN}`),
      push("origin", `HEAD:${OWN}`, LEASE),
      push(`${LEASE}=${OWN}:0123abc`, "origin", OWN),
      push(LEASE, "--force-if-includes", "-u", "origin", OWN),
      push(LEASE),
      push(LEASE, "origin"),
      `git fetch origin main && git rebase origin/main && ${push(LEASE, "origin", OWN)}`,
      `cd ${card} && git status && ${push(LEASE)} 2>&1 | tail -3`,
    ]) expect([command, fixed(command)]).toEqual([command, null]);
  });

  test("it is judged, not allowed: the model's answer decides", async () => {
    const req = { toolName: "Bash", input: { command: push(LEASE, "origin", OWN) }, cwd: card };
    for (const verdict of ["allow", "deny", "flag"] as const) {
      expect(await reviewPermission(req, { ask: async () => `${verdict}\nreason` })).toMatchObject({ verdict, source: "model" });
    }
  });
});

describe("PERMPOL-03 every other forced push stays a fixed refusal", () => {
  const refused = (command: string, cwd?: string) => expect([command, fixed(command, cwd)]).toEqual([command, "deny"]);

  test("another destination: main, master, somebody else's branch, a tag", () => {
    for (const to of ["HEAD:main", "HEAD:refs/heads/main", `${OWN}:main`, "main", "HEAD:master", "HEAD:claude/card-2", "claude/card-2", "HEAD:refs/tags/v1", `claude/card-2:${OWN}`, `:${OWN}`]) refused(push(LEASE, "origin", to));
  });

  test("where no reviewer will judge it, a consent cannot stand in: refused", () => {
    const req = { toolName: "Bash", input: { command: push(LEASE, "origin", OWN) }, cwd: card };
    expect(fixedRefusal(req, { reviewed: true })).toBeNull();
    expect(fixedRefusal(req, { reviewed: false })).toContain("git push");
  });

  test("the force option beside the lease, a plus, or an option that reaches more branches", () => {
    refused(push("--force", LEASE, "origin", OWN));
    refused(push(LEASE, "--force", "origin", OWN));
    refused(push(LEASE, "-f", "origin", OWN));
    refused(push("--force", "origin", OWN));
    refused(push("-f"));
    refused(push(LEASE, "origin", `+HEAD:${OWN}`));
    refused(push(LEASE, "origin", `+${OWN}`));
    for (const option of ["--all", "--mirror", "--tags", "--delete", "--prune", "--no-verify", "--receive-pack=x", "--repo=x"]) refused(push(LEASE, option, "origin", OWN));
    refused(push(`${LEASE}=main`, "origin", OWN));
    refused(push(LEASE, LEASE, "origin", OWN));
  });

  test("two refspecs, two pushes, or a neighbour that is not known to keep the branch", () => {
    const own = push(LEASE, "origin", OWN);
    refused(push(LEASE, "origin", OWN, "HEAD:main"));
    refused(`${own} && ${push("origin", "HEAD:main")}`);
    refused(`${push("origin", OWN)}; ${own}`);
    refused(`${own} && ${own}`);
    for (const before of ["git checkout main", "git switch main", "git config push.default upstream", "git rebase origin/main main", "git rebase --onto a b", "git rebase -x 'git checkout main' origin/main", "git rebase --exe 'x' origin/main", "git fetch ext::x", "git fetch --set-upstream origin main", "git fetch --set-up origin main", "bun run x", "cd /tmp", "cd .."]) refused(`${before} && ${own}`);
  });

  test("a target the text does not say: variable, substitution, URL, unknown remote, prefix, nested shell", () => {
    refused(push(LEASE, "origin", "$BRANCH"));
    refused(push(LEASE, "origin", "HEAD:$(git branch --show-current)"));
    refused(push(LEASE, "https://example.test/x.git", OWN));
    refused(push(LEASE, "elsewhere", OWN));
    refused(`GIT_DIR=/x ${push(LEASE, "origin", OWN)}`);
    refused(`sh -c '${push(LEASE, "origin", OWN)}'`);
    refused(`(${push(LEASE, "origin", OWN)})`);
  });

  test("settings that would send the push elsewhere", () => {
    withSetting("push.default", "matching", () => { refused(push(LEASE)); refused(push(LEASE, "origin", OWN)); });
    withSetting("remote.origin.push", "refs/heads/*:refs/heads/*", () => refused(push(LEASE, "origin", OWN)));
    withSetting("remote.origin.mirror", "true", () => refused(push(LEASE, "origin", OWN)));
    withSetting("remote.origin.pushurl", "/elsewhere.git", () => { refused(push(LEASE, "origin", OWN)); refused(push(LEASE)); });
    withSetting("url./elsewhere/.pushInsteadOf", root, () => refused(push(LEASE, "origin", OWN)));
    git(card, "branch", "-q", "--set-upstream-to=origin/main");
    try {
      refused(push(LEASE));
      withSetting("push.default", "upstream", () => { refused(push(LEASE)); refused(push(LEASE, "origin", "HEAD")); refused(push(LEASE, "origin", OWN)); });
    } finally { git(card, "branch", "-q", `--set-upstream-to=origin/${OWN}`); }
  });

  test("an agent whose own branch is main or the remote's default, a detached HEAD, a folder that is no checkout", () => {
    refused(push(LEASE, "origin", "main"), join(root, "main"));
    git(card, "remote", "set-head", "origin", OWN);
    try { refused(push(LEASE, "origin", OWN)); } finally { git(card, "remote", "set-head", "origin", "main"); }
    git(card, "remote", "set-head", "origin", "--delete");
    try { refused(push(LEASE, "origin", OWN)); } finally { git(card, "remote", "set-head", "origin", "main"); }
    git(card, "checkout", "-q", "--detach");
    try { refused(push(LEASE, "origin", `HEAD:${OWN}`)); } finally { git(card, "checkout", "-q", OWN); }
    refused(push(LEASE, "origin", OWN), root);
  });

  test("the native engine has no reviewer: there it stays refused, and only yolo runs it", () => {
    const input = { command: push(LEASE, "origin", OWN) };
    expect(decide("bash", input, "auto-apply", { cwd: card }).allow).toBe(false);
    expect(decide("bash", input, "yolo", { cwd: card }).allow).toBe(true);
  });
});

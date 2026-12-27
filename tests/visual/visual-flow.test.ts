/**
 * The two scripts of visual.yml (and bot-push-main.sh) on real git repositories, with a renderer that
 * draws each "png" from a source file instead of a browser.
 *
 * @covers LAYOUT-44
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../setup/bun-test-preload";

const repo = new URL("../..", import.meta.url).pathname;
const tmp = mkdtempSync(join(tmpdir(), "visual-flow-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SHOTS = "tests/visual/__screenshots__/visual-desktop";
const BIN = join(tmp, "bin");
mkdirSync(BIN);
const tool = (name: string, body: string) => {
  writeFileSync(join(BIN, name), `#!/bin/bash\n${body}`);
  chmodSync(join(BIN, name), 0o755);
};
// A screen is the concatenation of ui/<screen>/*: two branches can change one screen in different files.
// Like Playwright, each run starts by wiping its output folder.
tool("render", `rm -rf test-results; code=0
for d in ui/*/; do
  s=$(basename "$d"); png=${SHOTS}/$s.png; now=$(cat "$d"*)
  if [ -f "$png" ] && [ "$(cat "$png")" = "$now" ]; then continue; fi
  if [[ " $* " == *--update-snapshots=changed* ]]; then mkdir -p ${SHOTS}; echo "$now" > "$png"; continue; fi
  mkdir -p test-results/artifacts/$s-visual-desktop; echo "$now" > test-results/artifacts/$s-visual-desktop/$s-diff.png; code=1
done
exit $code
`);
// The merged PRs (named after their squash subject, carrying the label when $PR_DATA/labelled has them)
// and the artifacts of their screens runs ($PR_DATA/runs/<head sha>).
const PR_DATA = join(tmp, "pr-data");
// The merge queue and the PR API, as far as bot-push-main.sh asks: queue size in
// QUEUE, one PR whose merge squashes its branch into origin/main, held back while QUEUE_HOLD=1.
tool("gh", `case "$*" in
  *commits/*/pulls*) sha=\${2%/pulls}; name=$(git log -1 --format=%s "\${sha##*/}")
    if [ -f "${PR_DATA}/labelled/$name" ]; then echo "$name head-$name"; fi ;;
  *actions/artifacts*) head=\${2#*name=visual-labelled-}; head=\${head%%&*}; if [ -d "${PR_DATA}/runs/$head" ]; then echo "$head"; fi ;;
  "run download"*) cp "${PR_DATA}/runs/$3/labelled-screens.txt" "\${@: -1}/" ;;
  "api graphql"*) echo "\${QUEUE:-0}" ;;
  *head_sha=*) [[ "$*" == *workflows/ci.yml* ]] || echo 1 ;;
  "pr list"*) if [ -f "$PR_STATE/open" ]; then echo 7; fi ;;
  "pr create"*) echo x >> "$PR_STATE/created"; touch "$PR_STATE/open"; echo https://github.com/o/r/pull/7 ;;
  "pr merge"*) [ "\${QUEUE_HOLD:-}" = 1 ] && exit 0
    q=$(mktemp -d); git clone -q "$(git remote get-url origin)" "$q/c"; cd "$q/c"
    git merge -q --squash origin/visual-baselines/main
    git -c user.name=queue -c user.email=q@q commit -qm "$(git log -1 --format=%B origin/visual-baselines/main)"
    git push -q origin main; git rev-parse HEAD > "$PR_STATE/merged"; rm "$PR_STATE/open" ;;
  *headRefOid*) echo deadbeef ;;
  *isInMergeQueue*) echo true ;;
  "pr view"*) if [ -f "$PR_STATE/merged" ]; then echo "MERGED $(cat "$PR_STATE/merged")"; else echo "OPEN "; fi ;;
esac
exit 0
`);
tool("push", 'echo "$BOT_PUSH_WAIT_QUEUE" > "$PUSH_LOG"; [ "${QUEUE_BUSY:-}" = 1 ] && exit 4; git push -q origin HEAD:main\n');

let n = 0;
function sh(cwd: string, cmd: string[], env: Record<string, string> = {}) {
  const res = Bun.spawnSync(cmd, {
    cwd,
    env: { ...gitEnv(), PATH: `${BIN}:${process.env.PATH}`, VISUAL_TEST: "render", VISUAL_BASE_SETUP: "true", VISUAL_PUSH: "push", GITHUB_REPOSITORY: "o/r", ...env },
  });
  return { code: res.exitCode, out: res.stdout.toString() + res.stderr.toString() };
}
function git(cwd: string, ...args: string[]) {
  const res = sh(cwd, ["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  if (res.code !== 0) throw new Error(`git ${args.join(" ")}: ${res.out}`);
  return res.out;
}
function commit(cwd: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "change");
}
/** A bare origin and a clone on main with two screens and their baselines. */
function project() {
  const origin = join(tmp, `origin-${++n}.git`);
  const dir = join(tmp, `work-${n}`);
  git(tmp, "init", "-q", "--bare", "-b", "main", origin);
  git(tmp, "clone", "-q", origin, dir);
  git(dir, "checkout", "-qb", "main");
  for (const f of ["visual-lib.sh", "visual-pr.sh", "visual-refresh.sh", "visual-expected.ts", "bot-push-main.sh"]) {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    cpSync(join(repo, "scripts", f), join(dir, "scripts", f));
  }
  commit(dir, {
    ".gitignore": "test-results/\nvisual-diff/\n",
    "ui/chat/header": "header", "ui/chat/footer": "footer", "ui/home/body": "home",
    [`${SHOTS}/chat.png`]: "footerheader\n",
    [`${SHOTS}/home.png`]: "home\n",
  });
  git(dir, "push", "-q", "origin", "main");
  return dir;
}
function branch(dir: string, name: string, files: Record<string, string>) {
  git(dir, "checkout", "-q", "-b", name, "main");
  commit(dir, files);
  git(dir, "checkout", "-q", "main");
}
/** What GitHub checks out for a pull request: the branch merged into main. */
function screens(dir: string, name: string, env: Record<string, string> = {}) {
  git(dir, "checkout", "-q", "--detach", "main");
  git(dir, "merge", "-q", "--no-ff", "-m", "pr", name);
  rmSync(join(dir, "visual-diff"), { recursive: true, force: true });
  const res = sh(dir, ["bash", "scripts/visual-pr.sh"], env);
  git(dir, "checkout", "-qf", "main");
  git(dir, "clean", "-qfd", "tests");
  return res;
}
const merge = (dir: string, name: string) => {
  git(dir, "merge", "-q", "--squash", name);
  git(dir, "commit", "-qm", name);
  git(dir, "push", "-q", "origin", "main");
};
/** A labelled PR: its screens job runs, what it recorded is kept as the run's artifact, then it merges. */
function mergeWithLabel(dir: string, name: string) {
  expect(screens(dir, name, { LABELLED: "true" }).code).toBe(0);
  const record = join(dir, "visual-diff/labelled-screens.txt");
  if (existsSync(record)) cpSync(record, join(PR_DATA, "runs", `head-${name}`, "labelled-screens.txt"), { recursive: true });
  mkdirSync(join(PR_DATA, "labelled"), { recursive: true });
  writeFileSync(join(PR_DATA, "labelled", name), "");
  merge(dir, name);
}
const refresh = (dir: string, env: Record<string, string> = {}) =>
  sh(dir, ["bash", "scripts/visual-refresh.sh"], { PUSH_LOG: join(tmp, "push.log"), ...env });
/** Busy queue with the enqueue token: the real bot-push-main.sh, against the fake gh. */
function queued(dir: string, env: Record<string, string> = {}) {
  const state = join(tmp, `pr-${n}`);
  mkdirSync(state, { recursive: true });
  const res = sh(dir, ["bash", "scripts/visual-refresh.sh"], {
    VISUAL_PUSH: "bash scripts/bot-push-main.sh", BOT_PUSH_ENQUEUE: "1", QUEUE: "3",
    BOT_PUSH_POLL_SEC: "0", PR_STATE: state, MAIN_PUSH_DEPLOY_KEY: "", RUNNER_TEMP: tmp, ...env,
  });
  git(dir, "checkout", "-qf", "main");
  git(dir, "fetch", "-q", "origin");
  git(dir, "reset", "-q", "--hard", "origin/main");
  return { ...res, state };
}
const shot = (dir: string, s: string) => readFileSync(join(dir, SHOTS, `${s}.png`), "utf8");
const declare = (name: string, screen: string) => ({ [`tests/visual/expected/${name}.txt`]: `visual-desktop/${screen}.png\n` });

describe("visual baselines without png on branches", () => {
  test("two PRs on the same screen merge with no conflict and main redraws both", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    branch(dir, "b", { "ui/chat/footer": "footer B", ...declare("b", "chat") });
    expect(screens(dir, "a").code).toBe(0);
    expect(screens(dir, "b").code).toBe(0);
    merge(dir, "a");
    merge(dir, "b");
    // main moves while the screens are drawn: the refresh commit is replayed on top of it.
    const other = join(tmp, `other-${n}`);
    git(tmp, "clone", "-q", join(tmp, `origin-${n}.git`), other);
    commit(other, { "notes.md": "n" });
    git(other, "push", "-q", "origin", "main");
    expect(refresh(dir).code).toBe(0);
    expect(shot(dir, "chat")).toBe("footer Bheader A\n");
    expect(existsSync(join(dir, "tests/visual/expected/a.txt"))).toBe(false);
    expect(readFileSync(join(tmp, "push.log"), "utf8")).toBe("1\n");
    expect(git(dir, "log", "-1", "--format=%s", "origin/main")).toContain("[skip ci]");
  });

  test("an undeclared change is red even while main's baselines are behind", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    merge(dir, "a");
    branch(dir, "sneaky", { "ui/home/body": "moved by accident" });
    const res = screens(dir, "sneaky");
    expect(res.code).toBe(1);
    expect(res.out).toContain('"outside":["visual-desktop/home.png"]');
    expect(existsSync(join(dir, "visual-diff/home-visual-desktop/home-diff.png"))).toBe(true);
    expect(existsSync(join(dir, "visual-diff/chat-visual-desktop"))).toBe(false);
  });

  test("another PR's declaration does not cover this one", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    merge(dir, "a");
    branch(dir, "c", { "ui/chat/footer": "footer C" });
    expect(screens(dir, "c").code).toBe(1);
    expect(screens(dir, "c", { LABELLED: "true" }).code).toBe(0);
  });

  test("a PR that moves nothing is green on stale baselines", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    merge(dir, "a");
    branch(dir, "docs", { "notes.md": "n" });
    expect(screens(dir, "docs").code).toBe(0);
  });

  test("a PR may not commit a baseline", () => {
    const dir = project();
    branch(dir, "a", { [`${SHOTS}/chat.png`]: "mine\n" });
    const res = screens(dir, "a");
    expect(res.code).toBe(1);
    expect(res.out).toContain("only main writes");
  });

  test("on main an undeclared screen keeps its baseline and the run is red", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", "ui/home/body": "oops", ...declare("a", "chat") });
    merge(dir, "a");
    expect(refresh(dir).code).toBe(1);
    expect(shot(dir, "chat")).toBe("footerheader A\n");
    expect(shot(dir, "home")).toBe("home\n");
    expect(refresh(dir, { ACCEPT_ALL: "true" }).code).toBe(0);
    expect(shot(dir, "home")).toBe("oops\n");
  });

  test("a labelled PR authorizes on main only the screens it changed itself", () => {
    const dir = project();
    // x gets in without declaring anything, then y (labelled, another screen) is refreshed with it.
    branch(dir, "x", { "ui/home/body": "moved by accident" });
    merge(dir, "x");
    branch(dir, "y", { "ui/chat/footer": "footer Y", "client/y": "y" });
    mergeWithLabel(dir, "y");
    const res = refresh(dir);
    expect(shot(dir, "home")).toBe("home\n");
    expect(shot(dir, "chat")).toBe("footer Yheader\n");
    expect(res.out).toContain('"outside":["visual-desktop/home.png"]');
    expect(res.code).toBe(1);
  });

  test("with the queue busy the baselines reach main through a PR", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    merge(dir, "a");
    const res = queued(dir);
    expect(res.out).toContain("landed as");
    expect(res.code).toBe(0);
    expect(shot(dir, "chat")).toBe("footerheader A\n");
    expect(existsSync(join(dir, "tests/visual/expected/a.txt"))).toBe(false);
    const message = git(dir, "log", "-1", "--format=%B");
    expect(message).toContain("Req: LAYOUT-44");
    expect(message).not.toContain("[skip ci]");
  });

  test("an open baseline PR is waited on, not duplicated, and passes its own screens job", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    merge(dir, "a");
    const hold = { QUEUE_HOLD: "1", BOT_PUSH_ENQUEUE_TIMEOUT_MIN: "0" };
    const first = queued(dir, hold);
    expect(first.code).toBe(0);
    const tip = git(dir, "rev-parse", "origin/visual-baselines/main");
    git(dir, "branch", "-qf", "visual-baselines/main", "origin/visual-baselines/main");
    // What the queue CI of the bot's own PR runs.
    const own = screens(dir, "visual-baselines/main", { HEAD_BRANCH: "visual-baselines/main" });
    expect(own.out).toContain("every committed picture is what the code draws");
    expect(own.code).toBe(0);
    // Even with an empty queue the next tick waits on the PR: nothing goes to main beside it.
    expect(queued(dir, { ...hold, QUEUE: "0" }).code).toBe(0);
    expect(git(dir, "rev-parse", "origin/visual-baselines/main")).toBe(tip);
    expect(readFileSync(join(first.state, "created"), "utf8")).toBe("x\n");
    expect(shot(dir, "chat")).toBe("footerheader\n");
    expect(queued(dir).code).toBe(0);
    expect(shot(dir, "chat")).toBe("footerheader A\n");
  });

  test("the bot's branch opens no door to a picture or a change of anyone else", () => {
    const dir = project();
    const env = { HEAD_BRANCH: "visual-baselines/main" };
    const asBot = (name: string, files: Record<string, string>) => {
      branch(dir, name, files);
      git(dir, "checkout", "-q", name);
      git(dir, "commit", "-q", "--amend", "--no-edit", "--author=visual-bot <visual-bot@users.noreply.github.com>");
      git(dir, "checkout", "-q", "main");
    };
    asBot("forged", { [`${SHOTS}/chat.png`]: "forged\n" });
    expect(screens(dir, "forged", env).out).toContain("not what the code draws");
    asBot("code", { "ui/chat/header": "header X", [`${SHOTS}/chat.png`]: "footerheader X\n" });
    expect(screens(dir, "code", env).out).toContain("changes more than baselines");
    branch(dir, "person", { [`${SHOTS}/chat.png`]: "mine\n" });
    expect(screens(dir, "person", env).out).toContain("only main writes");
  });

  test("without the enqueue token a busy queue pushes nothing and is not a failure", () => {
    const dir = project();
    branch(dir, "a", { "ui/chat/header": "header A", ...declare("a", "chat") });
    merge(dir, "a");
    const before = git(dir, "rev-parse", "origin/main");
    expect(refresh(dir, { QUEUE_BUSY: "1" }).code).toBe(0);
    expect(git(dir, "rev-parse", "origin/main")).toBe(before);
  });
});

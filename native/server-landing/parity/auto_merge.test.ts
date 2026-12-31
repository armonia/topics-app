/**
 * The automatic merge in Rust against the one in Bun, two ways:
 *
 * - every existing test of `task-automerge.ts` and `auto-land.ts` runs once per engine, must pass on both, and what the two
 *   engines answered, logged and asked of git must be equal, field by field;
 * - the pure functions are asked thousands of inputs, both engines in one process.
 *
 *   cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_auto_merge
 *   bun test ./native/server-landing/parity/auto_merge.test.ts
 *
 * `TOPICS_PARITY_ENGINE=bun` compares Bun with itself and needs no driver: it
 * proves that a recording is stable, so that a difference is a real one.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleBreakageReason } from "../../../scripts/lib/bundle/client-bundle";
import { makeSerialQueue } from "../../../server/lib/serial-queue";
import type { AutoLandBoard, AutoLandCard, AutoLandComment } from "../../../shared/land-stops";
import { defaultRunGit, GENERATED_BASELINES, runRepoScript, type DeclaredDelivery, type GitRunResult, type LandSkipCode, type TaskMergeTarget } from "../../../server/services/task-automerge";
import { runStaticGates } from "../../../server/services/task-automerge-gates";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { callAsync, DRIVER, stopDriver } from "./auto_merge-driver";
import { TOOLS } from "./auto_merge-ports";
import { readRecording } from "./auto_merge-recording";
import * as shim from "./auto_merge-shim";

const ROOT = join(import.meta.dir, "../../..");
const OTHER: shim.Engine = process.env.TOPICS_PARITY_ENGINE === "bun" ? "bun" : "rust";
const FILE_LIMIT = 15 * 60_000;
/** Test files run at once: most of their time is git, and some of them watch a clock. */
const LANES = 4;

/** The existing tests that call the ported functions. */
// `task-automerge-gates.test.ts` is not here: Rust names the failed script and runs a red
// twice, which Bun does not. Its cases live in `src/auto_merge/tests/pure.rs`.
const SUITES = [
  "server/services/task-automerge.test.ts",
  "server/services/task-automerge-attribution.test.ts",
  "server/services/task-automerge-build-artifact.test.ts",
  "server/services/task-automerge-carry.test.ts",
  "server/services/task-automerge-delivery.test.ts",
  "server/services/task-automerge-foreign-probe-isolation.test.ts",
  "server/services/task-automerge-last-look.test.ts",
  "server/services/task-automerge-origin-base.test.ts",
  "server/services/task-automerge-partial-land.test.ts",
  "server/services/task-automerge-prepush.test.ts",
  "server/services/task-automerge-ramo-potato.test.ts",
  "server/services/task-automerge-realign.test.ts",
  "server/services/task-automerge-realign-gates.test.ts",
  "server/services/task-automerge-realign-manifest.test.ts",
  "server/services/task-automerge-realign-manifest-foreign.test.ts",
  "server/services/task-automerge-sibling.test.ts",
  "server/services/auto-land.test.ts",
  "server/services/land-pr-conflict.test.ts",
  "server/services/merge-queue-card.test.ts",
  "server/services/merge-group-verdict.test.ts",
  "server/services/realign-collisions.spec-id.test.ts",
  "server/services/visual-proof.test.ts",
  "server/services/landing-files.test.ts",
  "server/services/node-check-worktree.test.ts",
  "server/services/node-delivery-meter.test.ts",
  "server/services/scheduled-review.test.ts",
  "server/services/worktree-gc-free-checkout.test.ts",
  "server/services/worktree-gc-residue.test.ts",
  "server/services/worktree-gc-review-land.test.ts",
  "server/services/worktree-gc-unregistered.test.ts",
  "server/routes/tasks-checks-delivery-spec-ids.test.ts",
  "server/routes/tasks-ci-phase.scheduled-review.test.ts",
  "server/routes/tasks.land-merged-pr.test.ts",
  "server/routes/tasks.review-bounce-cap.test.ts",
  "tests/unit/git-isolation.test.ts",
];

let scratch = "";
beforeAll(() => {
  if (OTHER === "rust" && !existsSync(DRIVER)) {
    throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_auto_merge (or set TOPICS_AUTO_MERGE_DRIVER)`);
  }
  scratch = mkdtempSync(join(tmpdir(), "auto-merge-parity-"));
});
afterAll(() => {
  stopDriver();
  rmSync(scratch, { recursive: true, force: true });
});

/** Imports a ported function and never gets to call it: its tests still run on both engines, and both record nothing. */
const NEVER_CALLS = new Set([
  // Every case removes the folder of its worktree, and `sweepWorktrees` asks `realDirt` only about folders that exist.
  "server/services/worktree-gc-review-land.test.ts",
]);

/**
 * `date`: the clock of every commit of both runs. Two repositories of one file
 * that make the same commit in the same second share its sha: with the real
 * clock, which shas are equal depended on how fast an engine was.
 */
async function runSuite(file: string, engine: shim.Engine, log: string, date: string): Promise<{ code: number; output: string }> {
  writeFileSync(log, "");
  const child = Bun.spawn(["bun", "test", "--preload", "./native/server-landing/parity/auto_merge-preload.ts", `./${file}`], {
    cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env, TOPICS_PARITY_ENGINE: engine, TOPICS_PARITY_LOG: log, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, output: `${out}\n${err}`.trim().split("\n").slice(-60).join("\n") };
}

describe("the existing tests, once per engine", () => {
  const lanes = makeSerialQueue();
  for (const [i, file] of SUITES.entries()) {
    test.concurrent(file, () => lanes.enqueue(String(i % LANES), async () => {
      const name = file.replaceAll("/", "-");
      const [first, second] = [join(scratch, `${name}.1`), join(scratch, `${name}.2`)];
      const date = new Date().toISOString();
      const bun = await runSuite(file, "bun", first, date);
      expect(bun.code, `Bun: ${bun.output}`).toBe(0);
      const other = await runSuite(file, OTHER, second, date);
      expect(other.code, `${OTHER}: ${other.output}`).toBe(0);
      const [expected, got] = [readRecording(first), readRecording(second)];
      // A file that never reaches the ported code would prove nothing.
      if (NEVER_CALLS.has(file)) expect(expected.entries.length).toBe(0);
      else expect(expected.entries.length).toBeGreaterThan(0);
      expect(got.entries.length, "calls recorded").toBe(expected.entries.length);
      // One by one, for a difference that can be read.
      for (const [i, entry] of expected.entries.entries()) expect(got.entries[i], `call ${i + 1}`).toEqual(entry);
      expect(got.late).toEqual(expected.late);
    }), 4 * FILE_LIMIT);
  }
});

const attempt = <T>(work: () => T): unknown => {
  try { return work() ?? null; } catch (e) { return { threw: e instanceof Error ? e.message : String(e) }; }
};

/** Asks both engines the same inputs and shows the first differences only. */
function agree<I>(inputs: readonly I[], answer: (input: I) => unknown): void {
  const by = (engine: shim.Engine) => {
    shim.useEngine(engine);
    return inputs.map((input) => attempt(() => answer(input)));
  };
  const [bun, other] = [by("bun"), by(OTHER)];
  const differ = inputs.flatMap((input, i) => (Bun.deepEquals(bun[i], other[i]) ? [] : [{ input, bun: bun[i], other: other[i] }]));
  expect(differ.slice(0, 10), `${differ.length} of ${inputs.length} differ`).toEqual([]);
}

const pairs = <A, B>(as: readonly A[], bs: readonly B[]): Array<[A, B]> => as.flatMap((a) => bs.map((b): [A, B] => [a, b]));

/** The cases that surprise a translation of the path rules. */
const TRICKY_PATHS = [
  "", "/", ".", "a", "a/", "/a", "a/b", "a/x/b", "a/x/y/b", "ab", "axb", "b", "a//b", "./a", "../a", "a/.b", ".a", ".a/b",
  "README", "README.md", "readme.MD", "README-x", "READMEX", "src/README.md", "\nREADME.md", "LICENSE", "LICENSE.txt", "license", "PRIVACY.md", "SECURITY.md", "THIRD-PARTY-NOTICES", "THIRD-PARTY-NOTICES.txt",
  "x.TSX", "x.tsx", "x.tsx.bak", "x.jsx", "x.vue", "x.svelte", "x.astro", "x.css", "x.scss", "x.sass", "x.less", "x.HTML", "x.htm", "tsx", ".tsx", "x.css\n",
  "x.test.ts", "x.test.tsx", "x.test.mts", "x.spec.js", "x.spec.jsx", "x.TEST.ts", "client/src/push.test.ts", ".github/x.test.ts", ".gitlab/x.spec.ts", ".circleci/x.test.ts", ".buildkite/x.test.ts", "a/.github/x.test.ts", ".github", ".github/workflows/ci.yml", "a/.github/x",
  ".gitattributes", "a/.gitattributes", "x.gitattributes", ".gitattributes/x",
  "Dockerfile", "dockerfile", "a/Dockerfile", "Dockerfile.dev", "docker-compose.yml", "docker-compose.prod.yaml", "a/docker-compose-x.yml", "docker-compose/x.yml",
  "server/push.ts", "server/PUSH/x.ts", "a/pushed/b", "server/presence.ts", "discord", "server/notify.ts", "server/notes.ts", "mailer/x.ts", "email.ts", "channels/x", "a/channel", "voices.ts", "WhatsApp.ts", "telegram/x",
  "share", "share/x", "share.ts", "shared", "shared/x.ts", "a/shared/x.ts", "a/shared", "sharedx.ts", "a/shared.ts", "shares/x", "x-shared/y", "unshared/y", "server/shared-share/x", "guest.ts", "guests/x",
  "auth", "auth.ts", "author.ts", "authors/x", "authority.ts", "oauth.ts", "oauthor.ts", "authorauth.ts", "server/lib/authGate.ts", "a/unauthorized.ts",
  "token.ts", "tokenizer/x", "secret", "secrets/x", "crypto.ts", "encrypt/x", "script/x", "decrypted.ts", "cred.ts", "creds.ts", "creds", "creds/x", "credx.ts", "credsx.ts", "cred_a.ts", "cred-a.ts", "credé.ts", "credenza.ts", "credential.ts", "sacred.ts", "sacred/x",
  "permission.ts", "sandbox/x", "relay/x", "relayed.ts", "agent-env.ts", "child-env.ts", "child-environment/x", "license.ts", "licence.ts", "licens", "licen", "licenza.ts", "billing/x", "stripe.ts", "striped.ts", "pricing.ts", "price.ts",
  "package.json", "a/package.json", "package.json5", "xpackage.json", "bun.lock", "bun.lockb", "bun.lockbb", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bunfig.toml", "Cargo.toml", "Cargo.lock", "cargo.toml", "go.mod", "go.sum", "requirements.txt", "requirements-dev.txt", "a/requirementsX.txt", "requirements/x.txt", "pyproject.toml", "poetry.lock", "uv.lock", "Gemfile", "Gemfile.lock", "composer.json", "composer.lock",
  ".gitlab-ci.yml", "a/.gitlab-ci.yaml", "Jenkinsfile", "azure-pipelines.yml", "a/azure-pipelines.yaml",
  "__snapshots__/x", "a/__snapshots__/b.ts", "__snapshots__", "x-snapshots/y.png", "a/b-snapshots/c", "-snapshots/x", "x.snap", "a/x.snap", "x.snap/y", "x.snapx",
  "node_modules/x", "a/node_modules/b", "node_modules", "xnode_modules/y",
  "docs/a.md", "docs/b.md", "docs/z.md", "docs/-.md", "docs/].md", "docs/[a].md", "docs/a b.md", "docs/a\nb.md", "docs/è.md", "docs/e\u0300.md", "è.md", "é.md", "docs/😀.md", "😀.md", "a{b", "a}b", "{a}", "*.md", "\\x.md", "a\\b", "!a", "!server/x.ts", "a,b",
  "server/lib/git-numstat.ts", "server/services/tasks/x.ts", "server/routes/files.ts", "server.ts", "server", "server/", "client/src/state/board.ts", "client/vite.config.ts", "landing/index.ts", "scripts/check-eol.ts", "scripts/release/check-x.ts", "desktop-tauri/src-tauri/src/lib.rs", "native/src/lib.rs", "deploy/cloud-node/user-data.sh.tmpl",
];

/** The syntax of `Bun.Glob`, whole and broken. */
const GLOBS = [
  "", "*", "**", "***", "/", "/**", "**/", "**/*", "**/**", "?", "??", "*.*", "a", "a/", "a/*", "a/**", "a/**/b", "a/*/b", "a**", "**a", "a**/b", "a**b", "**/b", "*/b", "*b", "a/**/**/b", "a/***/b",
  "server/**", "server/*", "server/", "server", "./server/**", "/server/**", "server/**/*.ts", "server/*.ts", "server/**.ts", "**/*.test.ts", "**/*.{ts,tsx}", "*.{toml,lock}", "{client,landing}/**", "{client,landing}/**/*.ts", "server/{lib,services/**}/*.ts", "{,a}b", "{a,}b", "{a}", "{a,b}", "{a,{b,x}}/*", "{a,b", "a}b", "a{b", "a\\{b", "{}", "{,}", "a,b", "{**/x,y}.ts", "{*.md,docs/*}",
  "docs/?.md", "docs/??.md", "docs/[a-c]*.md", "docs/[!a-c]*.md", "docs/[^a-c]*.md", "docs/[abz].md", "docs/[a-]*.md", "docs/[-a].md", "docs/[]a].md", "docs/[\\]].md", "docs/[a", "docs/[]", "docs/[z-a].md", "docs/\\[a\\].md", "docs/[[:alpha:]].md", "docs/[é-ì].md",
  "!server/**", "!a", "!!a", "!", "\\!a", "!**/*.ts", "\\*.md", "\\\\x.md", "a\\\\b", "a\\", "a\\b",
  ".github/**", "**/.github/**", ".*", ".*/**", "**/.*", "è.md", "é.md", "?.md", "[è].md", "docs/*.md", "docs/* *", "README*", "readme*", "**/README.md", "+(a|b)", "@(a|b)", "!(a)", "*(a)", "scripts/**/check-*.ts", "**/check-*.ts", "deploy/**/*.tmpl", "**/x", "**/x/**", "x/**/", "a?b", "a/?", "*/*", "*/*/*",
];

const BOARD_PATHS = GLOBS.map((pattern, i) => ({ pattern, why: `rule ${i}` }));

describe("the pure functions, on many inputs", () => {
  test("every sentence and every destination of a land that landed nothing", () => {
    const source = readFileSync(join(ROOT, "server/services/task-automerge.ts"), "utf8");
    const union = source.slice(source.indexOf("export type LandSkipCode ="), source.indexOf("export interface LandFallout"));
    const codes = [...union.matchAll(/^ {2}\| "([a-z-]+)"/gm)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(25);
    const some = (values: Array<string | null | undefined>, key: string) => values.map((v) => (v === undefined ? {} : { [key]: v }));
    const contexts = pairs(some([undefined, null, "", "abc1234"], "deliveryCommit"), pairs(some([undefined, null, "", "  ", " topics/x \n"], "priorBranch"), some([undefined, "", " job rosso\nlog  ", "\ufeffx\u00a0"], "reason")))
      .map(([a, [b, c]]) => ({ ...a, ...b, ...c }));
    agree(pairs([...codes, "something-new", undefined], contexts), ([code, context]) => shim.landFallout(code as LandSkipCode, context));
    agree(codes, (code) => shim.landFallout(code as LandSkipCode));
  });

  test("a person's place: the paths of this repository and the tricky ones", () => {
    const listed = Bun.spawnSync(["git", "-c", "core.quotepath=false", "ls-files"], { cwd: ROOT, env: gitEnv() }).stdout.toString().split("\n").filter(Boolean);
    expect(listed.length).toBeGreaterThan(1000);
    agree([...TRICKY_PATHS, ...listed], (path) => shim.personPlace(path));
    agree(TRICKY_PATHS, (path) => shim.mayLandAloneByPlace(path));
  }, FILE_LIMIT);

  test("a board's own paths: the syntax of Bun.Glob, one pattern at a time", () => {
    agree(pairs(GLOBS, TRICKY_PATHS), ([pattern, path]) => shim.personPlace(path, [{ pattern, why: "this board" }]));
  }, FILE_LIMIT);

  test("the first rule of a board that matches is the one named", () => {
    agree(TRICKY_PATHS, (path) => shim.personPlace(path, BOARD_PATHS.toReversed()));
  });

  test("a whole delivery: which files make it a person's", () => {
    const windows = TRICKY_PATHS.map((_, i) => TRICKY_PATHS.slice(i, i + 4));
    agree(pairs([[], ...windows], [[], ["docs/a.md", "a"], ["x.test.ts"]]), ([files, judged]) => shim.classifyDelivery(files, new Set(judged), BOARD_PATHS.slice(27, 30)));
    agree([null, [], ...windows], (files) => shim.touchesServer(files));
  });

  test("the diff of a commit without what a replay changes", () => {
    const baseline = Object.keys(GENERATED_BASELINES)[0]!;
    const heads = ["diff --git a/x b/x", `diff --git a/${baseline} b/${baseline}`, "diff --git a/a b/c b/a b/c", "diff --git x y", "diff --git a/x b/x\r", "diff --git a/è b/è", `diff --git a/${baseline} b/other`, `diff --cc ${baseline}`];
    const bodies = ["", "index 1..2 100644", "index", " index 1..2", "@@ -1,2 +1,3 @@ fn x()", "@@", " @@ -1 +1 @@", "+a\n-b\n c", "+a\r\n-b\r", "+@@ -1 +1 @@", "\\ No newline at end of file", "+\ufeff", "\u00a0", "\ufeff", "+a\u2028b"];
    const one = pairs(heads, bodies).map(([head, body]) => `${head}\n${body}\n`);
    agree(["", "\n", " \n\t", ...bodies, ...one, ...pairs(one, one.slice(0, 40)).map(([a, b]) => a + b)], (diff) => shim.normalizePatch(diff));
  });

  test("two shas of one commit, and the row of the scheduled review", () => {
    const shas = [null, undefined, "", " ", "abc12", "abc123", "abc1234", "ABC1234", " abc1234\n", "abc1234def5678", "ABC1234DEF5678", "abc1235", "\u00a0abc1234", "a".repeat(40), "a".repeat(7), "a".repeat(41)];
    agree(pairs(shas, shas), ([a, b]) => shim.sameCommit(a, b));
    agree(shas.filter((s) => typeof s === "string"), (sha) => shim.scheduledReviewCmd(sha));
  });

  test("where a card's work lands", () => {
    const live: Array<TaskMergeTarget | null> = [null, { repoPath: "/repo", branch: "topics/a", defaultBranch: "main" }];
    const texts = [null, "", "  ", "topics/x", " topics/y \n", "\u00a0"];
    const declared: Array<DeclaredDelivery | null | undefined> = [null, undefined, ...pairs(texts, texts).map(([repoPath, branch]) => ({ repoPath, branch, ownRefs: ["topics/z"] }))];
    const defaults = ["main", "trunk", (repo: string) => `of ${repo}`, () => { throw new Error("no default branch"); }];
    agree(pairs(live, pairs(declared, defaults)), ([l, [d, by]]) => shim.chooseMergeTarget(l, d, by));
  });

  test("what a card declares of its own delivery", () => {
    const names = [null, "topics/a", " topics/b ", "", "-x", "a..b", "a.lock"];
    const tasks = pairs(names, pairs(names, [null, [], ["topics/a", " topics/c", "-bad", "", "topics/c"]]));
    agree(tasks, ([deliveryBranch, [priorBranch, pastDeliveryBranches]]) => shim.declaredDeliveryFor({
      getTask: () => ({ projectId: "p", deliveryBranch, priorBranch, pastDeliveryBranches }), resolveRepoPath: () => "/repo",
    })("t"));
    const throwing = () => { throw new Error("gone"); };
    agree([throwing, () => null], (resolveRepoPath) => shim.declaredDeliveryFor({ getTask: () => ({ projectId: "p" }), resolveRepoPath })("t"));
    agree([null, undefined], (task) => shim.declaredDeliveryFor({ getTask: () => task, resolveRepoPath: () => "/repo" })("t"));
  });
});

const COMMIT = "abc1234def5678";
const CARD: AutoLandCard = {
  status: "review", labels: [{ label: "invisibile" }], checksState: "pass", checksCommit: "abc1234def", checks: [{ ok: true, cmd: "github-ci:unit" }, { ok: true }],
  deliveryBranch: "topics/x", deliveryCommit: COMMIT,
};
const CARD_CHANGES: Array<Partial<AutoLandCard>> = [
  {}, { status: "done" }, { archived: true }, { archived: false }, { labels: [] }, { labels: [{ label: "visibile" }] }, { labels: [{ label: "invisibile" }, { label: "visibile" }] }, { labels: [{ label: "decisione" }] },
  { autoMergeIntent: "board" }, { autoMergeIntent: "yes" }, { autoMergeIntent: "no" },
  { checksState: "running" }, { checksState: "fail" }, { checksState: "unknown" }, { checksState: null },
  { checksCommit: null }, { checksCommit: "ABC1234" }, { checksCommit: "abc123" }, { checksCommit: "fff1234" },
  { checks: null }, { checks: [] }, { checks: [{ ok: true }] }, { checks: [{ ok: true }, { ok: false }] }, { checks: [{ ok: true, cmd: "github-ci:unit", skipped: true }, { ok: true, cmd: "bun run lint" }] },
  { checks: [{ ok: true }, { ok: true }, { ok: true, cmd: "scheduled-review:abc1234d" }] }, { checks: [{ ok: true }, { ok: true, cmd: "scheduled-review:abc1234d" }] },
  { checks: [{ ok: true }, { ok: true }, { ok: false, cmd: "scheduled-review:abc1234d" }] }, { checks: [{ ok: true }, { ok: true }, { ok: true, cmd: "scheduled-review:fff1234d" }] },
  { deliveryBranch: null }, { deliveryBranch: "" }, { deliveryCommit: null }, { deliveryCommit: "" }, { deliveryCommit: "ABC1234DEF5678" },
  { humanAsk: "ok?" }, { humanAsk: "Guarda il testo della pagina: va bene?" }, { humanAsk: "x", humanAskClass: "money" }, { humanAsk: "x", humanAskClass: "technical" }, { humanAsk: " ", humanAskClass: "visual" }, { humanAsk: null, humanAskClass: null },
  { description: "a plan" }, { description: null }, { dispatchError: "quota" }, { dispatchError: "  " }, { dispatchError: null },
  { reviewAt: "2026-11-09T10:00:00.000Z" }, { reviewAt: null }, { reviewAt: "" }, { subtaskCount: 2, subtaskDoneCount: 1 }, { subtaskCount: 2, subtaskDoneCount: 2 }, { subtaskCount: 1 },
];
const BOARDS: AutoLandBoard[] = [
  { autoMerge: true, declaredChecks: 2 }, { autoMerge: false, declaredChecks: 2 }, { autoMerge: true, declaredChecks: 0 },
  { autoMerge: true, declaredChecks: 1, requireVerdict: true }, { autoMerge: true, declaredChecks: 2, scheduledReview: true }, { autoMerge: false, declaredChecks: 1, scheduledReview: false },
];
const said = (author: string | null, content: string, more: Partial<AutoLandComment> = {}): AutoLandComment => ({ author, content, kind: "comment", createdAt: "2026-11-09T10:05:00.000Z", ...more });
const QUESTION = "Which of the two?\n\n```question\nWhich of the two?\n- the first\n- the second\n```";
const THREADS: AutoLandComment[][] = [
  [], [said("user", "no")], [said("user", "no", { createdAt: "2026-11-09T09:00:00.000Z" })], [said("user", "no", { createdAt: "2026-11-09T10:00:00.000Z" })], [said("user", "no", { createdAt: null })],
  [said("user", "note", { quiet: true })], [said("user", "moved", { kind: "status" })], [said("user", "x", { kind: null })], [said("user", "ok"), said("claude", "done")], [said("claude", "done"), said("user", "wait"), said("system", "queued")],
  [said("guest:abc", "hm")], [said("agent:abc", "done")], [said(null, "?")], [said("dispatcher", "x"), said("verifier", "y")], [said("claude", QUESTION)], [said("claude", QUESTION), said("system", "z")], [said("claude", QUESTION), said("user", "A")],
  [{ content: "bare" }], [{ author: "user", content: "bare" }],
];

describe("the verdict of the land that needs no person", () => {
  test("every pair of changes to a card that would land, on every board", () => {
    const cards = CARD_CHANGES.flatMap((a, i) => CARD_CHANGES.slice(i).map((b) => ({ ...CARD, ...a, ...b })));
    agree(pairs(cards, BOARDS), ([card, board]) => shim.autoLandVerdict(card, board, []));
    agree(pairs(CARD_CHANGES.map((c) => ({ ...CARD, ...c })), BOARDS), ([card, board]) => shim.autoLandVerdict(card, board, [], true));
  }, FILE_LIMIT);

  test("every thread", () => {
    const at = [null, "", "2026-11-09T10:00:00.000Z"];
    agree(pairs(at, THREADS), ([reviewAt, thread]) => shim.personSpokeSinceReview(reviewAt, thread));
    agree(pairs(at, pairs(THREADS, BOARDS)), ([reviewAt, [thread, board]]) => shim.autoLandVerdict({ ...CARD, reviewAt }, board, thread));
  }, FILE_LIMIT);
});

/** The same work on both engines, one after the other. */
async function sameOutcome(work: () => Promise<unknown>): Promise<void> {
  shim.useEngine("bun");
  const bun = await work();
  shim.useEngine(OTHER);
  expect(await work()).toEqual(bun);
}

describe("the merge itself, on inputs no existing test has", () => {
  const target: TaskMergeTarget = { repoPath: "/repo", branch: "topics/x", defaultBranch: "main" };

  test("the message of the merge: one line, 200 UTF-16 units", async () => {
    const titles = [
      "plain", "", "  a \t b\r\n\nc  ", "a\u00a0b\u2003c\ufeffd\u2028e", "a\u0085b\u200bc\u180ed", "x".repeat(300), "è".repeat(300), "x ".repeat(150),
      ...[177, 178, 179, 180, 181].map((n) => `${"x".repeat(n)}😀 tail`), "e\u0301".repeat(120), "a\u0000b", "`$(x)` \"q\" 'q' \\",
    ];
    await sameOutcome(async () => {
      const messages: unknown[] = [];
      for (const title of titles) {
        const merge = shim.createTaskAutoMerge({
          resolveTaskMerge: () => target,
          runGit: async (_cwd, args): Promise<GitRunResult> => {
            if (args[0] === "merge" && args[1] === "--no-ff") messages.push(args.map((a) => a.toWellFormed()));
            const answers: Record<string, string> = { "symbolic-ref": "main\n", "rev-list": "2\n" };
            return { code: args.includes("--quiet") && args.includes("diff") ? 1 : 0, stdout: answers[args[0]!] ?? "", stderr: "" };
          },
          landViaPullRequest: async () => ({ status: "no-pr" }),
          mergedPullRequestsFor: async () => ({ ok: true, value: [] }),
          cardPullRequest: async () => ({ ok: true, value: null }),
        });
        messages.push(await merge.tryMerge("task-id", title));
      }
      expect(messages.length).toBe(2 * titles.length);
      return messages;
    });
  });

  test("two builds of one checkout never overlap", async () => {
    await sameOutcome(async () => {
      const events: string[] = [];
      const started = Promise.withResolvers<void>();
      const merge = shim.createTaskAutoMerge({
        resolveTaskMerge: () => null, verifyBundle: () => null,
        runBuild: async (cwd) => {
          events.push(`start ${cwd}`);
          started.resolve();
          await Bun.sleep(20);
          events.push(`end ${cwd}`);
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      const first = merge.buildClient("/repo");
      await started.promise;
      await Promise.all([first, merge.buildClient("/repo")]);
      return events;
    });
  });

  test("the checkout of a card, without git", async () => {
    const declared: Array<DeclaredDelivery | null> = [null, { repoPath: "/d", branch: null }, { repoPath: " /d ", branch: "topics/d" }, { repoPath: "  ", branch: "topics/d" }, { repoPath: null, branch: "topics/d" }];
    agree(pairs([null, target], declared), ([live, own]) => {
      const merge = shim.createTaskAutoMerge({ resolveTaskMerge: () => live, declaredDelivery: () => own });
      return [merge.resolveRepoPath("t"), merge.landRepoPath("t")];
    });
  });
});

/** What Rust runs when nothing is injected, against the same defaults of Bun, on real programs. */
describe.skipIf(OTHER === "bun")("the defaults: git and the scripts of a repository", () => {
  const rust = (op: string, ...args: unknown[]) => callAsync(undefined, 0, `project.${op}`, args, TOOLS);

  function project(name: string, scripts: Record<string, string>): string {
    const dir = join(scratch, name);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, scripts }));
    writeFileSync(join(dir, "bun.lock"), JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name } }, packages: {} }));
    return dir;
  }

  test("the build, the generated files and any script", async () => {
    const dir = project("scripts", { "build:client": "echo built; echo why >&2; exit 3", args: "echo" });
    mkdirSync(join(dir, "scripts"));
    for (const file of [...Object.values(GENERATED_BASELINES), "scripts/gen-migrations-manifest.ts"]) {
      writeFileSync(join(dir, file), `console.log(${JSON.stringify(file)}, ...process.argv.slice(2));`);
    }
    expect(await rust("build_client", dir)).toEqual(await runRepoScript(dir, ["build:client"]));
    expect(await rust("run_script", dir, ["args", "a b", ","])).toEqual(await runRepoScript(dir, ["args", "a b", ","]));
    expect(await rust("run_script", dir, ["missing"])).toEqual(await runRepoScript(dir, ["missing"]));
    expect(await rust("regenerate_manifest", dir)).toEqual(await runRepoScript(dir, ["scripts/gen-migrations-manifest.ts"]));
    for (const [file, script] of Object.entries(GENERATED_BASELINES)) {
      expect(await rust("regenerate_baseline", dir, file)).toEqual(await runRepoScript(dir, [script, "--update-baseline"]));
    }
    expect(await rust("regenerate_baseline", dir, "x.json")).toEqual({ code: 1, stdout: "", stderr: "x.json: not a generated baseline" });
    expect(await rust("verify_bundle", dir)).toEqual(bundleBreakageReason(dir));
  }, FILE_LIMIT);

  test("the static gates", async () => {
    const all = { "lint:design-system": "echo lint", "check:deadcode-prod": "echo dead", "gates:fast": "echo fast" };
    const cases: Array<Record<string, string>> = [{}, all, { ...all, "gates:fast": "echo red; exit 1" }, { "gates:fast": "echo Unknown Command; exit 2" }, { "gates:fast": "exit 124" }, { "lint:design-system": "echo" }];
    for (const [i, scripts] of cases.entries()) {
      const dir = project(`gates-${i}`, scripts);
      expect(await rust("static_gates", dir)).toEqual(await runStaticGates(dir, runRepoScript));
    }
    expect(await rust("static_gates", join(scratch, "nowhere"))).toBeNull();
  }, FILE_LIMIT);

  test("git, with an identity to commit and a list on its stdin", async () => {
    const make = async (engine: "bun" | "rust") => {
      const dir = join(scratch, `git-${engine}`);
      mkdirSync(dir);
      const git = async (args: string[], extra?: { env?: Record<string, string>; stdin?: string }) =>
        (engine === "bun" ? defaultRunGit(dir, args, extra) : rust("git", dir, args, extra)) as Promise<GitRunResult>;
      const dates = { env: { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } };
      const out = [await git(["init", "-q", "-b", "main"])];
      out.push(await git(["commit", "-q", "--allow-empty", "-m", "one"], dates), await git(["branch", "other"]));
      out.push(await git(["commit", "-q", "--allow-empty", "-m", "two è"], dates), await git(["log", "--format=%an %ae %cn %s"]));
      out.push(await git(["rev-list", "main", "--stdin"], { stdin: "^refs/heads/other\n" }), await git(["rev-parse", "nope"]), await git(["not-a-command"]));
      return out;
    };
    expect(await make("rust")).toEqual(await make("bun"));
    const nowhere = join(scratch, "nowhere");
    expect(await rust("git", nowhere, ["status"], null)).toEqual(await defaultRunGit(nowhere, ["status"]));
  }, FILE_LIMIT);
});

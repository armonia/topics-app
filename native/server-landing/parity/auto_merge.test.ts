/**
 * The automatic merge in Rust against what Bun did (`auto_merge.cases.json`):
 *
 *  - calls taped while the tests Bun had for `task-automerge.ts` and
 *    `auto-land.ts` ran with Rust in place, after both engines had passed them and
 *    given equal results, logs and git commands. One conversation of each kind
 *    (operation, ports asked, outcome) is kept: what Rust asks of its ports must
 *    be the same, in the same order, and so must its answer;
 *  - the pure functions on thousands of inputs, as digests of a hundred answers;
 *  - the merge itself and the defaults (git and the scripts of a repository).
 *
 *   cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_auto_merge
 *   bun test ./native/server-landing/parity/auto_merge.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AutoLandBoard, AutoLandCard, AutoLandComment } from "../../../shared/land-stops";
import type { PersonPath } from "../../../shared/workflow";
import { recordedCases } from "../../recorded";
import { callAsync, callSync, DRIVER, instances, stopDriver, type Callback, type Ports } from "./auto_merge-driver";
import { digest } from "./digest";
import { isCiEvidenceCheck, isPersonSpeech, isThreadSpeech } from "../../../shared/board";
import { commentAuthorLabel } from "../../../shared/comment-author";
import { whoCloses } from "../../../shared/task-labels";
import { agentAskInThread, askNeedsPerson } from "../../../shared/workflow";

type Json = any;
const ROOT = join(import.meta.dir, "../../..");
const FILE_LIMIT = 15 * 60_000;

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "auto-merge-parity-")));
const cases = recordedCases(import.meta.path, { scratch, repo: ROOT, bun: process.execPath });
// Who commits, on any machine: the driver is handed this environment when it starts.
Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" });

beforeAll(() => {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_auto_merge (or set TOPICS_AUTO_MERGE_DRIVER)`);
});
afterAll(() => {
  stopDriver();
  rmSync(scratch, { recursive: true, force: true });
});

/** What Bun's small functions answered to each question a port was asked: one table for the whole file. */
const answers: Record<string, unknown> = cases.take("port answers");
const keyOf = (name: string, args: unknown[]) => `${name} ${JSON.stringify(args).replaceAll(scratch, "<scratch>")}`;
/** A port answered by the table. */
const known = (name: string) => (args: unknown[]): Json => {
  const key = keyOf(name, args);
  if (!(key in answers)) throw new Error(`no recorded answer for ${key}`);
  return answers[key];
};

let instance = 0;
const rule = (op: string, args: unknown[], ports: Ports = {}): Json => callSync(0, op, args, ports);

interface Ask { port: string; args: unknown; value?: unknown; threw?: string; callbacks: Array<{ name: string; args: unknown[]; value?: unknown; threw?: string }> }
interface Taped { dirs?: string[]; files?: Record<string, string>; from: string; op: string; args: unknown[]; asks: number[]; made?: unknown[]; result?: unknown; threw?: string }
/** The calls that are synchronous in Bun: they answer over the named pipes. */
const SYNCHRONOUS = new Set([
  "land_fallout", "choose_merge_target", "declared_delivery_for", "normalize_patch", "same_commit", "touches_server", "scheduled_review_cmd", "auto_land_verdict",
  "person_spoke_since_review", "person_place", "may_land_alone_by_place", "classify_delivery", "merge.resolve_repo_path", "merge.land_repo_path",
  "lander.forget_except", "lander.forget", "lander.stale_base_round", "lander.is_waiting",
]);
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

/** The third argument of these ports is the driver's own: its clock, or the number it gave a closure. */
const steady = (port: string, args: unknown[]) => (port === "stall.round" || port === "deps.land" ? [args[0], args[1], 0] : args);

describe("the calls of Bun's own tests", () => {
  const taped: { asks: Ask[]; calls: Taped[] } = { asks: cases.take("asks"), calls: cases.take("calls") };
  for (const [from, calls] of Map.groupBy(taped.calls, (c) => c.from)) {
    test(from, async () => {
      for (const [i, call] of calls.entries()) {
        const expected = call.asks.map((at) => taped.asks[at]!);
        const got: Array<{ port: string; args: unknown }> = [];
        let next = 0;
        // The ports answer as they did then; what Rust asked is compared afterwards.
        const ports = new Proxy({} as Ports, {
          get: (_, port: string) => (args: unknown[], callback: Callback) => {
            // Not on the tape, as in Bun: its verdict reads it off the card, and these cards name no owner.
            if (port === "rules.waits_on_owner") return false;
            got.push({ port, args: json(steady(port, args)) });
            const ask = expected[next++];
            const reply = () => { if (ask?.threw !== undefined) throw new Error(ask.threw); return ask?.value; };
            if (!ask?.callbacks.length) return reply();
            return (async () => {
              for (const back of ask.callbacks) {
                const value = await callback(back.name, ...back.args).then(json, (e: Error) => ({ threw: e.message }));
                expect(value).toEqual(back.threw === undefined ? back.value ?? null : { threw: back.threw });
              }
              return reply();
            })();
          },
        });
        // Rust looks at these itself: the folders its ports name, and the specs it renumbers.
        rmSync(join(scratch, "tt"), { recursive: true, force: true });
        for (const dir of call.dirs ?? []) mkdirSync(dir, { recursive: true });
        for (const [file, text] of Object.entries(call.files ?? {})) {
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, text);
        }
        const number = ++instance;
        if (call.op.startsWith("merge.")) callSync(number, "merge.new", []);
        if (call.op.startsWith("lander.")) {
          instances.set(number, ports);
          callSync(number, "lander.new", call.made!);
        }
        const where = `${from} #${i} ${call.op}`;
        let outcome: { result: unknown } | { threw: string };
        try {
          const answer = SYNCHRONOUS.has(call.op) ? callSync(number, call.op, call.args, ports) : await callAsync(number, call.op, call.args, ports);
          outcome = { result: json(answer) };
        } catch (e) { outcome = { threw: (e as Error).message }; }
        // A lander goes on by itself after its answer: what it asks then is not part of the call.
        expect({ where, asked: got.slice(0, expected.length) }).toEqual({ where, asked: expected.map(({ port, args }) => ({ port, args: steady(port, args as unknown[]) })) });
        expect({ where, ...outcome }).toEqual({ where, ...(call.threw === undefined ? { result: call.result } : { threw: call.threw }) });
        instances.delete(number);
      }
    }, FILE_LIMIT);
  }
});

const attempt = <T>(work: () => T): unknown => {
  try { return work() ?? null; } catch (e) { return { threw: e instanceof Error ? e.message : String(e) }; }
};
const hundreds = (all: unknown[]): string[] => Array.from({ length: Math.ceil(all.length / 100) }, (_, i) => digest(all.slice(i * 100, i * 100 + 100)));

const branchNames = (): Ports => ({
  "commits.is_plain_branch": known("is_plain_branch"),
  "commits.carried_branch": known("carried_branch"),
});
const RULES: Ports = {
  "rules.ask_needs_person": ([text, askClass]) => askNeedsPerson(text as string, askClass as string | null),
  "rules.agent_asks": ([thread]) => Boolean(agentAskInThread(thread as AutoLandComment[])),
  "rules.held_by_bounce_cap": known("held_by_bounce_cap"),
  "rules.waits_on_owner": () => false,
  "rules.closes_alone": ([labels, checksState]) => whoCloses(labels as string[], checksState as never) === "conductor",
  "rules.is_ci_evidence": ([cmd]) => isCiEvidenceCheck({ cmd: cmd as string }),
  "rules.is_thread_speech": ([comment]) => isThreadSpeech(comment as never),
  "rules.is_person_speech": ([comment]) => isPersonSpeech(comment as never),
  "rules.author_kind": ([author]) => commentAuthorLabel(author as string | null).kind,
};

/** The pure functions of the crate, under the names Bun gives them. */
const RUST = {
  landFallout: (code: string | undefined, context: object = {}) => rule("land_fallout", [code, context]),
  chooseMergeTarget: (live: unknown, declared: unknown, defaultBranch: string | ((repo: string) => string) = "main") =>
    rule("choose_merge_target", [live, declared, typeof defaultBranch === "string" ? defaultBranch : null], {
      "card.default_branch_of": ([repo]) => (typeof defaultBranch === "string" ? defaultBranch : defaultBranch(repo as string)),
    }),
  declaredDeliveryFor: (deps: { getTask: (id: string) => Json; resolveRepoPath: (project: string) => string | null }) => (taskId: string) => {
    const task = deps.getTask(taskId);
    if (!task) return null;
    let repo: string | null = null;
    try { repo = deps.resolveRepoPath(task.projectId); } catch { /* said in the log by Bun; the card declares no checkout */ }
    const read = { projectId: task.projectId, deliveryBranch: task.deliveryBranch, priorBranch: task.priorBranch, pastDeliveryBranches: task.pastDeliveryBranches ?? [] };
    return rule("declared_delivery_for", [read, repo], branchNames());
  },
  normalizePatch: (diff: string) => rule("normalize_patch", [diff]),
  sameCommit: (a?: string | null, b?: string | null) => rule("same_commit", [a, b]),
  touchesServer: (files: string[] | null) => rule("touches_server", [files]),
  scheduledReviewCmd: (commit: string) => rule("scheduled_review_cmd", [commit]),
  autoLandVerdict: (card: AutoLandCard, board: AutoLandBoard, thread: AutoLandComment[], delegated = false) => rule("auto_land_verdict", [card, board, thread, delegated], RULES),
  personSpokeSinceReview: (reviewAt: string | null, thread: AutoLandComment[]) => rule("person_spoke_since_review", [reviewAt, thread], RULES),
  personPlace: (path: string, extra: readonly PersonPath[] = []) => rule("person_place", [path, extra]),
  mayLandAloneByPlace: (path: string, extra: readonly PersonPath[] = []) => rule("may_land_alone_by_place", [path, extra]),
  classifyDelivery: (files: string[], judged: ReadonlySet<string> = new Set(), extra: readonly PersonPath[] = []) => rule("classify_delivery", [files, [...judged], extra]),
};

/** Rust's answers to these inputs against the digests of Bun's, a hundred at a time. */
function agree<I>(inputs: readonly I[], answer: (input: I, on: typeof RUST) => unknown): void {
  const rust = inputs.map((input) => attempt(() => answer(input, RUST)));
  const want = cases.take<string[]>(`agree on ${inputs.length}`);
  const got = hundreds(rust);
  const at = got.findIndex((hash, i) => hash !== want[i]);
  expect({ answers: got.length, from: at < 0 ? null : inputs.slice(at * 100, at * 100 + 3) }).toEqual({ answers: want.length, from: null });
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
    // The land skip codes of Bun, as its source declared them.
    const codes = cases.take<string[]>("land skip codes");
    expect(codes.length).toBeGreaterThan(25);
    const some = (values: Array<string | null | undefined>, key: string) => values.map((v) => (v === undefined ? {} : { [key]: v }));
    const contexts = pairs(some([undefined, null, "", "abc1234"], "deliveryCommit"), pairs(some([undefined, null, "", "  ", " topics/x \n"], "priorBranch"), some([undefined, "", " job rosso\nlog  ", "\ufeffx\u00a0"], "reason")))
      .map(([a, [b, c]]) => ({ ...a, ...b, ...c }));
    agree(pairs([...codes, "something-new", undefined], contexts), ([code, context], on) => on.landFallout(code as LandSkipCode, context));
    agree(codes, (code, on) => on.landFallout(code as LandSkipCode));
  });

  test("a person's place: the paths of this repository and the tricky ones", () => {
    // The paths the repository tracked when the cases were recorded.
    const listed = cases.take<string[]>("tracked paths");
    expect(listed.length).toBeGreaterThan(1000);
    agree([...TRICKY_PATHS, ...listed], (path, on) => on.personPlace(path));
    agree(TRICKY_PATHS, (path, on) => on.mayLandAloneByPlace(path));
  }, FILE_LIMIT);

  test("a board's own paths: the syntax of Bun.Glob, one pattern at a time", () => {
    agree(pairs(GLOBS, TRICKY_PATHS), ([pattern, path], on) => on.personPlace(path, [{ pattern, why: "this board" }]));
  }, FILE_LIMIT);

  test("the first rule of a board that matches is the one named", () => {
    agree(TRICKY_PATHS, (path, on) => on.personPlace(path, BOARD_PATHS.toReversed()));
  });

  test("a whole delivery: which files make it a person's", () => {
    const windows = TRICKY_PATHS.map((_, i) => TRICKY_PATHS.slice(i, i + 4));
    agree(pairs([[], ...windows], [[], ["docs/a.md", "a"], ["x.test.ts"]]), ([files, judged], on) => on.classifyDelivery(files, new Set(judged), BOARD_PATHS.slice(27, 30)));
    agree([null, [], ...windows], (files, on) => on.touchesServer(files));
  });

  test("the diff of a commit without what a replay changes", () => {
    const baseline = "scripts/bloat-baseline.json";
    const heads = ["diff --git a/x b/x", `diff --git a/${baseline} b/${baseline}`, "diff --git a/a b/c b/a b/c", "diff --git x y", "diff --git a/x b/x\r", "diff --git a/è b/è", `diff --git a/${baseline} b/other`, `diff --cc ${baseline}`];
    const bodies = ["", "index 1..2 100644", "index", " index 1..2", "@@ -1,2 +1,3 @@ fn x()", "@@", " @@ -1 +1 @@", "+a\n-b\n c", "+a\r\n-b\r", "+@@ -1 +1 @@", "\\ No newline at end of file", "+\ufeff", "\u00a0", "\ufeff", "+a\u2028b"];
    const one = pairs(heads, bodies).map(([head, body]) => `${head}\n${body}\n`);
    agree(["", "\n", " \n\t", ...bodies, ...one, ...pairs(one, one.slice(0, 40)).map(([a, b]) => a + b)], (diff, on) => on.normalizePatch(diff));
  });

  test("two shas of one commit, and the row of the scheduled review", () => {
    const shas = [null, undefined, "", " ", "abc12", "abc123", "abc1234", "ABC1234", " abc1234\n", "abc1234def5678", "ABC1234DEF5678", "abc1235", "\u00a0abc1234", "a".repeat(40), "a".repeat(7), "a".repeat(41)];
    agree(pairs(shas, shas), ([a, b], on) => on.sameCommit(a, b));
    agree(shas.filter((s) => typeof s === "string"), (sha, on) => on.scheduledReviewCmd(sha));
  });

  test("where a card's work lands", () => {
    const live: Array<TaskMergeTarget | null> = [null, { repoPath: "/repo", branch: "topics/a", defaultBranch: "main" }];
    const texts = [null, "", "  ", "topics/x", " topics/y \n", "\u00a0"];
    const declared: Array<DeclaredDelivery | null | undefined> = [null, undefined, ...pairs(texts, texts).map(([repoPath, branch]) => ({ repoPath, branch, ownRefs: ["topics/z"] }))];
    const defaults = ["main", "trunk", (repo: string) => `of ${repo}`, () => { throw new Error("no default branch"); }];
    agree(pairs(live, pairs(declared, defaults)), ([l, [d, by]], on) => on.chooseMergeTarget(l, d, by));
  });

  test("what a card declares of its own delivery", () => {
    const names = [null, "topics/a", " topics/b ", "", "-x", "a..b", "a.lock"];
    const tasks = pairs(names, pairs(names, [null, [], ["topics/a", " topics/c", "-bad", "", "topics/c"]]));
    agree(tasks, ([deliveryBranch, [priorBranch, pastDeliveryBranches]], on) => on.declaredDeliveryFor({
      getTask: () => ({ projectId: "p", deliveryBranch, priorBranch, pastDeliveryBranches }), resolveRepoPath: () => "/repo",
    })("t"));
    const throwing = () => { throw new Error("gone"); };
    agree([throwing, () => null], (resolveRepoPath, on) => on.declaredDeliveryFor({ getTask: () => ({ projectId: "p" }), resolveRepoPath })("t"));
    agree([null, undefined], (task, on) => on.declaredDeliveryFor({ getTask: () => task, resolveRepoPath: () => "/repo" })("t"));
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
    agree(pairs(cards, BOARDS), ([card, board], on) => on.autoLandVerdict(card, board, []));
    agree(pairs(CARD_CHANGES.map((c) => ({ ...CARD, ...c })), BOARDS), ([card, board], on) => on.autoLandVerdict(card, board, [], true));
  }, FILE_LIMIT);

  test("every thread", () => {
    const at = [null, "", "2026-11-09T10:00:00.000Z"];
    agree(pairs(at, THREADS), ([reviewAt, thread], on) => on.personSpokeSinceReview(reviewAt, thread));
    agree(pairs(at, pairs(THREADS, BOARDS)), ([reviewAt, [thread, board]], on) => on.autoLandVerdict({ ...CARD, reviewAt }, board, thread));
  }, FILE_LIMIT);
});

describe("the merge itself, on inputs no existing test has", () => {
  test("the message of the merge: one line, 200 UTF-16 units", async () => {
    const titles = [
      "plain", "", "  a \t b\r\n\nc  ", "a\u00a0b\u2003c\ufeffd\u2028e", "a\u0085b\u200bc\u180ed", "x".repeat(300), "è".repeat(300), "x ".repeat(150),
      ...[177, 178, 179, 180, 181].map((n) => `${"x".repeat(n)}😀 tail`), "e\u0301".repeat(120), "a\u0000b", "`$(x)` \"q\" 'q' \\",
    ];
    // What git and the card answered Bun on this road, the same for every title.
    const answered = cases.take<Array<[string, Json]>>("merge message ports");
    const messages: Json[] = [];
    for (const title of titles) {
      const left = [...answered];
      const ports: Ports = Object.fromEntries(["log", ...answered.map(([name]) => name)].map((name) => [name, (given: unknown[]) => {
        const args = given[1];
        if (name === "git.git_with" && Array.isArray(args) && args[1] === "--no-ff") messages.push(args.map((a: string) => a.toWellFormed()));
        if (name === "log") return null;
        return left.splice(left.findIndex(([asked]) => asked === name), 1)[0]![1];
      }]));
      const number = ++instance;
      callSync(number, "merge.new", []);
      messages.push(json(await callAsync(number, "merge.try_merge", ["task-id", title, null], ports)));
    }
    expect(messages).toEqual(cases.take("merge messages"));
  });

  test("two builds of one checkout never overlap", async () => {
    const events: string[] = [];
    const started = Promise.withResolvers<void>();
    const ports: Ports = {
      "scripts.build_client": async ([cwd]) => {
        events.push(`start ${cwd}`);
        started.resolve();
        await Bun.sleep(20);
        events.push(`end ${cwd}`);
        return { code: 0, stdout: "", stderr: "" };
      },
      "scripts.verify_bundle": () => null,
      log: () => null,
    };
    const number = ++instance;
    callSync(number, "merge.new", []);
    const first = callAsync(number, "merge.build_client", ["/repo"], ports);
    await started.promise;
    await Promise.all([first, callAsync(number, "merge.build_client", ["/repo"], ports)]);
    expect(events).toEqual(["start /repo", "end /repo", "start /repo", "end /repo"]);
  });

  test("the checkout of a card, without git", () => {
    const live = { repoPath: "/repo", branch: "topics/x", defaultBranch: "main" };
    const declared = [null, { repoPath: "/d", branch: null }, { repoPath: " /d ", branch: "topics/d" }, { repoPath: "  ", branch: "topics/d" }, { repoPath: null, branch: "topics/d" }];
    for (const [own, target] of declared.flatMap((d) => [null, live].map((l) => [d, l] as const))) {
      const number = ++instance;
      callSync(number, "merge.new", []);
      const ports: Ports = { "card.resolve_task_merge": () => target, "card.declared_delivery": () => own, "card.default_branch_of": () => "main", log: () => null };
      const got = [callSync(number, "merge.resolve_repo_path", ["t"], ports), callSync(number, "merge.land_repo_path", ["t"], ports)];
      expect({ own, target, got }).toEqual({ own, target, got: cases.take("checkout of a card") });
    }
  });
});

/** What Rust runs when nothing is injected, against what the same defaults of Bun did with real programs. */
describe("the defaults: git and the scripts of a repository", () => {
  const TOOLS: Ports = {
    "tools.missing_package_manager": known("missing_package_manager"),
    "tools.run_script_argv": (args) => (known("run_script_argv")(args) as string[]).map((a) => a.replaceAll("{{bun}}", process.execPath)),
    "tools.install_dependencies": known("install"),
    "tools.bundle_breakage": known("bundle_breakage"),
    // Nothing this environment lacks: the identity of the commits is set above.
    "identity.env_for": () => [],
  };
  const rust = (op: string, ...args: unknown[]) => callAsync(0, `project.${op}`, args, TOOLS);
  /** What the same default of Bun answered. */
  const bun = <T = Json>(key: string): T => cases.take<T>(key);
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
    const baselines = cases.take<Record<string, string>>("generated baselines");
    for (const file of [...Object.values(baselines), "scripts/gen-migrations-manifest.ts"]) {
      writeFileSync(join(dir, file), `console.log(${JSON.stringify(file)}, ...process.argv.slice(2));`);
    }
    expect(await rust("build_client", dir)).toEqual(bun("build"));
    expect(await rust("run_script", dir, ["args", "a b", ","])).toEqual(bun("args"));
    expect(await rust("run_script", dir, ["missing"])).toEqual(bun("missing"));
    expect(await rust("regenerate_manifest", dir)).toEqual(bun("manifest"));
    for (const [file, script] of Object.entries(baselines)) {
      expect(await rust("regenerate_baseline", dir, file)).toEqual(bun("baseline"));
    }
    expect(await rust("regenerate_baseline", dir, "x.json")).toEqual({ code: 1, stdout: "", stderr: "x.json: not a generated baseline" });
    expect(await rust("verify_bundle", dir)).toEqual(bun("bundle"));
  }, FILE_LIMIT);

  test("the static gates", async () => {
    const all = { "lint:design-system": "echo lint", "check:deadcode-prod": "echo dead", "gates:fast": "echo fast" };
    const cases: Array<Record<string, string>> = [{}, all, { ...all, "gates:fast": "echo red; exit 1" }, { "gates:fast": "echo Unknown Command; exit 2" }, { "gates:fast": "exit 124" }, { "lint:design-system": "echo" }];
    for (const [i, scripts] of cases.entries()) {
      const dir = project(`gates-${i}`, scripts);
      expect(await rust("static_gates", dir)).toEqual(bun("gates"));
    }
    expect(await rust("static_gates", join(scratch, "nowhere"))).toBeNull();
  }, FILE_LIMIT);

  test("git, with an identity to commit and a list on its stdin", async () => {
    const made = async () => {
      const dir = join(scratch, "git-rust");
      mkdirSync(dir);
      const git = async (args: string[], extra?: { env?: Record<string, string>; stdin?: string }) =>
        rust("git", dir, args, extra) as Promise<Json>;
      const dates = { env: { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } };
      const out = [await git(["init", "-q", "-b", "main"])];
      out.push(await git(["commit", "-q", "--allow-empty", "-m", "one"], dates), await git(["branch", "other"]));
      out.push(await git(["commit", "-q", "--allow-empty", "-m", "two è"], dates), await git(["log", "--format=%an %ae %cn %s"]));
      out.push(await git(["rev-list", "main", "--stdin"], { stdin: "^refs/heads/other\n" }), await git(["rev-parse", "nope"]), await git(["not-a-command"]));
      return out;
    };
    expect(await made()).toEqual(bun("git"));
    const nowhere = join(scratch, "nowhere");
    expect(await rust("git", nowhere, ["status"], null)).toEqual(bun("git nowhere"));
  }, FILE_LIMIT);
});

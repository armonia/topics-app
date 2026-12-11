/**
 * The overlap guard between open PRs and the requirement-id collision check.
 *
 * @covers QG-PR-OVERLAP-01
 * @covers QG-REQ-IDS-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addedReqIds, findAllOverlaps, parseConfig, plan, prFiles, registryEdit, registryOf, registryTouch, renderComment, reqIdCollisions, type PrInfo, type PrState } from "./pr-overlap-lib";
import { run } from "./pr-overlap";

const cfg = parseConfig(readFileSync(join(import.meta.dir, "../.github/pr-overlap.json"), "utf8"));
const spec = (cap: string) => `openspec/specs/${cap}/spec.md`;
const req = (id: string) => `### Requirement: ${id} - titolo\n`;
const pr = (number: number, paths: string[], extra: Partial<PrInfo> = {}): PrInfo => ({
  number, title: `t${number}`, isDraft: false, reqIds: [], files: prFiles(paths.map((path) => ({ path })), cfg), ...extra,
});
const ov = (...prs: PrInfo[]) => findAllOverlaps(prs);

describe("areas", () => {
  test("different files of the same component folder: WEAK overlap, weak label and text, no strong label", () => {
    const o = ov(pr(2872, ["client/src/components/Mobile/TopicTree.tsx"]), pr(2948, ["client/src/components/Mobile/InboxPanel.tsx"]));
    expect(o.get(2872)![0]).toMatchObject({ areas: [], weakAreas: ["client/src/components/Mobile"] });
    const acts = plan([st(2872)], o, 2872, cfg);
    expect(acts.filter((a) => a.kind === "addLabel").map((a) => a.kind === "addLabel" && a.label)).toEqual([cfg.weakLabel]);
    const body = renderComment(o.get(2872)!, cfg);
    expect(body).toContain("stessa area, file diversi: guarda se vi pestate i piedi");
    expect(body).not.toContain(cfg.texts.header.slice(0, 20));
  });
  test("same file in the same folder: STRONG, strong label and text only", () => {
    const f = "client/src/components/Mobile/Inbox.tsx";
    const o = ov(pr(1, [f, "client/src/components/Mobile/A.tsx"]), pr(2, [f]));
    expect(o.get(1)![0]).toMatchObject({ areas: ["client/src/components/Mobile"], weakAreas: [] });
    const labels = plan([st(1, { labels: [cfg.weakLabel] })], o, 1, cfg).filter((a) => a.kind === "addLabel" || a.kind === "removeLabel");
    expect(labels).toEqual([{ kind: "addLabel", pr: 1, label: cfg.label }, { kind: "removeLabel", pr: 1, label: cfg.weakLabel }]);
    expect(renderComment(o.get(1)!, cfg)).not.toContain("file diversi");
  });
  test("same capability through a change delta and the main spec", () => {
    const o = ov(pr(1, ["openspec/changes/x/specs/mobile-chrome/spec.md"]), pr(2, [spec("mobile-chrome")]));
    expect(o.get(1)![0].weakAreas).toEqual(["capability mobile-chrome"]);
  });
  test("a rename counts on its old path too", () => {
    const a = { ...pr(1, []), files: prFiles([{ path: "client/src/lib/new.ts", previousPath: "client/src/lib/old.ts" }], cfg) };
    expect(ov(a, pr(2, ["client/src/lib/old.ts"])).get(2)).toHaveLength(1);
  });
  test("package.json, lockfiles, changelog and shared test helpers are noise", () => {
    const noise = ["package.json", "client/package.json", "bun.lock", "CHANGELOG.md", "tests/e2e/helpers/app.ts", "tests/helpers/db.ts"];
    expect(ov(pr(1, noise), pr(2, noise)).get(1)).toEqual([]);
  });
  test("disjoint PRs are silent, drafts take no part", () => {
    expect(ov(pr(1, ["a.ts"]), pr(2, ["b.ts"])).get(1)).toEqual([]);
    const o = ov(pr(1, ["a.ts"]), pr(2, ["a.ts"], { isDraft: true }));
    expect(o.get(1)).toEqual([]);
    expect(o.get(2)).toEqual([]);
  });
});

describe("addedReqIds", () => {
  test("read from whole texts, so a large diff without patch still yields the id", () => {
    expect(addedReqIds([{ path: spec("m"), head: req("M-1") + req("M-14"), base: req("M-1") }])).toEqual(["M-14"]);
  });
  test("change deltas count only ADDED, not MODIFIED", () => {
    const text = `## ADDED Requirements\n${req("M-15")}## MODIFIED Requirements\n${req("M-1")}`;
    expect(addedReqIds([{ path: "openspec/changes/x/specs/m/spec.md", head: text, base: null }])).toEqual(["M-15"]);
  });
  test("same added id on two PRs is blocking on both sides", () => {
    const o = ov(pr(1, [spec("m")], { reqIds: ["M-14"] }), pr(2, ["openspec/changes/y/specs/m/spec.md"], { reqIds: ["M-14"] }));
    expect(o.get(1)![0].reqIds).toEqual(["M-14"]);
    expect(o.get(2)![0].reqIds).toEqual(["M-14"]);
    expect(renderComment(o.get(1)!, cfg)).toContain("bloccante");
  });
});

const st = (number: number, s: Partial<PrState> = {}): PrState => ({ number, headOid: `sha${number}`, labels: [], sticky: null, status: null, ...s });

describe("plan", () => {
  test("after A merges, B loses the label and its comment says so", () => {
    const before = ov(pr(1, ["x.ts"]), pr(2, ["x.ts"]));
    const acts1 = plan([st(1), st(2)], before, 1, cfg);
    expect(acts1.filter((a) => a.kind === "addLabel").map((a) => a.pr)).toEqual([1, 2]);
    // A is gone from the open list: B is recomputed alone.
    const after = ov(pr(2, ["x.ts"]));
    const acts2 = plan([st(2, { labels: [cfg.label], sticky: { id: 9, body: renderComment(before.get(2)!, cfg) } })], after, 1, cfg);
    expect(acts2.map((a) => a.kind)).toEqual(["removeLabel", "editComment"]);
  });
  test("an id clash sets a failure status on the other PR too", () => {
    const o = ov(pr(1, ["a"], { reqIds: ["M-14"] }), pr(2, ["b"], { reqIds: ["M-14"] }));
    const s = plan([st(1), st(2)], o, 1, cfg).filter((a) => a.kind === "setStatus");
    expect(s.map((a) => [a.pr, a.kind === "setStatus" && a.state])).toEqual([[1, "failure"], [2, "failure"]]);
  });
  test("nothing changed, nothing written", () => {
    expect(plan([st(1, { status: "SUCCESS" }), st(2)], ov(pr(1, ["a"]), pr(2, ["b"])), 1, cfg)).toEqual([]);
  });
});

describe("registry files", () => {
  const CI = ["jobs:", "  unit:", "    steps:", "      - run: bun test", "  gates:", "    steps:", "      - run: bun run check:a", "      - run: bun run check:b", ""].join("\n");
  const ciEdit = (patch: string) => registryEdit(patch, CI, cfg.registries[0].block);
  const LIST = ["export const KNOWN = [", '  { file: "a.ts", reason: "entry" },', '  { file: "b.ts", reason: "entry" },', "];"].join("\n");
  const append = (row: string) => `@@ -2,3 +2,4 @@ export const KNOWN = [\n   { file: "a.ts", reason: "entry" },\n   { file: "b.ts", reason: "entry" },\n+  ${row}\n ];`;
  const rewriteB = `@@ -2,3 +2,3 @@ export const KNOWN = [\n   { file: "a.ts", reason: "entry" },\n-  { file: "b.ts", reason: "entry" },\n+  { file: "b.ts", reason: "gone" },\n ];`;
  test("two PRs each appending a row to the same list do not overlap", () => {
    expect(registryTouch(registryEdit(append('{ file: "x.ts" },'), LIST, null), registryEdit(append('{ file: "y.ts" },'), LIST, null))).toBe(false);
  });
  test("an append next to a row the other PR rewrites overlaps, and so do two rewrites of one row", () => {
    const re = registryEdit(rewriteB, LIST, null);
    expect(registryTouch(registryEdit(append('{ file: "x.ts" },'), LIST, null), re)).toBe(true);
    expect(registryTouch(re, registryEdit(rewriteB, LIST, null))).toBe(true);
  });
  test("ci.yml: two PRs adding steps to the same job overlap, different jobs do not", () => {
    const gatesA = ciEdit("@@ -7,2 +7,3 @@ jobs:\n       - run: bun run check:a\n+      - run: bun run check:x\n       - run: bun run check:b");
    const gatesB = ciEdit("@@ -8,1 +8,2 @@ jobs:\n       - run: bun run check:b\n+      - run: bun run check:y");
    const unit = ciEdit("@@ -4,1 +4,2 @@ jobs:\n       - run: bun test\n+      - run: bun test --x");
    expect(gatesA.blocks).toEqual(["gates"]);
    expect(registryTouch(gatesA, gatesB)).toBe(true);
    expect(registryTouch(gatesA, unit)).toBe(false);
  });
  test("in findAllOverlaps a registry file overlaps only when the edits touch; a missing patch counts as touching", () => {
    const f = ".github/workflows/ci.yml";
    const e = (n: number, patch: string | null) => pr(n, [f], { edits: { [f]: patch ? ciEdit(patch) : null } });
    const unit = "@@ -4,1 +4,2 @@ jobs:\n       - run: bun test\n+      - run: bun test --x";
    const gates = "@@ -8,1 +8,2 @@ jobs:\n       - run: bun run check:b\n+      - run: bun run check:y";
    expect(ov(e(1, unit), e(2, gates)).get(1)).toEqual([]);
    expect(ov(e(1, gates), e(2, gates)).get(1)![0].areas).toEqual([f]);
    expect(ov(e(1, unit), e(2, null)).get(1)).toHaveLength(1);
  });
});

describe("test files", () => {
  // Real case: 2948 edits around line 50, 2997 around 92 and 178 of the same e2e spec.
  const f = "tests/e2e/mobile-inbox.spec.ts";
  const body = Array.from({ length: 200 }, (_, i) => `  await step${i}(page);`);
  const insertAt = (at: number, row: string) => `@@ -${at},2 +${at},3 @@\n ${body[at - 1]}\n+  ${row}\n ${body[at]}`;
  const rewriteAt = (at: number) => `@@ -${at},1 +${at},1 @@\n-${body[at - 1]}\n+  await changed${at}(page);`;
  const e = (n: number, patch: string) => pr(n, [f], { edits: { [f]: registryEdit(patch, null, null) } });
  test("a test file is a registry, also by suffix", () => {
    expect(registryOf(f, cfg)).not.toBeNull();
    expect(registryOf("client/src/lib/x.test.ts", cfg)).not.toBeNull();
  });
  test("hunks far apart in the same spec do not overlap", () => {
    expect(ov(e(2948, insertAt(50, "await a(page);")), e(2997, `${insertAt(92, "await b(page);")}\n${insertAt(178, "await c(page);")}`)).get(2948)).toEqual([]);
  });
  test("hunks that touch in the same spec are a STRONG overlap", () => {
    expect(ov(e(1, rewriteAt(50)), e(2, insertAt(50, "await x(page);"))).get(1)![0].areas).toEqual([f]);
  });
});

describe("big shared config files are registries", () => {
  // Real cases: playwright.config.ts 2948@227 vs 2997@451/561; i18n 3024@3039 vs 3026@243.
  const body = Array.from({ length: 600 }, (_, i) => `  key${i}: "value ${i}",`);
  const insertAt = (at: number) => `@@ -${at},2 +${at},3 @@\n ${body[at - 1]}\n+  added${at}: "x",\n ${body[at]}`;
  const rewriteAt = (at: number) => `@@ -${at},1 +${at},1 @@\n-${body[at - 1]}\n+  key${at - 1}: "changed",`;
  const e = (n: number, f: string, patch: string) => pr(n, [f], { edits: { [f]: registryEdit(patch, null, null) } });
  for (const f of ["playwright.config.ts", "client/src/lib/i18n-it.ts", "client/src/lib/i18n-en.ts"]) {
    test(`${f}: far hunks are silent, the same rewritten row is STRONG`, () => {
      expect(registryOf(f, cfg)).not.toBeNull();
      expect(ov(e(2948, f, insertAt(227)), e(2997, f, `${insertAt(451)}\n${rewriteAt(561)}`)).get(2948)).toEqual([]);
      expect(ov(e(2997, f, rewriteAt(561)), e(3024, f, rewriteAt(561))).get(2997)![0].areas).toEqual([f]);
    });
  }
  test("the comment tags strong and weak lines, strong first", () => {
    const o = ov(pr(1, ["client/src/components/A/x.tsx", "z.ts"]), pr(2, ["client/src/components/A/y.tsx"]), pr(3, ["z.ts"]));
    const body = renderComment(o.get(1)!, cfg).split("\n").filter((l) => l.startsWith("- "));
    expect(body).toEqual([expect.stringContaining(`**${cfg.texts.strongTag}** #3`), expect.stringContaining(`**${cfg.texts.weakTag}** #2`)]);
  });
});

type Node = { number: number; isDraft?: boolean; files: { path: string; changeType?: string }[]; labels?: string[] };
/**
 * Fake GitHub: GraphQL pages of 25, blob reads from `blobs` (by `oid:path`), REST
 * files from `rest`. Records every call as `METHOD path`.
 */
function fakeGithub(list: Node[], rest: Record<number, unknown[]> = {}, blobs: Record<string, string> = {}) {
  const calls: string[] = [];
  const nodes = list.map((n) => ({
    number: n.number, title: `t${n.number}`, isDraft: n.isDraft ?? false, headRefOid: `h${n.number}`, baseRefOid: "base",
    labels: { nodes: (n.labels ?? []).map((name) => ({ name })) }, comments: { nodes: [] }, commits: { nodes: [] },
    files: { nodes: n.files.map((f) => ({ changeType: "MODIFIED", ...f })), pageInfo: { hasNextPage: false } },
  }));
  const fetch = async (url: string, init?: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (path !== "/graphql") {
      const m = /\/pulls\/(\d+)\/files/.exec(path);
      return m ? new Response(JSON.stringify(rest[Number(m[1])] ?? [])) : new Response(null, { status: 204 });
    }
    const { query, variables } = JSON.parse(String(init!.body));
    let data: unknown;
    if (query.includes("pullRequests")) {
      const start = variables.after ? Number(variables.after) : 0;
      const more = start + 25 < nodes.length;
      data = { repository: { pullRequests: { nodes: nodes.slice(start, start + 25), pageInfo: { hasNextPage: more, endCursor: String(start + 25) } } } };
    } else {
      const repository: Record<string, unknown> = {};
      for (const [, alias, expr] of query.matchAll(/(\w+):object\(expression:("[^"]*")\)/g)) {
        const t = blobs[JSON.parse(expr)];
        repository[alias] = t == null ? null : { text: t };
      }
      data = { repository };
    }
    return new Response(JSON.stringify({ data }));
  };
  const go = (me: number, dry = true) => run({ repo: "o/r", token: "x", me, dry, cfg, fetch: fetch as never, log: () => {} });
  return { calls, go };
}

describe("run", () => {
  test("44 open PRs cost two paginated reads plus one batched spec read", async () => {
    const list = Array.from({ length: 44 }, (_, i) => ({ number: 100 + i, files: [{ path: i < 2 ? spec("m") : `f${i}.ts` }] }));
    const gh = fakeGithub(list, {}, { [`h100:${spec("m")}`]: req("M-14"), [`h101:${spec("m")}`]: req("M-14") });
    const r = await gh.go(100);
    expect(gh.calls).toHaveLength(3);
    expect(r.exitCode).toBe(1);
    expect(r.actions.filter((a) => a.kind === "setStatus").map((a) => a.pr)).toEqual([100, 101]);
  });

  test("call bound: ceil(N/25) pages + 1 batched text read + 1 REST read per non-draft PR with a rename or a registry edit", async () => {
    // 60 PRs, 3 with a rename (one of them a draft, which pays nothing): 3 pages + 1 spec read + 2 REST.
    const list: Node[] = Array.from({ length: 60 }, (_, i) => ({ number: 200 + i, files: [{ path: i === 0 ? spec("m") : `g${i}.ts` }] }));
    for (const i of [5, 6, 7]) list[i].files = [{ path: `moved${i}.ts`, changeType: "RENAMED" }];
    list[7].isDraft = true;
    const gh = fakeGithub(list);
    await gh.go(200);
    expect(gh.calls.filter((c) => c === "POST /graphql")).toHaveLength(3 + 1);
    expect(gh.calls.filter((c) => c.startsWith("GET "))).toEqual(["GET /repos/o/r/pulls/205/files?per_page=100", "GET /repos/o/r/pulls/206/files?per_page=100"]);
    expect(gh.calls).toHaveLength(Math.ceil(60 / 25) + 1 + 2);
  });

  test("rename end to end: the old path, read from REST, overlaps the PR still editing it", async () => {
    const gh = fakeGithub(
      [{ number: 1, files: [{ path: "client/src/lib/new.ts", changeType: "RENAMED" }] }, { number: 2, files: [{ path: "client/src/lib/old.ts" }] }],
      { 1: [{ filename: "client/src/lib/new.ts", previous_filename: "client/src/lib/old.ts" }] },
    );
    const r = await gh.go(2);
    expect(r.overlaps.get(2)!.map((o) => [o.number, o.areas])).toEqual([[1, ["client/src/lib/old.ts"]]]);
    expect(r.actions.filter((a) => a.kind === "addLabel").map((a) => a.pr)).toEqual([1, 2]);
  });

  test("registry end to end: ci.yml patches from REST, base text from GraphQL, same job overlaps", async () => {
    const f = ".github/workflows/ci.yml";
    const base = ["jobs:", "  unit:", "    steps:", "      - run: bun test", "  gates:", "    steps:", "      - run: bun run check:a", ""].join("\n");
    const inGates = { filename: f, patch: "@@ -7,1 +7,2 @@ jobs:\n       - run: bun run check:a\n+      - run: bun run check:x" };
    const inUnit = { filename: f, patch: "@@ -4,1 +4,2 @@ jobs:\n       - run: bun test\n+      - run: bun test --y" };
    const nodes = [1, 2, 3].map((number) => ({ number, files: [{ path: f }] }));
    const gh = fakeGithub(nodes, { 1: [inGates], 2: [inGates], 3: [inUnit] }, { [`base:${f}`]: base });
    const r = await gh.go(3);
    expect(r.overlaps.get(1)!.map((o) => o.number)).toEqual([2]);
    expect(r.overlaps.get(3)).toEqual([]);
  });

  test("closed PR: its own label is deleted even though it is no longer in the open list", async () => {
    const gh = fakeGithub([{ number: 2, files: [{ path: "x.ts" }] }]);
    await gh.go(9, false);
    expect(gh.calls).toContain(`DELETE /repos/o/r/issues/9/labels/${encodeURIComponent(cfg.label)}`);
  });

  test("drafts: their spec texts are not read and their ids clash with nobody", async () => {
    const gh = fakeGithub(
      [{ number: 1, files: [{ path: spec("m") }] }, { number: 2, isDraft: true, files: [{ path: "openspec/changes/y/specs/m/spec.md" }] }],
      {},
      { [`h1:${spec("m")}`]: req("M-14"), "h2:openspec/changes/y/specs/m/spec.md": `## ADDED Requirements\n${req("M-14")}` },
    );
    const r = await gh.go(1);
    expect(r.exitCode).toBe(0);
    expect(r.infos.find((p) => p.number === 2)!.reqIds).toEqual([]);
  });
});

describe("reqIdCollisions", () => {
  const added = (id: string) => `## ADDED Requirements\n\n### Requirement: ${id} - t\n\n## MODIFIED Requirements\n\n### Requirement: KEEP-1 - t`;
  test("two active changes adding the same id are red", () => {
    expect(reqIdCollisions([], [{ path: "a", text: added("M-14") }, { path: "b", text: added("M-14") }])).toHaveLength(1);
  });
  test("a change adding an id main already has is red", () => {
    expect(reqIdCollisions([{ path: "s", text: "### Requirement: M-14 - t" }], [{ path: "a", text: added("M-14") }])).toHaveLength(1);
  });
  test("duplicate id inside the main specs is red", () => {
    expect(reqIdCollisions([{ path: "s", text: "### Requirement: M-14 - a\n### Requirement: M-14 - b" }], [])).toHaveLength(1);
  });
  test("MODIFIED of an existing id is fine", () => {
    expect(reqIdCollisions([{ path: "s", text: "### Requirement: KEEP-1 - t" }], [{ path: "a", text: added("M-15") }])).toEqual([]);
  });
});

/**
 * The overlap guard between open PRs and the requirement-id collision check.
 *
 * @covers QG-PR-OVERLAP-01
 * @covers QG-REQ-IDS-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addedReqIds, findAllOverlaps, parseConfig, plan, prAreas, renderComment, reqIdCollisions, type PrInfo, type PrState } from "./pr-overlap-lib";
import { run } from "./pr-overlap";

const cfg = parseConfig(readFileSync(join(import.meta.dir, "../.github/pr-overlap.json"), "utf8"));
const spec = (cap: string) => `openspec/specs/${cap}/spec.md`;
const req = (id: string) => `### Requirement: ${id} - titolo\n`;
const pr = (number: number, paths: string[], extra: Partial<PrInfo> = {}): PrInfo => ({
  number, title: `t${number}`, isDraft: false, reqIds: [], areas: prAreas(paths.map((path) => ({ path })), cfg), ...extra,
});
const ov = (...prs: PrInfo[]) => findAllOverlaps(prs);

describe("areas", () => {
  test("two PRs on different files of the same component folder overlap", () => {
    const o = ov(pr(2817, ["client/src/components/Mobile/ChromeBar.tsx"]), pr(2818, ["client/src/components/Mobile/Inbox.tsx"]));
    expect(o.get(2817)![0].areas).toEqual(["client/src/components/Mobile"]);
  });
  test("same capability through a change delta and the main spec", () => {
    const o = ov(pr(1, ["openspec/changes/x/specs/mobile-chrome/spec.md"]), pr(2, [spec("mobile-chrome")]));
    expect(o.get(1)![0].areas).toEqual(["capability mobile-chrome"]);
  });
  test("a rename counts on its old path too", () => {
    const a = { ...pr(1, []), areas: prAreas([{ path: "client/src/lib/new.ts", previousPath: "client/src/lib/old.ts" }], cfg) };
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

describe("run", () => {
  test("44 open PRs cost two paginated reads plus one batched spec read", async () => {
    const nodes = Array.from({ length: 44 }, (_, i) => ({
      number: 100 + i, title: "t", isDraft: false, headRefOid: `h${i}`, baseRefOid: "b",
      labels: { nodes: [] }, comments: { nodes: [] }, commits: { nodes: [] },
      files: { nodes: [{ path: i < 2 ? spec("m") : `f${i}.ts`, changeType: "MODIFIED" }], pageInfo: { hasNextPage: false } },
    }));
    const calls: string[] = [];
    const fake = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const q = JSON.parse(String(init?.body ?? "{}")).query ?? "";
      let data: unknown;
      if (q.includes("pullRequests")) {
        const after = JSON.parse(String(init!.body)).variables.after;
        const page = after ? nodes.slice(25) : nodes.slice(0, 25);
        data = { repository: { pullRequests: { nodes: page, pageInfo: { hasNextPage: !after, endCursor: "c" } } } };
      } else data = { repository: { h0: { text: req("M-14") }, b0: null, h1: { text: req("M-14") }, b1: null } };
      return new Response(JSON.stringify({ data }), { status: 200 });
    };
    const r = await run({ repo: "o/r", token: "x", me: 100, dry: true, cfg, fetch: fake as never, log: () => {} });
    expect(calls).toHaveLength(3);
    expect(r.exitCode).toBe(1);
    expect(r.actions.filter((a) => a.kind === "setStatus").map((a) => a.pr)).toEqual([100, 101]);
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

#!/usr/bin/env bun
/**
 * deletes Actions cache entries by an order of value, before GitHub evicts by last read.
 *
 * GitHub gives the repository 10 GB and removes the entry read longest ago, whatever it is worth: that is how the
 * compiled crates of the Mac shell on main (25-29 minutes of a queue run without them, 7-8 with) kept vanishing.
 *
 * The order, and what is never touched (GATE-45):
 *   a) entries of closed pull requests, deleted branches and finished merge groups: nobody can read them;
 *   b) an entry off main whose key main also has, and superseded versions of one family on one ref;
 *   c) only above SOFT_LIMIT: large entries off main, except topics/rust-port (the release programs need them);
 *   d) only above SOFT_LIMIT: channels, then smoke, of main;
 *   e) only above the cap, where GitHub would evict on its own: the other large entries of main.
 * Never: the newest `v0-rust-tauri-*` and `playwright-*` entry of each family on main.
 *
 * Usage: GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name bun scripts/ci-cache-prune.ts [--dry-run]
 *        bun scripts/ci-cache-prune.ts --from entries.json   (plan only, no network, every ref taken as alive)
 */
import { readFileSync } from "node:fs";

export type Entry = {
  id: number;
  ref: string;
  key: string;
  version?: string;
  size_in_bytes: number;
  created_at: string;
  last_accessed_at: string;
};
export type Doomed = { entry: Entry; tier: "a" | "b" | "c" | "d" | "e"; reason: string };

export const MAIN = "refs/heads/main";
export const CAP = 10e9;
export const SOFT_LIMIT = 8.5e9;
const LARGE = 200e6;
const KEPT_REFS = ["refs/heads/topics/rust-port"];

/** The key without what changes from one version of an entry to the next. */
export function family(key: string): string {
  if (key.startsWith("playwright-")) return key.replace(/-[0-9a-f]{64}$/, "").replace(/-\d{8}\.\d+\.\d+/, "");
  // One live shell entry per job on main: a new toolchain (the first hash) replaces it too.
  if (key.startsWith("v0-rust-tauri-")) return key.replace(/(-[0-9a-f]{8}){2}$/, "");
  // Elsewhere the first hash keeps apart two workflows with the same job name.
  if (key.startsWith("v0-rust-")) return key.replace(/-[0-9a-f]{8}$/, "");
  return key.replace(/(-[0-9a-f]{8,})+$/, "");
}

const isValuable = (key: string) => key.startsWith("v0-rust-tauri-") || key.startsWith("playwright-");
const isChannels = (key: string) => key.startsWith("channels-");
const isSmoke = (key: string) => /^v0-rust-.*-smoke(-rust)?-/.test(key);
const newestFirst = (a: Entry, b: Entry) => b.created_at.localeCompare(a.created_at) || b.id - a.id;
const leastReadFirst = (a: Entry, b: Entry) =>
  a.last_accessed_at.localeCompare(b.last_accessed_at) || b.size_in_bytes - a.size_in_bytes;

export function plan(entries: Entry[], deadRefs: Set<string>): Doomed[] {
  const out: Doomed[] = [];
  const gone = new Set<number>();
  let total = entries.reduce((sum, e) => sum + e.size_in_bytes, 0);
  const drop = (entry: Entry, tier: Doomed["tier"], reason: string) => {
    if (gone.has(entry.id)) return;
    gone.add(entry.id);
    total -= entry.size_in_bytes;
    out.push({ entry, tier, reason });
  };

  const newest = new Map<string, Entry>();
  for (const e of entries.filter((e) => !deadRefs.has(e.ref)).sort(newestFirst)) {
    const id = `${e.ref}\n${family(e.key)}`;
    if (!newest.has(id)) newest.set(id, e);
  }
  const protectedIds = new Set([...newest.values()].filter((e) => e.ref === MAIN && isValuable(e.key)).map((e) => e.id));

  for (const e of entries) if (e.ref !== MAIN && deadRefs.has(e.ref)) drop(e, "a", "nobody can read it any more");

  const onMain = new Set(entries.filter((e) => e.ref === MAIN).map((e) => `${e.key}\n${e.version ?? ""}`));
  for (const e of entries) {
    if (e.ref !== MAIN && onMain.has(`${e.key}\n${e.version ?? ""}`)) drop(e, "b", "main has the same key");
    else if (!deadRefs.has(e.ref) && newest.get(`${e.ref}\n${family(e.key)}`)?.id !== e.id) {
      drop(e, "b", "a newer entry of the same family is on this ref");
    }
  }

  const shed = (tier: Doomed["tier"], reason: string, limit: number, candidates: Entry[]) => {
    for (const e of candidates) {
      if (total <= limit) return;
      if (!protectedIds.has(e.id) && !gone.has(e.id)) drop(e, tier, reason);
    }
  };
  const large = entries.filter((e) => e.size_in_bytes >= LARGE).sort(leastReadFirst);
  shed("c", "large entry off main", SOFT_LIMIT, large.filter((e) => e.ref !== MAIN && !KEPT_REFS.includes(e.ref)));
  const main = large.filter((e) => e.ref === MAIN);
  shed("d", "channels of main", SOFT_LIMIT, main.filter((e) => isChannels(e.key)));
  shed("d", "smoke of main", SOFT_LIMIT, main.filter((e) => isSmoke(e.key)));
  shed("e", "over the cap: GitHub would evict on its own", CAP, main);
  return out;
}

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(2)} GB`;

export function report(entries: Entry[], doomed: Doomed[]): string {
  const total = entries.reduce((sum, e) => sum + e.size_in_bytes, 0);
  const freed = doomed.reduce((sum, d) => sum + d.entry.size_in_bytes, 0);
  const lines = doomed.map((d) => `${d.tier}  ${gb(d.entry.size_in_bytes)}  ${d.entry.ref}  ${d.entry.key}  (${d.reason})`);
  lines.push(`${entries.length} entries, ${gb(total)} before; ${doomed.length} to delete, ${gb(total - freed)} after`);
  if (total - freed > CAP) lines.push(`::warning::still ${gb(total - freed - CAP)} over the cap: GitHub will evict on its own`);
  return lines.join("\n");
}

async function live(dryRun: boolean): Promise<void> {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (!repo || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are needed");
  const call = (path: string, method = "GET") =>
    fetch(`${process.env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${repo}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    });

  const entries: Entry[] = [];
  for (let page = 1; ; page++) {
    const res = await call(`actions/caches?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`cannot list the caches: HTTP ${res.status}`);
    const got = ((await res.json()) as { actions_caches: Entry[] }).actions_caches;
    entries.push(...got);
    if (got.length < 100) break;
  }

  // A ref is dead only on a clear answer: on any other error its entries stay.
  const deadRefs = new Set<string>();
  for (const ref of new Set(entries.map((e) => e.ref))) {
    if (ref === MAIN) continue;
    const pull = ref.match(/^refs\/pull\/(\d+)\//)?.[1];
    if (pull) {
      const res = await call(`pulls/${pull}`);
      if (res.ok && ((await res.json()) as { state: string }).state === "closed") deadRefs.add(ref);
    } else if (ref.startsWith("refs/heads/")) {
      const res = await call(`git/ref/heads/${ref.slice("refs/heads/".length).split("/").map(encodeURIComponent).join("/")}`);
      if (res.status === 404) deadRefs.add(ref);
    }
  }

  const doomed = plan(entries, deadRefs);
  console.log(report(entries, doomed));
  if (dryRun) return console.log("dry run: nothing deleted");
  let failed = 0;
  for (const { entry } of doomed) {
    const res = await call(`actions/caches/${entry.id}`, "DELETE");
    // 404: GitHub or an earlier run got there first.
    if (!res.ok && res.status !== 404) {
      failed++;
      console.log(`::warning::${entry.key}: HTTP ${res.status}`);
    }
  }
  if (failed) process.exitCode = 1;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const from = args.indexOf("--from");
  if (from >= 0) {
    const entries = JSON.parse(readFileSync(args[from + 1]!, "utf8")) as Entry[];
    console.log(report(entries, plan(entries, new Set())));
  } else await live(args.includes("--dry-run"));
}

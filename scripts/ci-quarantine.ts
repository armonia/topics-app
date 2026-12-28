#!/usr/bin/env bun
/**
 * THE QUARANTINE OF CI: A RED THE PULL REQUEST DID NOT CAUSE DOES NOT STOP IT.
 *
 * WHY. On 09-10/12/2026 main went red five times for causes outside every pull request (a test that
 * read the runner's HOME, an ai-bridge left alive by another test, a route-latency budget measured on
 * a light node, a new advisory on a dependency nobody touched). Each time every PR waited 1-2 hours:
 * the land is refused on a red main (`mainRedStop`) and the PR's own run inherits the red.
 *
 * WHAT IT DOES (Google TAP, Trunk Flaky Tests, BuildPulse do the same):
 *   enter      ONLY ON MAIN, ONLY ON PROVEN INSTABILITY: a test file red, then green on a retry of
 *              the same main sha (flaky), or red on a main sha whose diff does not reach it, green on
 *              a later one and red again (intermittent). A PR's red never enters: on a PR a red for a
 *              fixture, a config or the environment stays red. The state is `quarantine.json` on the
 *              `ci-state` branch, written only by runs of main.
 *   on a PR    a quarantined file still runs, up to MAX_ATTEMPTS times: green once = spared and
 *              reported, red every time = the PR is red (a deterministic break). A file the diff
 *              touches always blocks.
 *   release    every green run of main (the push runs and the daily run of quarantine-daily.yml,
 *              which runs the quarantined files even when no commit lands) adds one;
 *              RELEASE_AFTER_GREENS in a row take it out. A red resets the count.
 *   cap        more than MAX_ENTRIES entries, or one older than MAX_AGE_DAYS: `alarms` exits 1 and the
 *              main gate is red. It must hurt; a card alone is ignored. Each entry has an owner (the
 *              last author of the file, else CODEOWNERS) and a card on the board.
 * Non-test gates go through `gate`: a red always stands; on main an unreached red is a suspect.
 *
 * USAGE
 *   bun run scripts/ci-quarantine.ts update --state q.json --events DIR --sha S --run URL --main
 *   bun run scripts/ci-quarantine.ts gate <id> --base REF --reached '<regex>' [--main] -- <command...>
 *   bun run scripts/ci-quarantine.ts files --state q.json        (the quarantined test files, one per line)
 *   bun run scripts/ci-quarantine.ts alarms --state q.json
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { alarms, parseState, queueAlarms } from "../shared/ci-quarantine.ts";
import { applyEvents, QUARANTINE_EVENTS_ENV, trimLog, type Event } from "./ci-quarantine-rules.ts";

function readEvents(dir: string): Event[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).flatMap((f) => {
    try { return JSON.parse(readFileSync(join(dir, f), "utf8")) as Event[]; } catch { return []; }
  });
}

function flag(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 ? (argv[i + 1] ?? null) : null;
}

/** CODEOWNERS owner of `file`: the last matching pattern wins (GitHub's rule), simple globs only. */
export function ownerByPattern(file: string, codeowners: string): string | null {
  let owner: string | null = null;
  for (const line of codeowners.split("\n")) {
    const [pattern, ...owners] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (!pattern || !owners.length) continue;
    const body = pattern.replace(/^\//, "").replace(/\/$/, "").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
    const anchored = pattern.startsWith("/") ? `^${body}` : `(^|/)${body}`;
    if (new RegExp(`${anchored}(/|$)`).test(file) || pattern === "*") owner = owners.join(" ");
  }
  return owner;
}

/** Who repairs a quarantined file: its last author, else CODEOWNERS. */
function ownerOf(id: string): string | null {
  if (!id.startsWith("gate:")) {
    const r = spawnSync("git", ["log", "-1", "--format=%an <%ae>", "--", id], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  const file = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"].find((f) => existsSync(f));
  return file ? ownerByPattern(id, readFileSync(file, "utf8")) : null;
}

/** Files changed between `base` and HEAD; null when git cannot say (then nothing counts as unreached). */
function changedSince(base: string): string[] | null {
  const r = spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null;
}

function main(argv: string[]): number {
  const cmd = argv[0];
  if (cmd === "update") {
    const statePath = flag(argv, "--state");
    if (!statePath) { console.error("ci-quarantine update: --state required"); return 2; }
    if (!argv.includes("--main")) { console.log("ci-quarantine: not a run of main, the state is not written"); return 0; }
    const state = parseState(existsSync(statePath) ? readFileSync(statePath, "utf8") : null);
    const events = readEvents(flag(argv, "--events") ?? "");
    const next = applyEvents(state, events, { sha: flag(argv, "--sha") ?? "", run: flag(argv, "--run"), now: new Date(), onMain: true, ownerOf });
    writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`);
    const added = next.entries.filter((e) => !state.entries.some((o) => o.id === e.id)).map((e) => e.id);
    const out = next.released.filter((r) => !state.released.some((o) => o.id === r.id && o.at === r.at)).map((r) => r.id);
    console.log(`ci-quarantine: ${next.entries.length} in quarantena; entrati ${added.join(", ") || "nessuno"}; usciti ${out.join(", ") || "nessuno"}`);
    for (const a of alarms(next, new Date())) console.log(`::warning title=Quarantena CI oltre il tetto::${a}`);
    for (const a of queueAlarms(next, new Date())) console.log(`::warning title=Merge queue ferma::${a.text}`);
    return 0;
  }
  if (cmd === "files") {
    const statePath = flag(argv, "--state") ?? "";
    const state = parseState(existsSync(statePath) ? readFileSync(statePath, "utf8") : null);
    for (const e of state.entries) if (!e.id.startsWith("gate:") && existsSync(e.id)) console.log(e.id);
    return 0;
  }
  if (cmd === "alarms") {
    const statePath = flag(argv, "--state") ?? "";
    const list = alarms(parseState(existsSync(statePath) ? readFileSync(statePath, "utf8") : null), new Date());
    for (const a of list) console.log(a);
    return list.length ? 1 : 0;
  }
  if (cmd === "gate") {
    // A non-test gate: its red always stands. On main, a red the diff does not reach is a suspect
    // (it enters only if it later flips), and a green counts toward the release of a quarantined gate.
    const id = `gate:${argv[1]}`;
    const sep = argv.indexOf("--");
    const command = sep >= 0 ? argv.slice(sep + 1) : [];
    const base = flag(argv, "--base");
    const reachedRe = flag(argv, "--reached");
    if (!command.length || !reachedRe) { console.error("ci-quarantine gate: <id> --reached <regex> [--base REF] [--main] -- <command>"); return 2; }
    const r = spawnSync(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    process.stdout.write(log);
    const code = r.status ?? 1;
    const out = process.env[QUARANTINE_EVENTS_ENV];
    const record = (ev: Event): void => { if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify([ev])); } };
    if (code === 0) record({ id, kind: "pass" });
    if (code !== 1 || !argv.includes("--main")) return code;
    const changed = base ? changedSince(base) : null;
    const re = new RegExp(reachedRe);
    if (changed !== null && !changed.some((f) => re.test(f))) record({ id, kind: "suspect", log: trimLog(log) });
    return code;
  }
  console.error("ci-quarantine: update | gate | files | alarms");
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

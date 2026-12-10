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
 *   detect     a test file that is red, then green on a rerun of the SAME sha (flaky), or red on a
 *              run whose diff does not reach it (`selectForBase`): the red is not this change's.
 *   quarantine the file goes into a versioned state (`quarantine.json` on the `ci-state` branch, so
 *              main does not get a commit per flake). It keeps running and being reported, but its
 *              red no longer decides the verdict. The board opens one card per entry with the log.
 *   release    every push run of main where the file is green adds one; RELEASE_AFTER_GREENS in a
 *              row take it out. A red resets the count.
 *   cap        more than MAX_ENTRIES files, or one older than MAX_AGE_DAYS: `alarms()` says so and the
 *              board opens a card. A cap that turned the run red would bring back the stop it removes.
 * Non-test gates use the same state through `gate`: a red that the diff does not reach (a new
 * advisory, files the PR did not touch) is recorded and annotated, not failed.
 *
 * USAGE
 *   bun run scripts/ci-quarantine.ts update --state q.json --events DIR --sha S --run URL [--main]
 *   bun run scripts/ci-quarantine.ts gate <id> --base REF --reached '<regex>' -- <command...>
 *   bun run scripts/ci-quarantine.ts alarms --state q.json
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { alarms, parseState, type Event } from "../shared/ci-quarantine.ts";
import { applyEvents, QUARANTINE_EVENTS_ENV, trimLog } from "./ci-quarantine-rules.ts";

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

/** Files changed between `base` and HEAD; null when git cannot say (then nothing counts as unreached). */
export function changedSince(base: string): string[] | null {
  const r = spawnSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.split("\n").filter(Boolean) : null;
}

function main(argv: string[]): number {
  const cmd = argv[0];
  if (cmd === "update") {
    const statePath = flag(argv, "--state");
    if (!statePath) { console.error("ci-quarantine update: --state required"); return 2; }
    const state = parseState(existsSync(statePath) ? readFileSync(statePath, "utf8") : null);
    const events = readEvents(flag(argv, "--events") ?? "");
    const next = applyEvents(state, events, { sha: flag(argv, "--sha") ?? "", run: flag(argv, "--run"), now: new Date(), onMain: argv.includes("--main") });
    writeFileSync(statePath, `${JSON.stringify(next, null, 2)}\n`);
    const added = next.entries.filter((e) => !state.entries.some((o) => o.id === e.id)).map((e) => e.id);
    const out = next.released.filter((r) => !state.released.some((o) => o.id === r.id && o.at === r.at)).map((r) => r.id);
    console.log(`ci-quarantine: ${next.entries.length} in quarantena; entrati ${added.join(", ") || "nessuno"}; usciti ${out.join(", ") || "nessuno"}`);
    for (const a of alarms(next, new Date())) console.log(`::warning title=Quarantena CI oltre il tetto::${a}`);
    return 0;
  }
  if (cmd === "alarms") {
    const statePath = flag(argv, "--state") ?? "";
    const list = alarms(parseState(existsSync(statePath) ? readFileSync(statePath, "utf8") : null), new Date());
    for (const a of list) console.log(a);
    return list.length ? 1 : 0;
  }
  if (cmd === "gate") {
    // A non-test gate: red blocks only when the diff reaches what it measures.
    const id = `gate:${argv[1]}`;
    const sep = argv.indexOf("--");
    const command = sep >= 0 ? argv.slice(sep + 1) : [];
    const base = flag(argv, "--base");
    const reachedRe = flag(argv, "--reached");
    if (!command.length || !reachedRe) { console.error("ci-quarantine gate: <id> --reached <regex> [--base REF] -- <command>"); return 2; }
    const r = spawnSync(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    process.stdout.write(log);
    const code = r.status ?? 1;
    const out = process.env[QUARANTINE_EVENTS_ENV];
    const record = (ev: Event): void => { if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify([ev])); } };
    if (code === 0) record({ id, kind: "pass" }); // counts toward release only if it is quarantined
    if (code !== 1) return code; // 0 green, 2 "not measurable": unchanged meaning
    const changed = base ? changedSince(base) : null;
    const re = new RegExp(reachedRe);
    if (changed === null || changed.some((f) => re.test(f))) return code; // the diff reaches it, or nobody knows: the red stands
    record({ id, kind: "quarantine", cause: "unreached", log: trimLog(log) });
    console.log(`::warning title=${id} rosso, non per questo diff::Nessun file che questo cancello misura è cambiato (${reachedRe}): il rosso va in quarantena con una card sul board, non ferma la PR.`);
    return 0;
  }
  console.error("ci-quarantine: update | gate | alarms");
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

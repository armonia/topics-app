#!/usr/bin/env bun
/**
 * The proof that the tests of the idle sweep (WORKTREE-19) can go red. Same
 * method as `board-doctor.mutants.ts`: switch off ONE rule at a time, i.e.
 * introduce exactly the mistake that rule exists to prevent, and the suite on the
 * synthetic tree of worktrees has to notice.
 *
 * CAREFUL: it rewrites the listed files while it runs and restores them at the
 * end (on Ctrl-C too). It refuses to start when one of them has uncommitted
 * changes, so a brutal interruption cannot eat any work.
 *
 *   bun scripts/worktree-idle-sweep.mutants.ts
 */
import { spawnSync } from "node:child_process";

const SWEEP = "server/services/worktree-idle-sweep.ts";
const SLIM = "server/services/worktree-slim.ts";
const TESTS = ["server/services/worktree-idle-sweep.test.ts", "server/services/worktree-slim.test.ts", "server/services/worktree-session-reap.test.ts"];

/** [name, file, line to switch off, the line that switches it off]. */
const MUTATIONS: ReadonlyArray<readonly [string, string, string, string]> = [
  ["removes before N idle days", SWEEP, "if (idleMs < policy.removeAfterDays * DAY_MS) return { action: \"slim\", blocked: null };", ""],
  ["slims before 24 idle hours", SWEEP, "if (idleMs < policy.slimAfterHours * HOUR_MS) return skip(\"recently-active\");", ""],
  ["an edited file is not activity", SWEEP, "...realDirtPaths(lines.join(\"\\n\")).slice(0, 200).map((rel) => mtimeMs(join(e.path, rel))),", ""],
  ["removes with uncommitted changes", SWEEP, "if (f.dirty) return \"uncommitted-changes\";", ""],
  ["removes with untracked files", SWEEP, "if (f.untracked) return \"untracked-files\";", ""],
  ["removes under an active card", SWEEP, "if (f.activeCard !== null) return \"active-card\";", ""],
  ["removes when the card database did not answer", SWEEP, "if (f.activeCard === undefined) return \"card-probe-failed\";", ""],
  ["removes when HEAD is not on origin", SWEEP, "if (!f.sameAsOrigin && !f.inMain) return \"not-on-origin\";", ""],
  ["any origin tip counts as the same commit", SWEEP, "const sameAsOrigin = originTip === head;", "const sameAsOrigin = originTip !== null;"],
  ["HEAD in main does not count as published", SWEEP, "for (const m of mains) if (await isAncestor(e.path, head, m)) { inMain = true; break; }", ""],
  ["an unknown HEAD reads as clean", SWEEP, "if (head === null) return base;", ""],
  ["an unknown HEAD reads as in main (the old rule)", SWEEP, "if (head === null) return base;", "if (head === null) return { ...base, gitOk: true, inMain: true };"],
  ["removes without asking lsof again right before", SWEEP, "const fresh = await probeOpenPaths();", "const fresh: string[] = [];"],
  ["touches a worktree a process uses", SWEEP, "if (f.openProcess) return skip(\"open-process\");", ""],
  ["lsof silent reads as nobody inside", SWEEP, "if (f.openProcess === null) return skip(\"process-probe-failed\");", ""],
  ["touches unpublished commits", SWEEP, "if (f.unpublished) return { action: \"flag\", reason: \"unpublished-commits\" };", ""],
  ["removes with its own ignored file", SWEEP, "if (f.ownIgnored.path !== null) return \"own-ignored-file\";", ""],
  ["0 days is a valid threshold", SWEEP, "Number.isFinite(n) && n > 0", "Number.isFinite(n)"],
  ["the report does not count skips", SWEEP, "bump(report.skipped, d.reason);", ""],
  ["the report does not count slimmed bytes", SWEEP, "report.slimmed.bytes += r.bytes;", ""],
  ["the report does not count removed bytes", SWEEP, "report.removed.bytes += bytes;", ""],
  ["removes without asking again right before", SWEEP, "if (again.action !== \"remove\") {", "if (false) {"],
  ["a card in review does not hold its worktree", SWEEP, "new Set([\"backlog\", \"todo\", \"in_progress\", \"review\"])", "new Set([\"backlog\", \"todo\", \"in_progress\"])"],
  ["a card in backlog does not hold its worktree", SWEEP, "new Set([\"backlog\", \"todo\", \"in_progress\", \"review\"])", "new Set([\"todo\", \"in_progress\", \"review\"])"],
  ["the off switch is not obeyed", SWEEP, "  if (off) {\n", "  if (false) {\n"],
  ["the environment does not switch it off", SWEEP, "if (raw && OFF_VALUES.has(raw)) return", "if (false) return"],
  ["the disabled file does not switch it off", SWEEP, "return existsSync(file) ? `${file} exists` : null;", "return null;"],
  ["node_modules is not freed", SLIM, "  \"node_modules\",\n", ""],
  [".next is not freed", SLIM, "  \".next\",\n", ""],
  ["stops every process with a cwd, not only those inside", SWEEP, " && pid > 0 && openInside([l.slice(1)], names)", " && pid > 0"],
  ["removes with --force", SWEEP, "[\"worktree\", \"remove\", e.path]", "[\"worktree\", \"remove\", \"--force\", e.path]"],
  ["SIGKILL without looking again", SWEEP, "send(pids.filter((p) => still.has(p)), \"SIGKILL\");", "send(pids, \"SIGKILL\");"],
  ["test-results is not freed", SLIM, "  \"test-results\",\n", ""],
  ["playwright-report is not freed", SLIM, "  \"playwright-report\",\n", ""],
  ["dist is not freed", SLIM, "  [\"dist\", \"package.json\"],\n", ""],
  ["cargo's target is not freed", SLIM, "  [\"target\", \"CACHEDIR.TAG\"],\n", ""],
  ["the report does not list removals", SWEEP, "report.removed.paths.push(e.path);\n          log(", "log("],
  ["follows a symlinked node_modules", SLIM, "if (!e.isDirectory()) continue;", "if (!e.isDirectory() && !e.isSymbolicLink()) continue;"],
  ["dist with a precious file inside goes", SLIM, "&& !containsPrecious(abs)", ""],
  ["cargo's target goes with rm, never cargo clean", SLIM, "if (opts.cargo && await cargoClean(opts.cargo, abs)) {", "if (false) {"],
  ["cargo clean without its own target dir", SLIM, "\"--target-dir\", abs]", "]"],
  ["a failed cargo clean counts as done", SLIM, "return code === 0 && !existsSync(abs);", "return true;"],
  ["cargo is not looked for in ~/.cargo/bin", SWEEP, "return existsSync(bin) ? bin : null;", "return null;"],
  ["the sweep never hands cargo to slim", SWEEP, "{ siblingProofs: true, cargo: resolveCargo() }", "{ siblingProofs: true }"],
  ["the report does not count cargo clean", SWEEP, "report.slimmed.cargoCleaned += r.removed.filter((d) => d.via === \"cargo clean\").length;", ""],
];

const files = [...new Set(MUTATIONS.map(([, file]) => file))];
const dirty = spawnSync("git", ["status", "--porcelain", "--", ...files], { encoding: "utf8" }).stdout ?? "";
if (dirty.trim()) {
  console.error(`uncommitted changes, commit them first: this script rewrites these files.\n${dirty}`);
  process.exit(2);
}

const originals = new Map<string, string>();
for (const f of files) originals.set(f, await Bun.file(f).text());
const restore = () => Promise.all(files.map((f) => Bun.write(f, originals.get(f)!)));
process.on("SIGINT", () => { void restore().then(() => process.exit(130)); });

let escaped = 0;
try {
  for (const [name, file, from, to] of MUTATIONS) {
    const original = originals.get(file)!;
    if (original.split(from).length !== 2) {
      console.log(`  NOT FOUND  ${name}: the line changed (or is not unique), rewrite the mutation`);
      escaped++;
      continue;
    }
    await Bun.write(file, original.replace(from, to));
    const run = spawnSync("bun", ["test", ...TESTS], { encoding: "utf8" });
    await Bun.write(file, original);
    const out = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const fails = Number(out.match(/(\d+) fail/)?.[1] ?? "-1");
    if (fails <= 0) escaped++;
    console.log(`  ${fails > 0 ? `red (${fails})`.padEnd(10) : "ESCAPED   "} ${name}`);
  }
} finally {
  await restore();
}

console.log(escaped === 0
  ? `\n${MUTATIONS.length}/${MUTATIONS.length} mutations caught: the tests can go red.`
  : `\n${escaped} of ${MUTATIONS.length} mutations went unnoticed: the tests do not hold.`);
process.exit(escaped === 0 ? 0 : 1);

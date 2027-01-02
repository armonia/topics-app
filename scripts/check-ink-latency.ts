#!/usr/bin/env bun
/**
 * CLICK -> INK, as a gate.
 *
 * Prints how many milliseconds the app takes to PAINT the answer to the three
 * most frequent gestures, and exits non-zero when any of them is over budget.
 * It replaces the adjectives ("fast", "instant", "fluid") that cannot fail, and
 * therefore never finish, with a command that can. A fourth check judges
 * streaming: one arriving chunk must cost the same work on a long message as
 * on a short one, as a ratio of work rather than as milliseconds.
 *
 *   card    click a board card    -> its title is readable in the task drawer
 *   tab     click another tab     -> that chat's own message is readable
 *   send    press Enter to send   -> the sent message is readable in the list
 *   stream  one chunk arrives     -> the parse work it causes stays flat,
 *           short vs long message    ratios of work, not milliseconds
 *
 * WHERE EACH PIECE LIVES.
 *   the probe       tests/e2e/helpers/ink.ts        (event.timeStamp -> painted frame)
 *   the measurement tests/e2e/ink-latency.spec.ts   (drives the app, writes the JSON)
 *   the threshold   tests/e2e/ink-budget.json       (ONE copy, this is its only reader)
 *   the verdict     here
 *
 * The spec deliberately does not assert the budget: one number judged in two
 * places is how a budget ends up with two values.
 *
 * THREE OUTCOMES, because "I did not measure" is not a verdict.
 *   0  measured, every check within budget
 *   1  MEASURED and over budget, or the command was invoked wrong
 *   2  NOT measured: the probe never produced a number, so there is nothing to
 *      judge. Its siblings (route-latency, scroll-fluidity, drag, growth) all
 *      have this exit already; this gate did not, so a run where Playwright
 *      never got to the measurement was reported as a performance regression.
 *      Measured on run 33027396174 (2026-08-27): the job `check` went red on
 *      "Click-to-ink budget" with no ink number anywhere in the log.
 *
 * On a self-hosted runner the bench does not run at all (exit 2, see judge()):
 * the budget binds in the pull request's `ink-budget` job, on a GitHub-hosted one.
 *
 * Exit 2 does NOT hide a broken app: the very same spec runs inside the E2E
 * shards, in their own job, where a failure to drive the app is a real red.
 * What is silenced here is only the second verdict on the same fact.
 *
 * Usage
 *   bun run check:ink                  measure, then judge
 *   bun run check:ink --stall 300      make the app really slow, then judge
 *                                      (the falsification lever: proves the gate
 *                                      goes red for the reason it exists)
 *   bun run check:ink --no-run         judge the last measurement again
 *
 * The measurement runs against the isolated E2E server the Playwright
 * globalSetup starts, so it needs a built client bundle exactly like the rest of
 * the suite: `bun run build:client`, or point TOPICS_E2E_BUNDLE_DIR at a bundle
 * built elsewhere. E2E_PORT is honoured when set.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runnerTooLoaded } from "./ink-load-guard";

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "..");
const SPEC = "tests/e2e/ink-latency.spec.ts";
/** Second measurement, on a seeded workspace; it merges its gestures into the same result file, so the two run serially. */
const SCALE_SPEC = "tests/e2e/ink-scale.spec.ts";
/** Third measurement, the everyday gestures (menus, panes, board); merges into the same result file. */
const GESTURES_SPEC = "tests/e2e/ink-merge-gestures.spec.ts";
/** Fourth measurement, seeded projects: the project switch and the drop target of a pane drag; merges into the same result file. */
const PROJECT_SPEC = "tests/e2e/ink-project-drag.spec.ts";
const BUDGET_PATH = join(REPO_ROOT, "tests/e2e/ink-budget.json");
const RESULT_PATH = join(REPO_ROOT, "test-results/ink-latency.json");

/** The gestures, in the order a human reads them, with what "the answer" means. */
const GESTURES: Array<{ key: string; label: string; answer: string }> = [
  { key: "card", label: "open a card", answer: "the card's title in the drawer" },
  { key: "tab", label: "switch tab", answer: "the other chat's message" },
  { key: "send", label: "send a message", answer: "the sent message in the list" },
  { key: "chat-long", label: "open a long chat nobody opened yet (1,300 messages, 3 MB of steps)", answer: "that chat's last message" },
  { key: "topic-open", label: "switch to an open topic (1000-topic seed)", answer: "that chat's last message" },
  { key: "topic-fresh", label: "switch to a never-opened topic (1000-topic seed)", answer: "that chat's last message" },
  { key: "cmdk-open", label: "open the command palette (1000-topic seed)", answer: "the palette dialog" },
  { key: "cmdk-filter", label: "type a query in the palette (1000-topic seed)", answer: "the first filtered result" },
  { key: "menu-open", label: "open the new tab", answer: "its boxes" },
  { key: "menu-close", label: "close the new tab", answer: "its boxes gone from the screen" },
  { key: "pane-open", label: "open a new pane from the new tab", answer: "the new pane" },
  { key: "board-open", label: "open the board tab", answer: "a card's title on the board" },
  { key: "project-switch", label: "switch to another project", answer: "that project's window" },
  { key: "pane-drag", label: "drag a pane tab over a pane", answer: "the drop target, painted" },
];

/** Over budget, or invoked wrong: the run stops. */
const OVER_BUDGET = 1;
/** Nothing was measured: the gate abstains, and says so out loud. */
const NOT_MEASURED = 2;

interface StreamBudget {
  parsedRatioMax: number;
  fiberRatioMax: number;
  parsedCharsMax: number;
  rationale: string;
}

interface Budget {
  budget: { medianMs: number; maxMs: number; stream: StreamBudget };
  /** Gestures the bench cannot measure, each with the written reason (spec-flow D12). */
  excluded?: Record<string, { reason?: string; ceiling?: { medianMs: number; maxMs: number } }>;
}

interface Measured {
  samples: number[];
  frames: number[];
  medianMs: number;
  minMs: number;
  maxMs: number;
}

/** One message size in the stream check: work counts, never timing. */
interface StreamSize {
  messageChars: number;
  parsedChars: number[];
  fibers: number[];
  parsedCharsMedian: number;
  fibersMedian: number;
}

/** One chunk on a short vs a long message: flat cost means O(1) per chunk. */
interface StreamResult {
  chunkChars: number;
  small: StreamSize;
  large: StreamSize;
  parsedRatio: number;
  fiberRatio: number;
}

interface Result {
  measuredAt: string;
  samplesPerGesture: number;
  stallMs: number;
  gestures: Record<string, Measured>;
  stream?: StreamResult;
}

function main(): number {
  const args = process.argv.slice(2);
  const noRun = args.includes("--no-run");
  const stallAt = args.indexOf("--stall");
  const stallMs = stallAt >= 0 ? Number(args[stallAt + 1]) : 0;
  if (stallAt >= 0 && (!Number.isFinite(stallMs) || stallMs <= 0)) {
    console.error("check:ink — --stall wants a positive number of milliseconds");
    return OVER_BUDGET;
  }

  if (!noRun) {
    const env = { ...process.env };
    if (stallMs > 0) env.INK_STALL_MS = String(stallMs);
    console.log(
      stallMs > 0
        ? `Measuring with a ${stallMs}ms main-thread stall on every gesture…`
        : "Measuring…",
    );
    const run = spawnSync("npx", ["playwright", "test", SPEC, SCALE_SPEC, GESTURES_SPEC, PROJECT_SPEC, "--workers=1", "--reporter=dot"], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "inherit", "inherit"],
    });
    if (run.status !== 0) {
      console.error(
        `\ncheck:ink — the measurement did not complete (playwright exit ${run.status}).\n` +
          "Nothing was measured, so nothing is being judged. This is NOT a pass and it\n" +
          "is NOT a regression either: the gate abstains (exit 2). The app itself is\n" +
          "judged by the E2E job, which runs this same spec.",
      );
      return NOT_MEASURED;
    }
  }

  if (!existsSync(RESULT_PATH)) {
    console.error(
      `check:ink — no measurement at ${RESULT_PATH}. Run without --no-run.\n` +
        "No number, no verdict: the gate abstains (exit 2).",
    );
    return NOT_MEASURED;
  }
  const budgetFile = JSON.parse(readFileSync(BUDGET_PATH, "utf8")) as Budget;
  const budget = budgetFile.budget;
  const excluded = budgetFile.excluded ?? {};
  const result = JSON.parse(readFileSync(RESULT_PATH, "utf8")) as Result;

  const rows: string[] = [];
  const failures: string[] = [];
  const missing: string[] = [];
  for (const [name, e] of Object.entries(excluded)) {
    if (!(e.reason ?? "").trim()) failures.push(`${name}: excluded without a written reason`);
  }
  for (const gesture of GESTURES) {
    const ceiling = excluded[gesture.key]?.ceiling;
    // An excluded gesture without a ceiling is not judged; with one, it is judged
    // against it so it cannot get worse unnoticed while the cure is pending.
    if (gesture.key in excluded && !ceiling) continue;
    const limit = ceiling ?? budget;
    const measured = result.gestures[gesture.key];
    if (!measured) {
      missing.push(gesture.label);
      rows.push(pad(gesture.label, 18) + "  -  not measured");
      continue;
    }
    const overMedian = measured.medianMs > limit.medianMs;
    const overMax = measured.maxMs > limit.maxMs;
    const mark = overMedian || overMax ? "FAIL" : "ok  ";
    rows.push(
      `${pad(gesture.label, 18)}${pad(`${measured.medianMs} ms`, 12)}` +
        `${pad(`max ${measured.maxMs} ms`, 16)}${mark}   → ${gesture.answer}`,
    );
    if (overMedian) {
      failures.push(
        `${gesture.label}: ${measured.medianMs}ms median, budget ${limit.medianMs}ms ` +
          `(samples ${measured.samples.join(", ")})`,
      );
    }
    if (overMax) {
      failures.push(
        `${gesture.label}: one sample at ${measured.maxMs}ms, ceiling ${limit.maxMs}ms ` +
          `(samples ${measured.samples.join(", ")})`,
      );
    }
  }

  // The stream verdict judges WORK counts, never timing: milliseconds depend on
  // the machine, work does not.
  const stream = result.stream;
  const streamBudget = budget.stream;
  if (!stream) {
    missing.push("stream");
    rows.push(pad("stream one chunk", 18) + "  -  not measured");
  } else {
    const parsedOver = stream.parsedRatio > streamBudget.parsedRatioMax;
    const fiberOver = stream.fiberRatio > streamBudget.fiberRatioMax;
    const tailOver = stream.large.parsedCharsMedian > streamBudget.parsedCharsMax;
    const mark = parsedOver || fiberOver || tailOver ? "FAIL" : "ok  ";
    rows.push(
      `${pad("stream one chunk", 18)}${pad(`small ${stream.small.parsedCharsMedian} chars`, 20)}` +
        `${pad(`large ${stream.large.parsedCharsMedian} chars`, 20)}${mark}   → ` +
        `ratio ${stream.parsedRatio} (one ${stream.chunkChars}-char chunk: work, not ms)`,
    );
    if (parsedOver) {
      failures.push(
        `stream: parsed ratio ${stream.parsedRatio}, ceiling ${streamBudget.parsedRatioMax} ` +
          `(small median ${stream.small.parsedCharsMedian} chars, large median ${stream.large.parsedCharsMedian} chars): ` +
          `one chunk parses more text on a long message, so chunk cost grows with message length`,
      );
    }
    if (fiberOver) {
      failures.push(
        `stream: fiber ratio ${stream.fiberRatio}, ceiling ${streamBudget.fiberRatioMax} ` +
          `(small median ${stream.small.fibersMedian} fibers, large median ${stream.large.fibersMedian} fibers): ` +
          `one chunk re-renders more components on a long message, so chunk cost grows with message length`,
      );
    }
    if (tailOver) {
      failures.push(
        `stream: one ${stream.chunkChars}-char chunk parses ${stream.large.parsedCharsMedian} chars ` +
          `on the large message, cap ${streamBudget.parsedCharsMax} chars: ` +
          `a chunk may re-parse a bounded tail block, never the whole message`,
      );
    }
  }

  console.log("\nCLICK → INK: milliseconds from the gesture to the painted answer");
  console.log(
    `${result.samplesPerGesture} samples each · measured ${result.measuredAt}` +
      (result.stallMs > 0 ? ` · WITH a ${result.stallMs}ms injected stall` : ""),
  );
  console.log(`budget: median ≤ ${budget.medianMs} ms, no sample > ${budget.maxMs} ms`);
  console.log(
    `stream budget: parsed ratio ≤ ${streamBudget.parsedRatioMax}, ` +
      `fiber ratio ≤ ${streamBudget.fiberRatioMax}, ` +
      `one chunk on the large message ≤ ${streamBudget.parsedCharsMax} parsed chars (work ratios, not milliseconds)\n`,
  );
  for (const row of rows) console.log("  " + row);
  for (const [name, e] of Object.entries(excluded)) console.log(`  excluded ${name}: ${e.reason ?? ""}`);

  // A MEASURED overrun beats an abstention: if even one gesture is genuinely
  // over budget the gate is red, whatever the others did or did not do.
  if (failures.length > 0) {
    console.error("\nOver budget:");
    for (const f of failures) console.error("  · " + f);
    return OVER_BUDGET;
  }
  if (missing.length > 0) {
    console.error(
      `\nNot measured: ${missing.join(", ")}.\n` +
        "The gestures that did produce a number are within budget, but this run\n" +
        "does not say the app is fast: it says it was not measured (exit 2).",
    );
    return NOT_MEASURED;
  }
  console.log("\nAll gestures under budget.");
  return 0;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s + " " : s + " ".repeat(n - s.length);
}

/**
 * One re-measure on a red, judged by the SAME budget. A real regression is over
 * it twice; a scheduling stall on a shared CI node is not. On main, 42 of 43
 * recent gates runs put "open a card" at 26-31 ms median; bbff9377e alone hit
 * 108.9 ms and the next merge, same code, measured 23.1 ms. Only a fresh
 * measurement is repeated: `--no-run` and `--stall` judge what they were given.
 *
 * A SELF-HOSTED RUNNER DOES NOT MEASURE. Load puts it over budget, a red there is
 * only a warning, and the two measures (4 min each) pushed `gates` past its 25 min
 * and cost two merge groups (23/12/2026).
 */
export function judge({ runnerEnvironment, args, resultPath, measure, overloaded }: {
  /** `RUNNER_ENVIRONMENT` of GitHub Actions; undefined outside of it. */
  runnerEnvironment: string | undefined;
  args: string[];
  resultPath: string;
  measure: () => number;
  overloaded: () => boolean;
}): number {
  const given = args.includes("--no-run") || args.includes("--stall");
  if (runnerEnvironment === "self-hosted" && !given) {
    // No result file, not even an older one: check-perf runs only when it exists.
    rmSync(resultPath, { force: true });
    console.error(
      "check:ink: not measured on a self-hosted runner: a red there is only a warning, " +
        "the budget binds in the PR's ink-budget job (exit 2).",
    );
    return NOT_MEASURED;
  }
  const first = measure();
  if (first !== OVER_BUDGET || given) return first;
  console.log("\ncheck:ink: over budget once, measuring again with the same budget…\n");
  const second = measure();
  if (second === OVER_BUDGET && overloaded()) {
    // No result file: the spec-flow check-perf step that follows runs only when it exists.
    rmSync(resultPath, { force: true });
    console.error(
      `\ncheck:ink: over budget twice, but the runner is oversubscribed (load ${loadavg()[0]?.toFixed(1)} on ` +
        `${cpus().length} cores): the number describes the machine, not the app. Not measured (exit 2).`,
    );
    return NOT_MEASURED;
  }
  return second;
}

if (import.meta.main) {
  process.exit(judge({
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    args: process.argv.slice(2),
    resultPath: RESULT_PATH,
    measure: main,
    overloaded: () => runnerTooLoaded(loadavg()[0] ?? 0, cpus().length),
  }));
}

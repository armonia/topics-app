/**
 * The queues in Rust against the Bun code they replace: heavy commands, the
 * broker of their places, one job at a time per key, the `[slot]` lines, the
 * integration rounds and the late answer of a closed turn. The same question to
 * both, the same answer, errors included.
 *
 *   cargo build --manifest-path native/server-capacity/Cargo.toml
 *   bun test ./native/server-capacity/parity-queues.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as slot from "../../shared/slot-acquired";
import CASES from "../../server/lib/heavy-command.cases.json";
import { heavyLabel, isHeavyCommand } from "../../server/lib/heavy-command";
import { admits, HEAVY_SLOT_DEFAULTS } from "../../server/services/heavy-slot";
import { acquireHeavySlotForCommand, createDefaultHeavySlotBroker } from "../../server/services/heavy-slot-default";
import { DEFAULT_COLLECT_MS, DEFAULT_MAX_BATCH } from "../../server/services/integration-queue";
import type { TurnEndInfo } from "../../server/providers/stop-reason";
import type { ContentBlock } from "../../server/types";
import {
  brokerInBun, commandPlaceInBun, endWords, integrationInBun, lateInBun, serialInBun, startQueuesDriver, waitsPast,
  type BrokerStep, type LateQuestion, type LateStep, type PlaceQuestion, type SerialJob, type World,
} from "./driver-queues";
import type { Question } from "./driver-capacity";

let driver: ReturnType<typeof startQueuesDriver>;
const env = { ...process.env };
beforeAll(() => { driver = startQueuesDriver(); });
afterAll(() => {
  driver?.stop();
  for (const key of ["TOPICS_HEAVY_MAX_WAIT_MS", "BUN_PORT", "PORT"]) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
});

/** What Bun puts on the wire: half a surrogate pair goes out as U+FFFD. */
const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null), (_, v) => (typeof v === "string" ? v.toWellFormed() : v));
async function same(question: Question, expected: unknown): Promise<void> {
  expect(await driver.ask(question), JSON.stringify(question)).toEqual(wire(expected));
}

/** A fixed sequence: a red is the same red at the next run. */
function sequence(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const below = (n: number) => Math.min(n - 1, Math.floor(next() * n));
  const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
  return {
    below, pick,
    number: (lo: number, hi: number, digits = 3) => Number((lo + next() * (hi - lo)).toFixed(digits)),
    chance: (p: number) => next() < p,
    some: <T>(list: readonly T[], p: number): T[] => list.filter(() => next() < p),
    /** Pieces glued together, `n` at most. */
    text: (pieces: readonly string[], n: number) => Array.from({ length: below(n + 1) }, () => pick(pieces)).join(""),
  };
}

test("the constants", () => same({ ask: "constants" }, { HEAVY_SLOT_DEFAULTS, DEFAULT_MAX_BATCH, DEFAULT_COLLECT_MS }));

const QUOTING = [
  "git grep \"cargo test\"",
  "rg 'cargo test' .",
  "git commit -m \"fix cargo test\"",
  "cd app && git grep -n \"bun test\" -- .github | head -20",
  "board-card \"cargo test waits in the line\"",
  "echo \"run bun test later\" > notes.md",
  "x=$(grep -c \"bun test\" package.json)",
  "sed -i \"s/bun test/bun run test/\" README.md",
  "cat > notes.md <<'EOF'\nRun cargo test first.\nEOF",
  "git commit -m \"$(cat <<'EOF'\nfix: cargo test waits\nEOF\n)\"",
  "bash -c \"cargo test\"",
  "ssh host \"cargo test\"",
  "offload \"cargo test\"",
  "node -e \"require('child_process').execSync('bun test')\"",
  "echo \"bun test\" | sh",
  "git rebase -x \"bun test\" main",
  "echo \"$(bun test)\"",
  "bash -c \"$(echo 'bun test')\"",
  "bash <<'EOF'\ncargo test\nEOF",
  "cat > run.sh <<'EOF'\nbun test\nEOF\nbash run.sh",
  "git grep \"x\" && cargo test",
];

test("which commands are heavy, and their label", async () => {
  const r = sequence(1);
  const words = [
    "bun", "bunx", "npm", "pnpm", "yarn", "npx", "run", "test", "tests", "e2e", "build", "typecheck", "type-check", "lint", "knip", "check:deadcode",
    "check:deadcode-prod", "playwright", "install", "codegen", "vitest", "jest", "cypress", "spec-flow", "pytest", "cargo", "+nightly", "tauri", "nextest",
    "clippy", "fmt", "bench", "go", "astro", "vite", "next", "nuxt", "dev", "developer", "tsc", "tsgo", "--lsp", "eslint", "ffmpeg", "chromium.launch",
    "which", "command", "-v", "-c", "ssh", "host", "-exec", "npx", "node", "jc", "s", "send", "/", "$(which ffmpeg)", "pgrep", "chromium", "google-chrome", "chrome-browser", "--headless", "colima", "limactl", "podman", "machine", "start", "status", "ls", "git", "grep", "echo", "cat", "tee", "sed", "bash", "sh", "for", "case", "done", "a=", "timeout", "5s", "x.ts", "é", "ſ", "K", "_",
  ];
  const glue = [" ", " ", " ", " ", "  ", "\t", "\n", ";", "&", "&& ", "|", "(", ")", "`", "'", "\"", ":", "-", ".", "/", "", "\u00a0", "\u0085", "\ufeff", "\u2028", "\u000b", "\u180e", "$(", "$'", "<<EOF\n", "<<'EOF'\n", "\nEOF\n", "<<<", " > ", ">&", "<(", "\\", "#", "{ ", " }"];
  const commands = ["", " ", "\ufeff bun test \u0085", "a".repeat(200), "🙂".repeat(60), `${"x".repeat(79)}🙂y`.replace("🙂y", "é"), "tsc --lsp && tsc", "tsgo\u00a0--lsp"];
  commands.push(...QUOTING, ...CASES.light, ...CASES.replies, ...CASES.heavy);
  for (let i = 0; i < 6000; i++) {
    let text = "";
    for (let n = 1 + r.below(6); n > 0; n--) text += r.pick(words) + r.pick(glue);
    commands.push(text);
  }
  const expected = commands.map((c) => [isHeavyCommand(c), heavyLabel(c)] as const);
  const heavy = expected.filter(([yes]) => yes).length;
  expect(Math.min(heavy, commands.length - heavy)).toBeGreaterThan(1000);
  const got = (await driver.ask({ ask: "commands", commands })) as unknown[];
  expected.forEach((answer, i) => expect(got[i], JSON.stringify(commands[i])).toEqual(answer));
});

test("the `[slot]` lines, printed and read back", async () => {
  const r = sequence(2);
  const runs = ["abc123", "fff000", "0", "deadbeef"];
  let found = 0;
  for (let i = 0; i < 3000; i++) {
    const label = r.pick(["test:unit", "lint", "a b: 3 s in the queue", "é🙂", "", "x (run abc123)"]);
    const [run, pid, group] = [r.pick(runs), String(r.below(99999)), String(r.below(99999))];
    const queuedMs = r.pick([0, 499, 500, 1500, 2500, -700, -1500, 612_400, r.number(0, 1e7, 2), 1e24]);
    const given = r.chance(0.6) ? run : r.chance(0.5) ? "" : undefined;
    const lines = [
      slot.slotWaitingLine(label), slot.slotAcquiredLine(label, queuedMs, r.pick(runs)), slot.slotAcquiredLine(label, queuedMs),
      slot.slotQueuedAgainLine(label, r.pick(runs), pid, group), "noise 🙂", "[slot] waiting", " [slot] waiting x", "[slot] acquired x: ٣ s in the queue", "\r", "",
    ];
    const text = Array.from({ length: r.below(6) }, () => r.pick(lines)).join(r.pick(["\n", "\n", " ", "\r\n"]));
    const expected = {
      waiting: slot.slotWaitingLine(label), acquired: slot.slotAcquiredLine(label, queuedMs, given), again: slot.slotQueuedAgainLine(label, given ?? "", pid, group),
      hasWaiting: slot.hasSlotWaiting(text), queued: slot.parseSlotAcquired(text), run: slot.parseSlotRun(text),
      queuedAgain: slot.findSlotQueuedAgain(text, given ?? ""), reacquired: slot.findSlotReacquired(text, given ?? ""),
    };
    if (expected.queuedAgain) found += 1;
    await same({ ask: "slotLines", label, queuedMs, run: given, pid, group, text }, expected);
  }
  expect(found).toBeGreaterThan(50);
});

describe("the places of heavy commands", () => {
  test("the verdict on one more command", async () => {
    const r = sequence(3);
    for (let i = 0; i < 2000; i++) {
      const config = r.chance(0.5) ? {} : { maxSlots: r.below(5), memFloorGB: r.number(0, 10, 1), checkCostGB: r.number(0, 6, 2), criticalMemGB: r.number(0, 3, 2), cpuCeilingPct: r.below(100) };
      const [held, warming] = [r.below(6), r.below(6)];
      const mem = r.chance(0.1) ? null : r.chance(0.3) ? r.pick([0, 0.25, 0.75, 1.25, 1.45, 1.5, 2.35, 5.5, 5.95, 5.75, 6, 9.5]) : r.number(-1, 40, r.pick([0, 1, 2, 5]));
      const cpu = r.chance(0.1) ? null : r.pick([0, 84.5, 85, 85.4, 85.5, 86.5, 99.49, 100, r.number(0, 130, 2)]);
      await same({ ask: "admits", held, warming, mem, cpu, config }, admits(held, { availableMemGB: mem, cpuPct: cpu }, { ...HEAVY_SLOT_DEFAULTS, ...config }, warming));
    }
  });

  test("whole days of requests, renewals, releases, deaths and pressure", async () => {
    const r = sequence(4);
    const states = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const config = r.chance(0.3) ? {} : { maxSlots: 1 + r.below(3), ...(r.chance(0.3) ? { warmupMs: 0, maxRunMs: 200_000 } : {}) };
      const steps: BrokerStep[] = [{ do: "machine", mem: 30, cpu: 10 }];
      let asked = 0;
      for (let n = 0; n < 40; n++) {
        const known = asked && r.chance(0.85) ? { of: r.below(asked) } : { id: r.pick(["mine", "other"]) };
        const what = r.below(10);
        if (what < 5) {
          steps.push({ do: "request", label: `c${n}`, ...(r.chance(0.5) ? { pid: 1 + r.below(6) } : {}), ...(r.chance(0.5) ? known : {}) });
          asked += 1;
        } else if (what < 6) steps.push({ do: "renew", ...known });
        else if (what < 8) steps.push({ do: "release", ...known });
        else if (what < 9) {
          steps.push({
            do: "machine", ms: r.pick([0, 1, 400, 44_999, 45_001, 90_000, 90_001, 3_600_001]), mem: r.pick([null, 0.8, 3, 9, 20, 40]),
            cpu: r.pick([null, 5, 50, 95]), dead: r.some([1, 2, 3, 4, 5, 6], 0.2),
          });
        } else steps.push({ do: "status" });
      }
      steps.push({ do: "status" });
      const question = { now: 1_767_000_000_000 + r.below(1e9), config, steps };
      const expected = brokerInBun(question);
      for (const answer of expected) if (answer && typeof answer === "object" && "state" in answer) states.add(answer.state === "waiting" ? answer.reason.replace(/[\d.]+/g, "n") : "granted");
      await same({ ask: "broker", ...question }, expected);
    }
    expect([...states].sort()).toEqual([
      "cpu busy (n%)", "granted", "memory critical (n GB available)", "memory for n checks already taken (n GB available)", "memory low (n GB available)",
      "n ahead in line (cpu busy (n%))", "n ahead in line (memory critical (n GB available))",
      "n ahead in line (memory for n checks already taken (n GB available))", "n ahead in line (memory low (n GB available))",
      "n ahead in line (n heavy commands already running)", "n heavy commands already running",
    ]);
  });

  test("a process that is there, one that is not, and a number no system can have", async () => {
    const gone = Bun.spawn([process.execPath, "--version"], { stdout: "ignore" });
    await gone.exited;
    const pids = [process.pid, process.ppid, gone.pid, 99_999_999, 2 ** 31, 2 ** 40];
    const broker = createDefaultHeavySlotBroker();
    for (const pid of pids) broker.request({ label: "x", pid });
    const { held, waiting } = broker.status();
    const alive = [...held, ...waiting].map((x) => x.pid!).sort((a, b) => a - b);
    expect(alive).toContain(process.pid);
    await same({ ask: "alive", pids }, alive);
  });

  test("how long a command waits, from any text in the environment", async () => {
    for (const raw of [undefined, "", " ", "0", "-0", "-1", "1", "1.9", "0.5", " 1500 ", "1500.9", "10m", "0x10", "1e3", "Infinity", "NaN", "\ufeff7", "+8", "1_000", "600000"]) {
      const ms = (await driver.ask({ ask: "maxWait", raw })) as number;
      // Under the limit Bun asks again, at the limit it leaves the line; at zero it never asks.
      expect(await waitsPast(raw, ms), `${raw}: ${ms}`).toBe(false);
      if (ms > 0) expect(await waitsPast(raw, ms - 1), `${raw}: ${ms} - 1`).toBe(true);
    }
  });

  test("a place for a command: granted, refused, no server, stopped at every moment", async () => {
    for (const raw of [undefined, "0", "5000"]) {
      for (const base of ["http://server.test", null, "", "throw"]) {
        for (const stop of ["never", "before", "base", "wait"] as const) {
          for (const grants of [true, false]) {
            // With no server nobody is left waiting: that stop has nothing to stop.
            if (stop === "wait" && (raw === "0" || !base || base === "throw")) continue;
            const question: PlaceQuestion = { raw, base, grants, stop, label: "bun test" };
            await same({ ask: "commandPlace", ...question }, await commandPlaceInBun(question));
          }
        }
      }
    }
  });

  test("the server is looked for until it is found, then kept, on the port of the environment", async () => {
    const real = globalThis.fetch;
    process.env.TOPICS_HEAVY_MAX_WAIT_MS = "1000";
    process.env.BUN_PORT = "";
    process.env.PORT = "4567";
    let up = false;
    const looked: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return Response.json({});
      looked.push(url);
      if (!up || !url.startsWith("http:")) throw new Error("refused");
      return Response.json({});
    }) as unknown as typeof fetch;
    try {
      const times = async () => {
        looked.length = 0;
        for (let i = 0; i < 3; i++) await acquireHeavySlotForCommand({ label: "tsc" });
        const port = new URL(looked[0]!).port;
        return [looked.filter((url) => url.startsWith("http:")).length, port];
      };
      await same({ ask: "baseKept", base: null, bunPort: "", port: "4567", times: 3 }, await times());
      up = true;
      await same({ ask: "baseKept", base: "http://127.0.0.1:4567", bunPort: "", port: "4567", times: 3 }, await times());
    } finally { globalThis.fetch = real; }
  });
});

test("one job at a time per key, whatever fails and whatever is asked from inside", async () => {
  const r = sequence(5);
  for (let i = 0; i < 300; i++) {
    let name = 0;
    const rounds = Array.from({ length: 1 + r.below(3) }, () => Array.from({ length: r.below(9) }, (): SerialJob => ({
      key: r.pick(["a", "b", "c"]), name: `${name++}`, turns: r.below(6), fails: r.chance(0.3),
      // Asked on the job's own key: across keys the two runtimes may interleave.
      nested: [],
    })).map((job) => ({ ...job, nested: r.chance(0.3) ? [{ key: job.key, name: `${job.name}n` }] : [] })));
    const bun = await serialInBun({ rounds });
    const rust = (await driver.ask({ ask: "serial", rounds })) as typeof bun;
    expect(rust.rounds, JSON.stringify(rounds)).toEqual(wire(bun.rounds) as typeof bun.rounds);
    for (const key of ["a", "b", "c"]) {
      const of = (log: string[][]) => log.filter((line) => line[1] === key);
      expect(of(rust.log), JSON.stringify(rounds)).toEqual(of(bun.log));
    }
  }
});

test("the integration rounds: every verdict, every refusal, every error", async () => {
  const r = sequence(6);
  const cards = ["aaaaaaaaaa", "b", "card-c-long", "d", "e", "f", "g", "h🙂🙂🙂🙂"];
  const seen = new Map<string, number>();
  const byId = <T>(p: number, value: () => T) => Object.fromEntries(r.some(cards, p).map((id) => [id, value()]));
  for (let i = 0; i < 1200; i++) {
    const errors = r.chance(0.3);
    const script = () => {
      const verdict = r.pick(["unmeasured", "unmeasured", "fail", "pass", "empty"] as const);
      return {
        ...(r.chance(0.2) ? { throws: "git died" } : {}), verdict,
        ...(r.chance(0.4) ? { why: r.pick(["", "GitHub non risponde", "rosso\nlungo"]) } : {}),
        ...(r.chance(0.4) ? { fault: r.pick(["", "push: killed"]) } : {}),
        ...(r.chance(0.3) ? { commit: r.pick([null, "", "abc"]) } : {}),
        ...(r.chance(0.15) ? { measured: [] } : {}),
      };
    };
    const world: World = {
      ...(r.chance(0.5) ? { landed: true } : {}), ...(r.chance(0.5) ? { maxBatch: r.below(5) } : {}),
      solo: r.some(cards, 0.1), bad: r.some(cards, r.pick([0, 0.2, 0.4])), conflicting: r.some(cards, r.pick([0, 0, 0.2])),
      badTogether: r.chance(0.3) ? r.some(cards, 0.3) : [], merged: r.some(cards, 0.08), direct: r.some(cards, 0.08),
      wantedFor: byId(0.15, () => r.below(4)),
      during: r.chance(0.4) ? { [r.below(3)]: r.some(cards, 0.4) } : {}, onLand: r.chance(0.3) ? { [r.pick(cards)]: [r.pick(["late", r.pick(cards)])] } : {},
      measures: Object.fromEntries(r.some(["0", "1", "2", "3"], r.pick([0, 0.4, 0.9])).map((n) => [n, script()])),
      ...(r.chance(0.6) ? { givesUp: true } : {}), abandons: r.chance(0.6),
      ...(r.chance(0.7) ? { bisect: r.chance(0.2) ? { throws: "no commit" } : { answer: r.chance(0.2) ? null : { guilty: r.chance(0.8) ? r.some(cards, 0.3) : ["stranger"], why: byId(0.3, () => "its own red") } } } : {}),
      ...(errors ? {
        landFails: r.some(cards, 0.2), bounceFails: r.some(cards, 0.2), mergedFails: r.some(cards, 0.2), directFails: r.some(cards, 0.2),
        soloFails: r.some(cards, 0.04), giveUpFails: r.some(cards, 0.3), abandonFails: r.some(cards, 0.3), wantedFailsAt: byId(0.08, () => r.below(3)),
      } : {}),
    };
    // The board's own machinery broken for days: only this closes a mark.
    const broken = r.chance(0.15);
    if (broken) {
      Object.assign(world, { landed: true, abandons: r.chance(0.8), wantedFor: {}, conflicting: [], merged: [], direct: [] });
      world.measures = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [n, { verdict: "unmeasured", fault: "push: killed" }]));
    }
    // A card asked again as it lands would go round for ever.
    for (const [id, next] of Object.entries(world.onLand!)) if (next.includes(id) || cards.includes(next[0]!)) world.wantedFor![next[0]!] ??= 3;
    // The same cards round after round: that is how the counters of the unmeasured ones grow.
    const again = r.some(cards, 0.5);
    const rounds = Array.from({ length: broken ? 4 : 1 + r.below(4) }, () => (broken || r.chance(0.6) ? again : r.some(cards, 0.5)));
    const expected = await integrationInBun({ world, rounds });
    for (const event of expected as string[][]) seen.set(event[0]!, (seen.get(event[0]!) ?? 0) + 1);
    await same({ ask: "integration", world, rounds }, expected);
  }
  for (const what of ["measure", "land", "bounce", "note", "green", "giveUp", "abandon", "dropped", "bisect", "log", "crashed"]) {
    expect(seen.get(what) ?? 0, what).toBeGreaterThan(20);
  }
  // Each round waits for a timer, 15 ms on Windows.
}, 180_000);

test("the late answer of a closed turn: every end, every error, every row", async () => {
  const r = sequence(7);
  const pieces = ["The answer.", " ", "First. ", "Second. ", "\n\n", "è 🙂", "\ufeff", "\u0085", "x"];
  const ends: TurnEndInfo[] = [
    { end: "end_turn" }, { end: "error" }, { end: "max_tokens" }, { end: "refusal", detail: " no " }, { end: "refusal" }, { end: "cancelled" },
    ...(["user", "stall", "superseded", "wall-clock", "watchdog", "server-shutdown", "session-reset", "turn-in-flight"] as const).map((cause) => ({ end: "cancelled" as const, cause })),
    ...(["rate-limit", "api-unavailable", "broker-died", "provider-error", "process-died", "tool-budget"] as const).map((cause) => ({ end: "error" as const, cause, detail: "Request timed out" })),
  ] as TurnEndInfo[];
  const errors = ["", "boom", "⚠️ \u00a0boom", "⚠️⚠️ x", "⚠ plain", "ABORTED", "PROCESS_DIED: 1", "prompt is too long", "429 rate_limit_error", "wall-clock cap", "SESSION_RESET"];
  const seen = new Map<string, number>();
  const block = (): ContentBlock => r.pick([
    { kind: "text", text: r.text(pieces, 3) }, { kind: "tool", toolCall: { id: "t1", name: "Bash", status: "success", n: 1.5 } }, { kind: "thinking", text: "hm" },
    { kind: "error", text: "timeout" }, { kind: "woken", source: r.pick(["command", "cron"]) },
  ]) as unknown as ContentBlock;
  const blocks = () => Array.from({ length: r.below(5) }, block);
  const end = (known: string): LateStep["message"] => ({
    ...(r.chance(0.7) ? { result: r.pick([known, r.text(pieces, 3), `${known}${r.text(pieces, 2)}`]) } : {}),
    ...(r.chance(0.7) ? { turnEnd: r.pick(ends) } : {}),
  });
  for (let i = 0; i < 4000; i++) {
    const written = blocks();
    const content = r.chance(0.7) ? written.map((b) => (b.kind === "text" ? b.text : "")).join("") : r.text(pieces, 3);
    let late = "";
    const steps: LateStep[] = [];
    for (let n = 1 + r.below(8); n > 0; n--) {
      const known = r.chance(0.5) ? late : content;
      const step = r.pick<() => LateStep>([
        () => ({ on: "text", text: r.text(pieces, 2) }), () => ({ on: "text", text: r.pick(pieces) }), () => ({ on: "thinking", text: r.text(pieces, 2) }),
        () => ({ on: "done", ...(r.chance(0.85) ? { message: end(known) } : {}) }), () => ({ on: "aborted", ...(r.chance(0.85) ? { message: end(known) } : {}) }),
        () => ({ on: "error", text: r.pick(errors) }), () => ({ on: "heard", text: r.pick(["onToolResult", "onDone", "onError", "onAborted"]) }), () => ({ on: "dropped", text: "onUsage" }),
      ])();
      // The guard says it was heard before every callback it keeps.
      if (step.on === "text" || step.on === "thinking") steps.push({ on: "heard", text: "onTextDelta" });
      if (step.on === "text") late += step.text;
      steps.push(step);
    }
    const question: LateQuestion = {
      row: r.chance(0.08) ? null : r.chance(0.08) ? "throw" : r.chance(0.05) ? {} : { content, thinking: r.text(pieces, 1), blocks: written },
      live: { content: r.text(pieces, 2), thinking: "", blocks: blocks() },
      closed: r.chance(0.93), direct: r.chance(0.5), saveEvery: 1 + r.below(4), now: 1_767_000_000_000 + r.below(1e9), steps,
      ...(r.chance(0.7) ? { topicId: "t" } : {}), ...(r.chance(0.4) ? { saveFailsAt: 1 + r.below(3) } : {}),
    };
    const expected = lateInBun(question);
    for (const event of expected.events as string[][]) seen.set(event[0]!, (seen.get(event[0]!) ?? 0) + 1);
    for (const b of expected.blocks) if (b.kind === "error" && (b as { cause?: string }).cause) seen.set("cause", (seen.get("cause") ?? 0) + 1);
    await same({ ask: "late", ...question, ...endWords(steps) }, expected);
  }
  for (const what of ["broadcast", "save", "open", "close", "bytes", "warn", "threw", "cause"]) expect(seen.get(what) ?? 0, what).toBeGreaterThan(100);
});

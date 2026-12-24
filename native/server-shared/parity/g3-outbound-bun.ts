/**
 * Runs Bun's `outbound-gate.ts` with the three modules it imports replaced by
 * scripted fakes, the same script the Rust fake reads. A process of its own, so
 * the replacement cannot leak into other parity tests.
 *
 * Reads the scenarios as JSON on stdin, writes their answers on stdout.
 */
import { plugin } from "bun";

type Step = Record<string, any>;
let step: Step = {};
let trace: unknown[] = [];
let ticks = 0;

class AskWaitError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const fakes: Record<string, Record<string, unknown>> = {
  "ask-user-bridge": {
    AskWaitError,
    beginAsk: () => trace.push(["begin"]),
    cancelAsk: (_: string, reason: string) => trace.push(["cancel", reason]),
    waitForAnswer: async (_: string, opts: { toolCallId?: string }) => {
      trace.push(["wait", opts.toolCallId ?? null]);
      const w = step.wait ?? {};
      if (w.code) throw new AskWaitError(w.code, w.message ?? "");
      return w.answers ?? {};
    },
  },
  "board-ask-routing": {
    routeAskToTaskThread: (_: unknown, args: { questions: unknown[] }) => {
      trace.push(["route", args.questions[0]]);
      if (step.routeThrows) throw new Error("thread");
      return step.routed ?? null;
    },
    closeRoutedAsk: (_: unknown, askId: string, line: string) => trace.push(["close", askId, line]),
  },
  "agent-census": {
    boardTaskForSession: () => {
      if (step.cardThrows) throw new Error("db");
      return step.card ? { taskId: step.card } : null;
    },
  },
};

plugin({
  name: "fakes",
  setup(build) {
    build.onLoad({ filter: /(ask-user-bridge|board-ask-routing|agent-census)\.ts$/ }, (args) => {
      const name = args.path.match(/(ask-user-bridge|board-ask-routing|agent-census)\.ts$/)![1]!;
      return { exports: fakes[name]!, loader: "object" };
    });
  },
});

const gate = await import("../../../server/lib/outbound-gate");

// The wait for the tool row reads `Date.now()` and sleeps: both run on a fake clock.
const realNow = Date.now;
Date.now = () => ticks;
globalThis.setTimeout = ((fn: () => void, ms: number) => { ticks += ms; queueMicrotask(fn); return 0; }) as never;

const scenarios = JSON.parse(await Bun.stdin.text()) as Step[][];
const out: unknown[] = [];
for (const steps of scenarios) {
  gate._resetOutboundHolds();
  const tokens: string[] = [];
  const answers: unknown[] = [];
  for (const current of steps) {
    step = current;
    trace = [];
    ticks = 0;
    if (typeof step.holdOf === "string") {
      answers.push(gate.outboundHoldOfSession(step.holdOf, step.now ?? 0));
      tokens.push("");
      continue;
    }
    const request = { ...step.request };
    if (typeof request.hold === "string" && request.hold.startsWith("@")) request.hold = tokens[Number(request.hold.slice(1))];
    const rows = [...(step.rows ?? [])];
    let outcome: any;
    try {
      outcome = await gate.confirmOutbound({
        db: {} as never,
        comment: () => null,
        deliver: () => true,
        lastToolRow: () => (rows.length > 1 ? rows.shift() : rows[0]) ?? null,
        paint: (args) => {
          trace.push(["paint", args.toolCallId, args.schema, args.rowId ?? null]);
          if (step.paintThrows) throw new Error("paint failed");
        },
        unattended: () => !!step.unattended,
        now: () => step.now ?? 0,
      }, request);
    } catch (err) {
      outcome = { threw: (err as Error).message };
    }
    tokens.push(outcome.hold ?? "");
    if (outcome.hold) outcome = { ...outcome, hold: "TOKEN" };
    answers.push({ outcome, trace });
  }
  out.push(answers);
}
Date.now = realNow;
process.stdout.write(JSON.stringify(out));

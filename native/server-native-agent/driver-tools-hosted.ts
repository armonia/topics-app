/** Runs `hosted-calls.ts` against a scripted turn host, for `parity-tools.test.ts`. Cases on stdin, answers on stdout. */
import { mock } from "bun:test";

const N = "../../server/providers/native";
let script: any;
let specs: unknown[] = [];

mock.module(`${N}/detached-turn`, () => ({
  runDetachedTurn: async (spec: unknown, handler: any, extra: { onUsage: (u: unknown) => void }) => {
    specs.push(JSON.parse(JSON.stringify(spec)));
    for (const [name, ...args] of script.events) {
      if (name === "usage") extra.onUsage(args[0]);
      else handler[name]?.(...args);
    }
    if (script.hang) await new Promise(() => {});
    return { terminal: script.terminal ? { e: script.terminal } : null, turnEnd: script.turnEnd };
  },
  detachedTurnEnd: (result: { turnEnd: unknown }) => result.turnEnd,
}));
mock.module("../../server/providers/claude-code", () => ({ topicsAppBaseUrl: () => "http://127.0.0.1:1" }));
mock.module("../../scripts/lib/state/daemon-state", () => ({ topicsHome: () => "/topics-home" }));

const { runHostedCompletion, pingFromHost } = await import(`${N}/hosted-calls`);

const out: unknown[] = [];
for (const c of JSON.parse(await Bun.stdin.text())) {
  script = c.script;
  specs = [];
  const rounds: unknown[] = [];
  let outcome: unknown;
  try {
    if (c.op === "complete") {
      const deadline = c.deadlineMs ? new AbortController() : undefined;
      if (deadline) setTimeout(() => deadline.abort("aborted"), c.deadlineMs);
      outcome = { ok: await runHostedCompletion({ ...c.ask, signal: deadline?.signal }, (u: unknown) => rounds.push(u)) };
    } else {
      const { tools, workspace, ...request } = c.ask;
      outcome = { ok: await pingFromHost({ ...request, ...(tools ? { tools: () => tools } : {}) }, workspace) };
    }
  } catch (err) {
    outcome = err === "aborted" ? { aborted: true } : { error: (err as Error).message, timeout: (err as Error).name === "TimeoutError" };
  }
  out.push(JSON.parse(JSON.stringify({ specs, outcome, rounds })));
}
process.stdout.write(`\n${JSON.stringify(out)}\n`);
process.exit(0);

/**
 * The harness of the turn host contracts: the binary under test and one pool
 * process with an empty HOME of its own (`turn-host-contract.test.ts`,
 * `turn-host-guards-contract.test.ts`, `turn-host-heavy-contract.test.ts`).
 */
import type { FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { installFakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { forwardHostLog } from "./detached-turn";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CHOSEN: string[] | null = process.env.TOPICS_TURN_HOST_CMD ? JSON.parse(process.env.TOPICS_TURN_HOST_CMD) : null;

/** The pool contract's host: the Bun one unless `TOPICS_TURN_HOST_CMD` names another. */
export const HOST_CMD: string[] = CHOSEN ?? ["bun", resolve(import.meta.dir, "turn-host.ts"), "--pool"];

/** The host of the cases only the Rust executable has: its release build unless `TOPICS_TURN_HOST_CMD` names another. */
export const RUST_HOST_CMD: string[] = CHOSEN ?? [resolve(import.meta.dir, "../../../native/turn-host/target/release/turn-host"), "--pool"];

/** True when the pool contract runs against the Bun host: the Rust-only cases are skipped. */
export const ON_BUN_HOST = HOST_CMD.some((a) => a.endsWith("turn-host.ts"));

export function startHost(opts: { cmd?: string[]; fakeApi?: FakeAnthropic; env?: Record<string, string>; prepare?: (home: string) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), "turn-host-contract-"));
  if (opts.fakeApi) installFakeAnthropic(home, opts.fakeApi.baseUrl);
  opts.prepare?.(home);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(ANTHROPIC_|CLAUDE_|TOPICS_HOME$)/.test(k)) env[k] = v;
  }
  const child = Bun.spawn(opts.cmd ?? HOST_CMD, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: { ...env, TOPICS_CREDENTIALS_KEYCHAIN: "0", ...opts.env, HOME: home } });
  const lines: string[] = [];
  /** What the host logged, as the server files it (`forwardHostLog`): `[native]` lines go to its log, the rest to the error one. */
  const logged = { out: [] as string[], err: [] as string[] };
  (async () => {
    const forward = forwardHostLog("host", { out: (l) => logged.out.push(l), err: (l) => logged.err.push(l) });
    for await (const chunk of child.stderr) forward(chunk);
  })();
  const waiters: Array<() => void> = [];
  (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf("\n")) !== -1) { lines.push(pending.slice(0, nl)); pending = pending.slice(nl + 1); }
      for (const w of waiters.splice(0)) w();
    }
    for (const w of waiters.splice(0)) w();
  })();
  const send = (line: string) => { child.stdin.write(line + "\n"); child.stdin.flush(); };
  const until = async (pred: () => boolean, ms = 20_000) => {
    const stop = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > stop) throw new Error(`timeout; lines so far: ${lines.join(" | ").slice(0, 600)}`);
      await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 100); });
    }
  };
  const of = (id: string) => lines.filter((l) => l.startsWith(`${id}\t`)).map((l) => l.slice(id.length + 1));
  return { child, home, lines, logged, send, until, of, close: () => child.stdin.end() };
}

export const events = (payloads: string[]) => payloads.filter((p) => !p.startsWith("\x01")).map((p) => JSON.parse(p) as Record<string, unknown>);

/**
 * One turn in a process of its own, as a broker with no pool starts it
 * (protocol 4, or `TOPICS_NATIVE_HOST_POOL=0`): the same command without
 * `--pool`, the spec as one untagged stdin line, controls after it, the journal
 * untagged on stdout, exit 0 when the turn is over.
 */
export function startSingle(opts: { fakeApi?: FakeAnthropic; prepare?: (home: string) => void } = {}) {
  const h = startHost({ ...opts, cmd: HOST_CMD.filter((a) => a !== "--pool") });
  return { ...h, journal: () => events(h.lines.filter((l) => l.trim())) };
}

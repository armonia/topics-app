/**
 * The harness of the turn host contracts: the binary under test and one pool
 * process with an empty HOME of its own (`turn-host-contract.test.ts`,
 * `turn-host-guards-contract.test.ts`).
 */
import type { FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { installFakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const HOST_CMD: string[] = process.env.TOPICS_TURN_HOST_CMD
  ? JSON.parse(process.env.TOPICS_TURN_HOST_CMD)
  : [resolve(import.meta.dir, "../../../native/turn-host/target/release/turn-host"), "--pool"];

export function startHost(opts: { fakeApi?: FakeAnthropic; env?: Record<string, string>; prepare?: (home: string) => void } = {}) {
  const home = mkdtempSync(join(tmpdir(), "turn-host-contract-"));
  if (opts.fakeApi) installFakeAnthropic(home, opts.fakeApi.baseUrl);
  opts.prepare?.(home);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(ANTHROPIC_|CLAUDE_|TOPICS_HOME$)/.test(k)) env[k] = v;
  }
  const child = Bun.spawn(HOST_CMD, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...env, TOPICS_CREDENTIALS_KEYCHAIN: "0", ...opts.env, HOME: home } });
  const lines: string[] = [];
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
  return { child, home, lines, send, until, of, close: () => child.stdin.end() };
}

export const events = (payloads: string[]) => payloads.filter((p) => !p.startsWith("\x01")).map((p) => JSON.parse(p) as Record<string, unknown>);

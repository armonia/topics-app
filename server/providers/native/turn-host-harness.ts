/**
 * The harness of the turn host contracts: the binary under test and one pool
 * process with an empty HOME of its own (`turn-host-contract.test.ts`,
 * `turn-host-guards-contract.test.ts`, `turn-host-heavy-contract.test.ts`).
 */
import type { FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { installFakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { forwardHostLog } from "./detached-turn";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The host under contract: the release build, unless `TOPICS_TURN_HOST_CMD` (a JSON array) names another. */
export const HOST_CMD: string[] = process.env.TOPICS_TURN_HOST_CMD
  ? JSON.parse(process.env.TOPICS_TURN_HOST_CMD)
  : [resolve(import.meta.dir, "../../../native/turn-host/target/release/turn-host"), "--pool"];

/**
 * A fresh checkout has no binary (the scheduled review runs the touched tests in one):
 * it is built here, once. That review also swaps HOME for an empty folder, where
 * rustup finds no toolchain: the account's own folders are named from the password
 * database, which does not read HOME.
 */
async function buildMissingHost(): Promise<void> {
  if (process.env.TOPICS_TURN_HOST_CMD || process.platform === "win32" || existsSync(HOST_CMD[0]!)) return;
  const account = Bun.spawn(["/bin/sh", "-c", 'eval "echo ~$(id -un)"'], { stdout: "pipe", timeout: 10_000 });
  const home = (await new Response(account.stdout).text()).trim();
  const build = Bun.spawn(["/bin/bash", resolve(import.meta.dir, "../../../scripts/ensure-turn-host.sh")], {
    env: { ...process.env, CARGO_HOME: process.env.CARGO_HOME ?? join(home, ".cargo"), RUSTUP_HOME: process.env.RUSTUP_HOME ?? join(home, ".rustup") },
    stdout: "pipe", stderr: "pipe", timeout: 10 * 60_000,
  });
  const [out, err, code] = await Promise.all([new Response(build.stdout).text(), new Response(build.stderr).text(), build.exited]);
  if (code !== 0) throw new Error(`turn host not built:\n${out}${err}`);
}
await buildMissingHost();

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
 * (protocol 4, or `TOPICS_TURN_HOST_POOL=0`): the same command without
 * `--pool`, the spec as one untagged stdin line, controls after it, the journal
 * untagged on stdout, exit 0 when the turn is over.
 */
export function startSingle(opts: { fakeApi?: FakeAnthropic; prepare?: (home: string) => void } = {}) {
  const h = startHost({ ...opts, cmd: HOST_CMD.filter((a) => a !== "--pool") });
  return { ...h, journal: () => events(h.lines.filter((l) => l.trim())) };
}

/** A turn that needs no network: with no credential the host answers `error`, then `end`. */
export function spec(key: string): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-4-5",
    history: [{ role: "user", content: "hi" }], tools: [], mcpTools: [],
    workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" },
  });
}

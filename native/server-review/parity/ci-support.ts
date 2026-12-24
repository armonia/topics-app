/**
 * What `ci.test.ts` needs to run the Bun code and its Rust translation on the
 * same inputs: the driver client, the normalization of the answers, the record
 * of the port calls Bun makes and their replay to Rust, and the fake `gh`/`git`.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const crate = join(import.meta.dir, "..");

export function driverBinary(): string {
  const binary = join(process.env.CARGO_TARGET_DIR ?? join(crate, "target"), "debug", process.platform === "win32" ? "driver_ci.exe" : "driver_ci");
  if (!existsSync(binary)) {
    const built = spawnSync("cargo", ["build", "--no-default-features", "--features", "ci", "--bin", "driver_ci"], { cwd: crate, stdio: "inherit" });
    if (built.status !== 0) throw new Error(`cargo build of driver_ci exited ${built.status}`);
  }
  return binary;
}

// ── the driver ──────────────────────────────────────────────────────────────

export type Answer = { ok?: unknown; error?: string; stop?: boolean; advance?: number };
export type Remote = { ask(method: string, args: unknown[]): Promise<Answer>; event?(name: string, args: unknown[]): void };

export function startDriver(env: Record<string, string | undefined>) {
  const child = Bun.spawn([driverBinary()], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env });
  let next = 0;
  let stderr = "";
  const calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const hosts = new Map<number, Remote>();
  const send = (message: unknown) => { child.stdin.write(`${JSON.stringify(message)}\n`); child.stdin.flush(); };
  const handle = async (message: any) => {
    if (message.ask !== undefined) {
      let answer: Answer;
      try { answer = await hosts.get(message.host)!.ask(message.method, message.args); }
      catch (e) { answer = { error: `test host: ${e instanceof Error ? e.message : String(e)}` }; }
      send({ answer: message.ask, ...answer });
    } else if (message.event !== undefined) {
      hosts.get(message.host)?.event?.(message.event, message.args);
    } else {
      const waiting = calls.get(message.id);
      calls.delete(message.id);
      hosts.delete(message.id);
      if (message.error !== undefined) waiting?.reject(new Error(message.error));
      else waiting?.resolve(message.ok);
    }
  };
  void (async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines) void handle(JSON.parse(line));
    }
    for (const waiting of calls.values()) waiting.reject(new Error(`driver exited: ${stderr.slice(-2000)}`));
  })();
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-20_000);
  })();
  return {
    call<T = any>(call: string, args: Record<string, unknown>, host?: Remote): Promise<T> {
      const id = ++next;
      if (host) hosts.set(id, host);
      return new Promise<T>((resolve, reject) => {
        calls.set(id, { resolve: resolve as (v: unknown) => void, reject });
        send({ id, call, args: host ? { ...args, host: id } : args });
      });
    },
    stop: () => { child.stdin.end(); child.kill(); },
  };
}

export type Driver = ReturnType<typeof startDriver>;

// ── comparison ──────────────────────────────────────────────────────────────

/**
 * JSON as both sides would write it. Two differences are of the driver or of the
 * parsers and are erased: Rust lists `steps: []` where GitHub sent none, and the
 * words of the JSON parser inside `unreadable answer (...)` are its own. The
 * answers written by the code itself (`no "jobs" array`, `not a count`, `no
 * pull request URL`) stay.
 */
export function normalize(value: unknown): any {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value), (key, v) => {
    if (key === "steps" && Array.isArray(v) && v.length === 0) return undefined;
    if (typeof v === "string") return v.replace(/unreadable answer \((?!no "|not a count|no pull request)[^\n]*\)/g, "unreadable answer (<parser>)");
    return v;
  });
}

export const same = (a: unknown, b: unknown) => Bun.deepEquals(normalize(a), normalize(b));

export type Mismatch = { label: string; input: unknown; ts: unknown; rust: unknown };

/** Comparisons of one block: how many ran and which differed. */
export class Tally {
  count = 0;
  failed = 0;
  readonly first = new Map<string, Mismatch>();
  check(label: string, input: unknown, ts: unknown, rust: unknown) {
    this.count += 1;
    if (same(ts, rust)) return;
    this.failed += 1;
    // One example per label, the smallest input seen.
    const kept = this.first.get(label);
    if (!kept || JSON.stringify(input ?? null).length < JSON.stringify(kept.input ?? null).length) {
      this.first.set(label, { label, input, ts: normalize(ts), rust: normalize(rust) });
    }
  }
  report() {
    return { failed: this.failed, examples: [...this.first.values()] };
  }
}

export const clean = { failed: 0, examples: [] as Mismatch[] };

// ── record of Bun, replay to Rust ───────────────────────────────────────────

export type Entry = { method: string; args: unknown[]; answer?: Answer; used?: boolean };

const trimmed = (args: unknown[]) => {
  const out = [...args];
  while (out.length && out[out.length - 1] == null) out.pop();
  return out;
};

const PORT_METHODS = [
  "ownCommits", "branch", "repo", "push", "remoteHead", "inReflog", "contains", "openPullRequest", "draftPullRequest",
  "closePullRequest", "carryScreenshotLabel", "setPullRequestTitle", "markReady", "enableAutoMerge", "disableAutoMerge",
  "pullRequestState", "deleteRemoteBranch", "runs", "jobs", "mergeState", "rerun", "openPullRequests", "branchRuns",
  "cancelRuns", "failedLog",
] as const;

const RECORDING = Symbol.for("parity.recording");
export const isRecording = (port: unknown) => !!(port as any)?.[RECORDING];

export function recorder(hooks: { now?: () => number; stopping?: () => boolean } = {}) {
  const log: Entry[] = [];
  let wasStopping = false;
  const record = async (method: string, args: unknown[], run: () => Promise<any>, answerOf: (got: any) => Answer) => {
    const entry: Entry = { method, args: JSON.parse(JSON.stringify(trimmed(args))) };
    log.push(entry);
    const before = hooks.now?.() ?? 0;
    const got = await run();
    entry.answer = JSON.parse(JSON.stringify(answerOf(got))) as Answer;
    const advance = (hooks.now?.() ?? 0) - before;
    if (advance) entry.answer.advance = advance;
    if (!wasStopping && hooks.stopping?.()) { wasStopping = true; entry.answer.stop = true; }
    return got;
  };
  const got = (g: any): Answer => (g.ok ? { ok: g.value ?? null } : { error: g.error });
  const port = (inner: any) => {
    const fallback: Record<string, (...a: any[]) => Promise<any>> = {
      carryScreenshotLabel: async () => ({ ok: true, value: "none" }),
      failedLog: async () => ({ ok: false, error: "no log" }),
      cancelRuns: (repo: string, ids: number[]) => Promise.all(ids.map((id) => inner.cancelRun(repo, id))),
    };
    const out: Record<string | symbol, unknown> = { [RECORDING]: true };
    for (const method of PORT_METHODS) {
      out[method] = (...args: unknown[]) => record(method, args,
        () => (inner[method] ? inner[method](...args) : fallback[method] ? fallback[method](...args) : Promise.resolve({ ok: false, error: `no ${method} in this fake` })),
        method === "cancelRuns" ? (g) => ({ ok: g }) : got);
    }
    return out as any;
  };
  const store = (inner: any) => ({
    [RECORDING]: true,
    get: (taskId: string) => {
      const value = inner.get(taskId);
      log.push({ method: "storeGet", args: [taskId], answer: { ok: value ?? null } });
      return value;
    },
    set: (taskId: string, rec: unknown) => {
      log.push({ method: "storeSet", args: [taskId, JSON.parse(JSON.stringify(rec))], answer: { ok: null } });
      inner.set(taskId, rec);
    },
  });
  const event = (name: string, args: unknown[]) => { log.push({ method: `event:${name}`, args: JSON.parse(JSON.stringify(args)) }); };
  return { log, port, store, event };
}

/** Answers Rust with what Bun was answered, and notes what Rust asked. */
export function replay(recorded: Entry[]) {
  const asked: Array<[string, unknown]> = [];
  const entries = recorded.filter((e) => !e.method.startsWith("event:")).map((e) => ({ ...e, used: false }));
  const remote: Remote = {
    async ask(method, args) {
      const wanted = trimmed(args);
      asked.push([method, wanted]);
      const entry = entries.find((e) => !e.used && e.method === method && same(e.args, wanted)) ?? entries.find((e) => !e.used && e.method === method);
      if (!entry) return { error: `replay: Bun never called ${method}` };
      entry.used = true;
      return entry.answer!;
    },
    event(name, args) { asked.push([`event:${name}`, trimmed(args)]); },
  };
  return { remote, asked };
}

export const callList = (log: Entry[]) => log.map((e) => [e.method, e.args]);

// ── fake gh and git ─────────────────────────────────────────────────────────

export type Reply = { out?: string; err?: string; code?: number };

/** `gh` and `git` as sh scripts that write their argv down and answer from a file. */
export function fakeTools() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-ci-")));
  const bin = join(root, "bin");
  const ctl = join(root, "ctl");
  const log = join(ctl, "log");
  const work = join(root, "work");
  const ghConfig = join(root, "gh-config");
  for (const dir of [bin, log, work, ghConfig]) mkdirSync(dir, { recursive: true });
  const script = `#!/bin/sh
d='${ctl}'
n=$(( $(ls "$d/log" | wc -l) + 1 ))
f="$d/log/$(printf %04d "$n").$$"
for a in "$(basename "$0")" "$(pwd -P)" "$GIT_TERMINAL_PROMPT" "$GH_PROMPT_DISABLED" "$@"; do printf '%s\\0' "$a"; done > "$f"
. "$d/reply.sh"
`;
  for (const name of ["gh", "git"]) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  return {
    root, bin, work, ghConfig,
    /** The n-th call gets the n-th reply, the last one repeats. */
    answer(...replies: Reply[]) {
      const list = replies.length ? replies : [{}];
      const branches = list.map((r, i) => {
        writeFileSync(join(ctl, `out${i}`), r.out ?? "");
        writeFileSync(join(ctl, `err${i}`), r.err ?? "");
        return `${i === list.length - 1 ? "*" : i + 1}) cat ${quote(join(ctl, `out${i}`))}; cat ${quote(join(ctl, `err${i}`))} >&2; exit ${r.code ?? 0};;`;
      });
      writeFileSync(join(ctl, "reply.sh"), `case "$n" in\n${branches.join("\n")}\nesac\n`);
      this.reset();
    },
    script(body: string) { writeFileSync(join(ctl, "reply.sh"), body); this.reset(); },
    reset() { rmSync(log, { recursive: true, force: true }); mkdirSync(log); },
    calls(): string[][] {
      return readdirSync(log).sort().map((f) => readFileSync(join(log, f), "utf8").split("\0").slice(0, -1));
    },
    remove() { rmSync(root, { recursive: true, force: true }); },
  };
}

// ── pseudo-random inputs ────────────────────────────────────────────────────

export function seeded(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)]!;
  const chance = (p: number) => next() < p;
  const some = <T>(max: number, make: () => T): T[] => Array.from({ length: int(max + 1) }, make);
  return { next, int, pick, chance, some };
}

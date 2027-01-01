/**
 * The Rust voice calls against what the Bun ones did, on the same inputs.
 *
 *  - every call and bridge session the Bun module's own tests ran, plus
 *    failures and random calls, recorded on Bun and replayed on Rust: same
 *    sequence of states, log lines and messages;
 *  - the Gemini session on the same scripts;
 *  - every plain function on the same arguments.
 *
 * The Bun answers are data in `parity.cases.json` (long ones as a SHA-256, the
 * tapes packed by `parity/tapes.ts`). Nothing reaches the network and no sound
 * is played.
 *
 *   cargo build --release --manifest-path native/server-voice-call/Cargo.toml
 *   bun test ./native/server-voice-call/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver } from "./driver";
import { pureCases } from "./parity/cases";
import { sessionScripts } from "./parity/session";
import { unpack, type Recorded } from "./parity/tapes";
import { recordedCases } from "../recorded";

const root = mkdtempSync(join(tmpdir(), "voice-parity-"));
let driver: ReturnType<typeof startDriver>;
const recorded: Record<string, Recorded[]> = {};
const cases = recordedCases(import.meta.path, { root });

/** A long answer (audio, mostly) is held by its length and SHA-256. */
function brief(value: unknown): unknown {
  const text = JSON.stringify(value);
  return text.length <= 2000 ? value : { length: text.length, sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex") };
}

beforeAll(() => {
  driver = startDriver(join(root, "scratch"));
  mkdirSync(join(root, "scratch"), { recursive: true });
});
afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Temporary folders and the two runtimes' wording of a disk error are not behaviour. */
function comparable(entries: unknown[], home: string): unknown[] {
  return JSON.parse(JSON.stringify(entries).replaceAll(JSON.stringify(home).slice(1, -1), "<home>"), (key, value) =>
    key === "errore" && typeof value === "string" && /ENOTDIR|EEXIST|os error/.test(value) ? "<disk error>" : value,
  );
}

async function replay(tape: any): Promise<number> {
  const reply = await driver[tape.kind as "call" | "bridge"](tape);
  const bun = comparable(tape.entries, tape.home ?? "\0");
  const rust = comparable(reply.entries, join(root, "scratch"));
  const n = Math.max(bun.length, rust.length);
  for (let i = 0; i < n; i++) {
    // the first difference, with what led to it
    if (!Bun.deepEquals(rust[i], bun[i])) {
      expect({ label: tape.label, at: i, before: bun.slice(Math.max(0, i - 4), i), got: rust[i] }).toEqual({ label: tape.label, at: i, before: bun.slice(Math.max(0, i - 4), i), got: bun[i] });
    }
  }
  if (tape.kind === "call") expect({ label: tape.label, outcome: reply.outcome ?? null }).toEqual({ label: tape.label, outcome: tape.outcome ?? null });
  return n;
}

describe("recorded calls, Bun against Rust", () => {
  for (const [what, atLeast] of [["tests", { call: 50, bridge: 6 }], ["errors", { call: 8, bridge: 15 }], ["fuzz", { call: 160, bridge: 0 }]] as const) {
    test(what, async () => {
      const tapes = (recorded[what] = unpack(cases.take<string>(`tapes ${what}`)));
      const count = { call: 0, bridge: 0 };
      let steps = 0;
      for (const tape of tapes) {
        steps += await replay(tape);
        count[tape.kind]++;
      }
      console.log(`${what}: ${count.call} calls and ${count.bridge} bridge sessions, ${steps} entries equal`);
      expect(count.call).toBeGreaterThanOrEqual(atLeast.call);
      expect(count.bridge).toBeGreaterThanOrEqual(atLeast.bridge);
    }, 600_000);
  }
});

describe("the Gemini session, Bun against Rust", () => {
  for (const script of sessionScripts) {
    test(script.name, async () => {
      expect(await driver.session(script)).toEqual(cases.take(`session ${script.name}`));
    }, 30_000);
  }
});

describe("plain functions, Bun against Rust", () => {
  test.each(pureCases(root).map((c) => [c.name, c] as const))("%s", async (_name, c) => {
    const rust = await driver.run(c.fn, c.rustArgs?.() ?? c.args);
    expect(brief(c.scrub?.(rust) ?? rust)).toEqual(cases.take(c.name));
  });
});

// ─── every public function has a failure case ─────────────────────────────

/** Stateful doors: the recorded failure that goes through each. */
const inTapes: Record<string, (t: Recorded[]) => boolean> = (() => {
  const log = (name: string, data?: (d: any) => boolean) => (tapes: Recorded[]) =>
    tapes.some((t) => t.entries.some((e) => e.out === "log" && e.event === name && (data?.(e.data) ?? true)));
  const input = (kind: "call" | "bridge", op: string) => (tapes: Recorded[]) =>
    tapes.some((t) => t.kind === kind && t.entries.some((e) => e.in?.op === op));
  /** an input that arrives after the call has ended */
  const late = (op: string) => (tapes: Recorded[]) =>
    tapes.some((t) => {
      const end = t.entries.findIndex((e) => e.out === "log" && e.event === "fine");
      return end >= 0 && t.entries.slice(end).some((e) => e.in?.op === op);
    });
  const sent = (error: string) => (tapes: Recorded[]) => tapes.some((t) => t.entries.some((e) => e.m?.type === "error" && e.m.error === error));
  const bridgeLog = (event: string) => (tapes: Recorded[]) => tapes.some((t) => t.entries.some((e) => e.m?.type === "log" && e.m.event === event));
  return {
    // a zone nobody knows, in the name of a recording
    stamp: (tapes: Recorded[]) =>
      tapes.some((t: any) => t.settings?.timeZone === "Mars/Olympus" && t.entries.some((e: any) => e.m?.type === "outcome" && e.m.recording)),
    tick: late("tick"),
    peer_audio: late("peer"),
    answered: late("answered"),
    reply: late("reply"),
    progress: late("progress"),
    ended_by_peer: late("endedByPeer"),
    shutdown: late("shutdown"),
    on_gemini: late("gemini"),
    on_mouth: late("mouth"),
    whisper_done: (t) => log("whisper_vuoto", (d) => d.errore)(t) && late("whisper_done")(t),
    quick_done: late("quick_done"),
    think_done: (t) => log("pensiero_fallito")(t) && late("think_done")(t),
    handoff_done: log("affido_fallito"),
    run_reinjected: input("call", "reinjected"),
    epilogue_timeout: input("call", "epilogue_timeout"),
    memory: late("memory"),
    on_text: sent("messaggio non JSON"),
    on_binary: sent("prima di tutto start"),
    on_close: input("bridge", "close"),
    handoff_timeout: input("bridge", "handoff_timeout"),
    after_call: bridgeLog("affido_fallito"),
    compressed: (tapes) => tapes.some((t) => t.entries.some((e) => e.m?.type === "outcome" && e.m.recording)),
  };
})();

/** Doors with no Bun counterpart, or whose failure the session scripts cover. */
const elsewhere: Record<string, string> = {
  // session scripts
  connector: "session", reconnect: "session", send: "session", close: "session", open_timeout: "session", socket_open: "session",
  socket_message: "session", socket_error: "session", socket_closed: "session", flush_waiting: "session", is_queued: "session",
  to_wire: "session", is_open: "session",
  // Rust only: `tests/errors.rs`
  upgrade: "rust", port: "rust", port_mut: "rust", outcome: "rust", is_ended: "rust", host_mut: "rust", call_mut: "rust", begin: "rust", done: "rust",
  with_file: "rust", new: "rust", heard: "rust", said: "rust", finish: "rust",
};

test("every public function of the crate has a failure case", () => {
  const sources = ["src", "src/call"].flatMap((dir) =>
    readdirSync(join(import.meta.dir, dir)).filter((f) => f.endsWith(".rs")).map((f) => readFileSync(join(import.meta.dir, dir, f), "utf8")),
  );
  const names = new Set(sources.flatMap((s) => [...s.matchAll(/pub fn ([a-z0-9_]+)/g)].map((m) => m[1]!)));
  const failures = new Set(pureCases(root).filter((c) => c.error).flatMap((c) => c.of));
  const tapes = Object.values(recorded).flat();
  const rustTests = readFileSync(join(import.meta.dir, "tests/errors.rs"), "utf8");
  const uncovered = [...names].filter((name) => {
    if (failures.has(name) || inTapes[name]?.(tapes)) return false;
    if (elsewhere[name] === "session") return !sessionScripts.some((s) => s.error && s.of.includes(name));
    if (elsewhere[name] === "rust") return !new RegExp(`\\b${name}\\b`).test(rustTests);
    return true;
  });
  expect(uncovered).toEqual([]);
});

/**
 * CONTRACT of the turn host's pool protocol (card 735db2e7).
 *
 * Written before the Rust port: the same file runs against any host that speaks
 * the protocol of `turn-host.ts`. By default the host is the Bun one; set
 * `TOPICS_TURN_HOST_CMD` (a JSON array, e.g. `["target/release/turn-host","--pool"]`)
 * to run it against another. Every case uses a turn that needs no network: no
 * credential in an empty HOME, so the host answers `error` then `end`.
 *
 * @covers CCLI-04
 */
import { describe, test, expect } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HOST_CMD: string[] = process.env.TOPICS_TURN_HOST_CMD
  ? JSON.parse(process.env.TOPICS_TURN_HOST_CMD)
  : ["bun", resolve(import.meta.dir, "turn-host.ts"), "--pool"];

function spec(key: string): string {
  return JSON.stringify({
    v: 1, sessionKey: key, model: "claude-sonnet-4-5",
    history: [{ role: "user", content: "hi" }], tools: [], mcpTools: [],
    workspace: tmpdir(), server: { baseUrl: "http://127.0.0.1:1" },
  });
}

function startHost() {
  const home = mkdtempSync(join(tmpdir(), "turn-host-contract-"));
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(ANTHROPIC_|CLAUDE_)/.test(k)) env[k] = v;
  }
  const child = Bun.spawn(HOST_CMD, { stdin: "pipe", stdout: "pipe", stderr: "ignore", env: { ...env, HOME: home } });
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
  return { child, lines, send, until, of, close: () => child.stdin.end() };
}

const events = (payloads: string[]) => payloads.filter((p) => !p.startsWith("\x01")).map((p) => JSON.parse(p) as Record<string, unknown>);

describe("turn host pool protocol", () => {
  test("a turn answers start first, end last, then the exit frame, every line tagged with its id", async () => {
    const h = startHost();
    h.send(`t1\t${spec("topic:contract01")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const out = h.of("t1");
    const ev = events(out);
    expect(ev[0]!.e).toBe("start");
    expect(ev[0]!.v).toBe(1);
    expect(typeof ev[0]!.pid).toBe("number");
    expect(ev[0]!.model).toBe("claude-sonnet-4-5");
    expect(ev.at(-1)!.e).toBe("end");
    expect(out.at(-1)).toBe("\x01exit 0");
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("end carries the conversation back whole", async () => {
    const h = startHost();
    h.send(`t1\t${spec("topic:contract02")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    const end = events(h.of("t1")).at(-1)!;
    expect(end.history).toEqual([{ role: "user", content: "hi" }]);
    expect((end.warm as { model: string }).model).toBe("claude-sonnet-4-5");
    h.close();
    await h.child.exited;
  }, 40_000);

  test("two turns in one process do not mix their lines", async () => {
    const h = startHost();
    h.send(`a\t${spec("topic:contract0a")}`);
    h.send(`b\t${spec("topic:contract0b")}`);
    await h.until(() => h.of("a").includes("\x01exit 0") && h.of("b").includes("\x01exit 0"));
    for (const id of ["a", "b"]) {
      const ev = events(h.of(id));
      expect(ev[0]!.e).toBe("start");
      expect(ev.at(-1)!.e).toBe("end");
    }
    h.close();
    await h.child.exited;
  }, 40_000);

  test("lines that are untagged or not JSON are dropped and the host keeps serving", async () => {
    const h = startHost();
    h.send("no tag at all");
    h.send("x\t{not json");
    h.send(`t1\t${spec("topic:contract03")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    expect(h.of("x")).toEqual([]);
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("a kill frame for an id the host does not serve is ignored", async () => {
    const h = startHost();
    h.send("ghost\t\x01kill");
    h.send(`t1\t${spec("topic:contract04")}`);
    await h.until(() => h.of("t1").includes("\x01exit 0"));
    expect(h.of("ghost")).toEqual([]);
    h.close();
    await h.child.exited;
  }, 40_000);

  test("closing stdin makes the host exit 0", async () => {
    const h = startHost();
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 20_000);
});

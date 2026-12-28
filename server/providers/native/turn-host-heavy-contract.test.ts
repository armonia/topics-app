/**
 * CONTRACT of the line of heavy commands in the Rust turn host. A heavy command
 * asks the server for a place before it starts and gives it back when it ends; a
 * light one never asks. Served by the real router (`routes/heavy-slot.ts`) on a
 * one-place broker, so what is read is the line the machine shares, not a copy
 * of it. Runs on the Rust executable unless `TOPICS_TURN_HOST_CMD` names another
 * host.
 *
 * @covers KANBAN-114
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { events, startHost } from "./turn-host-harness";
import { startFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { createHeavySlotRouter } from "../../routes/heavy-slot";
import { createHeavySlotBroker } from "../../services/heavy-slot";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODING_TOOLS } from "./tools";
import { splitHeldLine } from "../../../shared/held-command";

const BASH = CODING_TOOLS.filter((t) => t.name === "bash");

describe("turn host, the line of heavy commands", () => {
  let fake: FakeAnthropic;
  // Heavy to the recogniser, instant to run: `cargo` is never reached.
  const HEAVY = "echo ran; true || cargo test";
  const bash = (command: string) => [{ name: "bash", input: { command } }];
  beforeAll(async () => {
    fake = await startFakeAnthropic({
      "heavy-one": [{ tools: bash(HEAVY) }, { text: "ran" }],
      "heavy-slow": [{ tools: bash(`sleep 1; ${HEAVY}`) }, { text: "ran" }],
      "heavy-light": [{ tools: bash("echo light") }, { text: "ran" }],
    });
  });
  afterAll(async () => { await fake.close(); });

  const line = () => {
    const broker = createHeavySlotBroker(
      { now: () => Date.now(), alive: () => true, pressure: () => ({ availableMemGB: 64, cpuPct: 5 }) },
      { maxSlots: 1 },
    );
    const asked: string[] = [];
    const router = createHeavySlotRouter({ json: (b: unknown) => Response.json(b) } as never, broker);
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 60,
      async fetch(req) {
        const url = new URL(req.url);
        asked.push(url.pathname);
        return (await router(req, url, url.pathname, req.method)) ?? new Response(null, { status: 404 });
      },
    });
    return { broker, asked, server, url: server.url.origin };
  };
  const start = (scen: string, baseUrl: string, env: Record<string, string> = {}) => {
    const h = startHost({ fakeApi: fake, env });
    h.send(`t1\t${JSON.stringify({
      v: 1, sessionKey: `topic:${scen}`, model: "claude-sonnet-5-5",
      history: [{ role: "user", content: `SCEN:${scen}` }], tools: BASH, mcpTools: [],
      workspace: realpathSync(mkdtempSync(join(tmpdir(), "turn-host-heavy-"))), server: { baseUrl },
    })}`);
    return h;
  };
  /** The turn to its exit frame: its tool results. */
  const finish = async (h: ReturnType<typeof startHost>) => {
    await h.until(() => h.of("t1").includes("\x01exit 0"), 30_000);
    h.close();
    await h.child.exited;
    return events(h.of("t1")).filter((e) => e.e === "tool_result");
  };
  const started = (h: ReturnType<typeof startHost>) => h.of("t1").some((l) => l.includes('"e":"cmd_start"'));

  test("with the line full a heavy command waits, starts when the place frees and gives its own back at the end", async () => {
    const s = line();
    const other = s.broker.request({ label: "another session", pid: 1 });
    const h = start("heavy-slow", s.url);
    try {
      await h.until(() => s.broker.status().waiting.length === 1);
      expect(s.broker.status().waiting[0]!.label).toBe(`sleep 1; ${HEAVY}`);
      await new Promise((r) => setTimeout(r, 700));
      expect(started(h)).toBe(false);
      // Past one second in line, the row says so, and so does the result (CHAT-TOOL-16).
      const tails = () => events(h.of("t1")).filter((e) => e.e === "tool_update").map((e) => String(e.r));
      await h.until(() => tails().length > 0);
      expect(splitHeldLine(tails()[0]!)).toMatchObject({ output: "", held: { state: "queued" } });
      s.broker.release(other.id);
      await h.until(() => started(h));
      expect(tails().at(-1)).toBe("");
      expect(s.broker.status().held).toMatchObject([{ label: `sleep 1; ${HEAVY}`, pid: h.child.pid }]);
      expect((await finish(h))[0]!.r).toMatch(/^\[heavy commands queue: waited \d+s \(1 heavy commands already running\), then got its place\]\nran$/);
      expect(s.broker.status().held).toHaveLength(0);
    } finally { h.close(); s.server.stop(true); }
  }, 40_000);

  test("a light command never asks", async () => {
    const s = line();
    try {
      await finish(start("heavy-light", s.url));
      expect(s.asked).toEqual([]);
    } finally { s.server.stop(true); }
  }, 40_000);

  test("a Stop in the line ends the turn at once, runs nothing and leaves no place taken", async () => {
    const s = line();
    const other = s.broker.request({ label: "another session", pid: 1 });
    const h = start("heavy-one", s.url);
    try {
      await h.until(() => s.broker.status().waiting.length === 1);
      const t0 = Date.now();
      h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
      await h.until(() => h.of("t1").includes("\x01exit 0"));
      expect(Date.now() - t0).toBeLessThan(3_000);
      expect(started(h)).toBe(false);
      s.broker.release(other.id);
      // The request in flight may still be granted: it is given back as soon as it lands.
      await new Promise((r) => setTimeout(r, 1_500));
      expect(s.broker.status().held).toHaveLength(0);
      expect(s.broker.status().waiting).toHaveLength(0);
    } finally { h.close(); s.server.stop(true); }
  }, 40_000);

  test("no server, or a wait past its ceiling, and the command just runs", async () => {
    expect((await finish(start("heavy-one", "http://127.0.0.1:1")))[0]!.r).toBe("ran");
    const s = line();
    s.broker.request({ label: "another session", pid: 1 });
    try {
      const late = (await finish(start("heavy-one", s.url, { TOPICS_HEAVY_MAX_WAIT_MS: "1000" })))[0]!.r;
      expect(late).toMatch(/^\[heavy commands queue: waited \d+s \(1 heavy commands already running\), gave up and ran without a place\]\nran$/);
      expect(s.broker.status().waiting).toHaveLength(0);
    } finally { s.server.stop(true); }
  }, 60_000);
});

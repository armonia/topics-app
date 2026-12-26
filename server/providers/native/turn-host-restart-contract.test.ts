/**
 * CONTRACT of a Topics tool whose server goes away under it, in the Rust turn
 * host: a question or a confirmation is asked again once the server is back,
 * under the same key; a call refused because the new server has not written its
 * token yet is sent again with the new one; anything else is never made twice.
 * The servers here are stand-ins: what is read is what the host sends them.
 *
 * @covers CCLI-04
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeAnthropic, type FakeAnthropic } from "../../../tests/e2e/helpers/fake-anthropic-api";
import { topicsToolNames, topicsToolSpecs } from "./topics-tools";
import { events, startHost } from "./turn-host-harness";

type Ev = Record<string, unknown>;
const MAIL = { name: "send_mail", input: { to: "a@example.test", subject: "Quote", body: "Here it is" } };
const ASK_INPUT = { questions: [{ class: "decision", question: "Which one?", header: "Pick", options: [{ label: "A" }, { label: "B" }] }] };
const resultsOf = (ev: Ev[]) => ev.filter((e) => e.e === "tool_result");
const newWorkspace = () => realpathSync(mkdtempSync(join(tmpdir(), "turn-host-restart-")));
const fullSpec = (key: string, scen: string, workspace: string, extra: Record<string, unknown>) => JSON.stringify({
  v: 1, sessionKey: key, model: "claude-sonnet-5-5", history: [{ role: "user", content: `SCEN:${scen}` }], mcpTools: [], workspace, ...extra,
});

/** The turn to its exit frame, with the journal parsed. */
async function finishTurn(h: ReturnType<typeof startHost>): Promise<Ev[]> {
  await h.until(() => h.of("t1").includes("\x01exit 0"), 30_000);
  const ev = events(h.of("t1"));
  h.close();
  await h.child.exited;
  return ev;
}

describe("turn host, a Topics tool and a server that restarts", () => {
  let fake: FakeAnthropic;
  let home = "";
  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "turn-host-restart-home-")));
    writeFileSync(join(home, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: "d".repeat(64), startedAt: "x" }));
    fake = await startFakeAnthropic({
      "tt-ask": [{ tools: [{ name: "ask_user_question", input: ASK_INPUT }] }, { text: "asked" }],
      "tt-mail": [{ tools: [MAIL] }, { text: "sent" }],
      "tt-mail-twice": [{ tools: [MAIL, MAIL] }, { text: "sent" }],
      "tt-google": [{ tools: [{ name: "google_call", input: { service: "calendar", resource: "events", method: "insert", body: { summary: "x" } } }] }, { text: "done" }],
      "tt-deliver": [{ tools: [{ name: "update_task", input: { task_id: "k1", status: "review", summary: "done" } }] }, { text: "delivered" }],
      "tt-patch": [{ tools: [{ name: "update_task", input: { task_id: "k1", priority: "high" } }] }, { text: "patched" }],
      "tt-wait": [{ tools: [{ name: "wait_for_process", input: { process_id: "p1", timeout_ms: 5000 } }] }, { text: "waited" }],
    });
  });
  afterAll(async () => { await fake.close(); rmSync(home, { recursive: true, force: true }); });

  // A stand-in for the Topics server that holds the question the way `heldJson` does: headers and a byte, then nothing.
  const holdingServer = (port: number, calls: unknown[], answer: string | null) => Bun.serve({
    hostname: "127.0.0.1", port, idleTimeout: 60,
    async fetch(req) {
      calls.push(await req.json());
      if (answer !== null) return Response.json({ result: { content: answer } });
      return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(" ")) }));
    },
  });
  const waitingSpec = (baseUrl: string, scen: string) => fullSpec(`topic:${scen}`, scen, newWorkspace(), {
    tools: topicsToolSpecs().filter((t) => ["ask_user_question", "send_mail", "google_call", "update_task", "wait_for_process"].includes(t.name)),
    topics: { baseUrl, sessionKey: `topic:${scen}`, topicsHome: home },
    topicsTools: topicsToolNames(),
    server: { baseUrl, topicsHome: home },
  });
  const askSpec = (baseUrl: string) => waitingSpec(baseUrl, "tt-ask");

  test("a question survives the server restarting under it: asked again once the server is back, however long it had already waited", async () => {
    const calls: unknown[] = [];
    let server = holdingServer(0, calls, null);
    const port = server.port!;
    const url = server.url.origin;
    // The wait budget is for the outage alone: the question below is older than it when the server goes.
    const h = startHost({ fakeApi: fake, env: { TOPICS_TURN_HOST_MCP_WAIT_MS: "1500" } });
    try {
      h.send(`t1\t${askSpec(url)}`);
      await h.until(() => calls.length === 1);
      await new Promise((r) => setTimeout(r, 2000));
      server.stop(true);
      await new Promise((r) => setTimeout(r, 600));
      server = holdingServer(port, calls, "answered after the restart");
      const ev = await finishTurn(h);
      expect(resultsOf(ev)[0]).toMatchObject({ r: "answered after the restart" });
      expect(resultsOf(ev)[0]!.err).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual(calls[0]);
    } finally {
      h.close();
      server.stop(true);
    }
  }, 40_000);

  for (const [name, scen] of [["send_mail", "tt-mail"], ["google_call", "tt-google"], ["update_task", "tt-deliver"]] as const) {
    test(`${name} waiting on the server survives its restart: the same call, under the same key, is made again`, async () => {
      const calls: Array<{ callId?: string }> = [];
      let server = holdingServer(0, calls, null);
      const h = startHost({ fakeApi: fake });
      try {
        h.send(`t1\t${waitingSpec(server.url.origin, scen)}`);
        await h.until(() => calls.length === 1);
        const port = server.port!;
        server.stop(true);
        await new Promise((r) => setTimeout(r, 600));
        server = holdingServer(port, calls, "confirmed after the restart");
        const ev = await finishTurn(h);
        expect(resultsOf(ev)[0]).toMatchObject({ r: "confirmed after the restart" });
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual(calls[0]!);
        // What the mail register accepts as a key (`mailDeliveryKey`).
        expect(calls[0]!.callId).toMatch(/^[A-Za-z0-9-]{8,80}$/);
      } finally {
        h.close();
        server.stop(true);
      }
    }, 40_000);
  }

  // The server listens before it writes its new token (`boot/post-listen.ts`): until then it refuses the old one.
  const guardedServer = (port: number, token: string, seen: string[], answer: string) => Bun.serve({
    hostname: "127.0.0.1", port, idleTimeout: 60,
    fetch(req) {
      const ok = req.headers.get("x-daemon-token") === token;
      seen.push(ok ? "served" : "refused");
      return ok ? Response.json({ result: { content: answer } }) : Response.json({ error: "daemon token required" }, { status: 401 });
    },
  });
  const tokenHome = (token: string) => {
    const dir = mkdtempSync(join(tmpdir(), "turn-host-token-"));
    const write = (t: string) => writeFileSync(join(dir, "daemon-state.json"), JSON.stringify({ pid: 1, port: 1, token: t, startedAt: "x" }));
    write(token);
    return { dir, write };
  };

  for (const [name, scen] of [["ask_user_question", "tt-ask"], ["send_mail", "tt-mail"], ["google_call", "tt-google"], ["update_task", "tt-deliver"], ["wait_for_process", "tt-wait"]] as const) {
    test(`${name} refused by a restarted server that has not written its token yet is sent again with the new one`, async () => {
      const seen: string[] = [];
      const { dir, write } = tokenHome("a".repeat(64));
      const server = guardedServer(0, "b".repeat(64), seen, "answered with the new token");
      const h = startHost({ fakeApi: fake });
      try {
        const spec = JSON.parse(waitingSpec(server.url.origin, scen));
        spec.server = { baseUrl: server.url.origin, topicsHome: dir };
        spec.topics = { ...spec.topics, baseUrl: server.url.origin, topicsHome: dir };
        h.send(`t1\t${JSON.stringify(spec)}`);
        await h.until(() => seen.length >= 2);
        write("b".repeat(64));
        const ev = await finishTurn(h);
        expect(resultsOf(ev)[0]).toMatchObject({ r: "answered with the new token" });
        expect(resultsOf(ev)[0]!.err).toBeUndefined();
        expect(seen.filter((s) => s === "served")).toHaveLength(1);
      } finally {
        h.close();
        server.stop(true);
        rmSync(dir, { recursive: true, force: true });
      }
    }, 40_000);
  }

  test("a token that stays refused ends the call with the server's reason, within the limit", async () => {
    const seen: string[] = [];
    const { dir } = tokenHome("a".repeat(64));
    const server = guardedServer(0, "b".repeat(64), seen, "never");
    const h = startHost({ fakeApi: fake, env: { TOPICS_TURN_HOST_MCP_WAIT_MS: "1200" } });
    try {
      const spec = JSON.parse(waitingSpec(server.url.origin, "tt-ask"));
      spec.server.topicsHome = dir;
      h.send(`t1\t${JSON.stringify(spec)}`);
      const ev = await finishTurn(h);
      expect(resultsOf(ev)[0]).toMatchObject({ r: "daemon token required", err: true });
      expect(seen.length).toBeGreaterThan(1);
      expect(seen).not.toContain("served");
    } finally {
      h.close();
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  test("two identical mails in one round are two calls with two keys", async () => {
    const calls: Array<{ callId?: string }> = [];
    const server = holdingServer(0, calls, "sent");
    const h = startHost({ fakeApi: fake });
    h.send(`t1\t${waitingSpec(server.url.origin, "tt-mail-twice")}`);
    await finishTurn(h).finally(() => server.stop(true));
    expect(new Set(calls.map((c) => c.callId)).size).toBe(2);
  }, 40_000);

  test("an update_task that delivers nothing is not made again when the server dies under it: the outcome is unknown", async () => {
    const calls: unknown[] = [];
    const server = holdingServer(0, calls, null);
    const h = startHost({ fakeApi: fake });
    try {
      h.send(`t1\t${waitingSpec(server.url.origin, "tt-patch")}`);
      await h.until(() => calls.length === 1);
      server.stop(true);
      const ev = await finishTurn(h);
      expect(resultsOf(ev)[0]!.err).toBe(true);
      expect(calls).toHaveLength(1);
    } finally {
      h.close();
      server.stop(true);
    }
  }, 40_000);

  test("a Stop on a question whose answer has started to arrive still ends the turn", async () => {
    const calls: unknown[] = [];
    const server = holdingServer(0, calls, null);
    const h = startHost({ fakeApi: fake });
    try {
      h.send(`t1\t${askSpec(server.url.origin)}`);
      await h.until(() => calls.length === 1);
      await new Promise((r) => setTimeout(r, 500));
      h.send(`t1\t${JSON.stringify({ t: "abort", cause: "user" })}`);
      const ev = await finishTurn(h);
      expect(ev.map((e) => e.e)).toContain("aborted");
    } finally {
      h.close();
      server.stop(true);
    }
  }, 40_000);
});

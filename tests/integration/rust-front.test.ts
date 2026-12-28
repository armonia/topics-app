/**
 * The Rust front killed in the middle of a turn: what brings it back, and that
 * the turn is whole afterwards. Both arrangements: the front started on its own
 * (it starts Bun) and Bun starting the front because the setting says so.
 *
 * Those two run only with `TOPICS_RUST_FRONT_BIN` pointing at a built `server-rs`
 * and pgrep. The front that does not stay up is a stand-in compiled here.
 *
 * @covers RUSTSRV-03
 */
import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO, startTarget, type Target } from "../contract/target";

const BIN = process.env.TOPICS_RUST_FRONT_BIN;
const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

/** A model that sends one piece, waits to be told, and sends the rest. */
function heldModel() {
  const gate = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "front-model" }] });
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        async start(out) {
          out.enqueue(encoder.encode(chunk({ content: "before-the-kill " })));
          await gate.promise;
          out.enqueue(encoder.encode(`${chunk({ content: "after-the-kill" })}${chunk({}, "stop")}data: [DONE]\n\n`));
          out.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { server, release: () => gate.resolve() };
}

async function call(target: Target, path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<any> {
  const res = await fetch(target.base + path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(res.ok, `${method} ${path}: ${res.status}`).toBe(true);
  return res.json();
}

async function until<T>(what: string, ask: () => Promise<T | null | undefined | false> | T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const got = await ask();
      if (got) return got;
    } catch { /* the service is coming back */ }
    if (Date.now() > deadline) throw new Error(`never: ${what}`);
    await Bun.sleep(50);
  }
}

const childrenOf = (pid: number, pattern: string): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid), "-f", pattern]).toString().trim().split("\n").map(Number);
  } catch {
    return [];
  }
};

/** Starts a turn, kills the front mid stream, lets `restore` bring it back, and reads the turn. */
async function killedMidTurn(target: Target, model: ReturnType<typeof heldModel>, frontPid: number, restore: () => void): Promise<number> {
  await call(target, "/api/providers/endpoints", { label: "Front", baseUrl: `http://127.0.0.1:${model.server.port}/v1` });
  const { id, sessionKey } = await call(target, "/api/topics", { name: "Killed front" });
  await call(target, `/api/topics/${id}`, { provider: "direct-front" }, "PATCH");
  const res = await fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content: "Stream." }] }),
  });
  const reader = res.body!.getReader();
  let seen = "";
  while (!seen.includes("before-the-kill")) {
    const next = await reader.read();
    if (next.done) throw new Error(`the stream ended early: ${seen}`);
    seen += new TextDecoder().decode(next.value);
  }

  const killedAt = performance.now();
  process.kill(frontPid, "SIGKILL");
  restore();
  await until("the service answers again", async () => (await fetch(`${target.base}/api/topics`)).ok);
  const outage = performance.now() - killedAt;

  model.release();
  await until("the whole turn is in the history", async () => {
    const history = JSON.stringify(await call(target, `/api/history/${encodeURIComponent(sessionKey)}`, {}));
    return history.includes("before-the-kill after-the-kill");
  });
  return outage;
}

describe.skipIf(!BIN || process.platform === "win32")("the Rust front, killed in the middle of a turn", () => {
  const targets: Target[] = [];
  const models: ReturnType<typeof heldModel>[] = [];
  afterAll(async () => {
    for (const model of models) { model.release(); model.server.stop(true); }
    for (const target of targets) await target.stop();
  }, 60_000);

  async function start(command: string[], env: Record<string, string> = {}) {
    const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
    process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(command);
    try {
      const target = await startTarget({ env });
      const model = heldModel();
      targets.push(target);
      models.push(model);
      return { target, model };
    } finally {
      if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
      else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
    }
  }

  test("started on its own: the next front takes over the same Bun", async () => {
    const { target, model } = await start([BIN!]);
    const bun = childrenOf(target.pid, "server.ts");
    expect(bun).toHaveLength(1);
    let next = 0;
    const outage = await killedMidTurn(target, model, target.pid, () => { next = target.relaunch(); });
    console.log(`[front] started on its own: back in ${Math.round(outage)} ms`);
    // Same Bun process, no second one: nothing it was doing was touched.
    expect(childrenOf(next, "server.ts")).toHaveLength(0);
    expect((await call(target, "/__front/ping").catch(() => null))).toBeNull();
    process.kill(bun[0]!, 0);
  }, 90_000);

  test("started by Bun: Bun restarts it", async () => {
    const { target, model } = await start(["bun", "--no-env-file", "server.ts"], { TOPICS_RUST_FRONT: "1", TOPICS_RUST_FRONT_BIN: BIN! });
    const [front] = childrenOf(target.pid, "topics-server-rs");
    expect(front, "Bun did not start the front").toBeDefined();
    const outage = await killedMidTurn(target, model, front!, () => {});
    console.log(`[front] started by Bun: back in ${Math.round(outage)} ms`);
    expect(childrenOf(target.pid, "topics-server-rs")).not.toEqual([front]);
  }, 90_000);
});

/**
 * Free ports below the range the system hands out on its own. The tunnel doors
 * are bound late, after the front has given up: a port drawn with `listen(0)` and
 * released can by then belong to another test's server, which answers in ours'
 * place (CI run 52016045109: 403 where the door says 401).
 */
function doorPorts(count: number): number[] {
  const ports = new Set<number>();
  while (ports.size < count) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } }).stop(true);
      ports.add(port);
    } catch { /* taken: draw again */ }
  }
  return [...ports];
}

describe("the setting is on and the front does not stay up", () => {
  const dir = mkdtempSync(join(tmpdir(), "fake-front-"));
  const fake = join(dir, process.platform === "win32" ? "fake-front.exe" : "fake-front");
  execFileSync(process.execPath, ["build", "--compile", "--outfile", fake, join(REPO, "tests/fixtures/fake-rust-front.ts")], { stdio: "ignore" });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test.each(["silent", "dying"])("%s front: Bun serves the public port and the tunnel doors", async (mode) => {
    const [tunnel, tunnelHttp] = doorPorts(2) as [number, number];
    // Ready means the public port answers, which only Bun can do here.
    const target = await startTarget({
      env: { TOPICS_RUST_FRONT: "1", TOPICS_RUST_FRONT_BIN: fake, FAKE_FRONT_MODE: mode, TOPICS_TUNNEL_PORT: String(tunnel), TOPICS_TUNNEL_HTTP_PORT: String(tunnelHttp) },
    });
    try {
      // A server started from a linked worktree leaves the TLS tunnel door shut, to keep off production.
      for (const port of statSync(join(REPO, ".git")).isDirectory() ? [tunnel, tunnelHttp] : [tunnelHttp]) {
        const status = await until(`the tunnel door ${port} answers`, async () => (await fetch(`http://127.0.0.1:${port}/api/topics`)).status);
        // Whoever comes through a tunnel is not the owner.
        expect(status).toBe(401);
      }
      // The panel says who answers, not what the switch asks for.
      const why = mode === "silent" ? "notStarted" : "gaveUp";
      await until(`the status says ${why}`, async () => (await call(target, "/api/system/status")).server.rustFront === why);
      // RUSTSRV-03: a front that did not stay up is a health row in error (the dying one gives up after its retries).
      await until("health reports the front in error", async () => {
        const body = (await (await fetch(`${target.base}/api/system/health`)).json()) as { subsystems: Array<{ id: string; state: string; reason: string }> };
        const front = body.subsystems.find((s) => s.id === "rust-front");
        return front?.state === "error" && front.reason === "front-down";
      });
    } finally {
      await target.stop();
    }
  }, 120_000);
});
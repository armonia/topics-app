/**
 * @covers TERM-03
 *
 * A BRIDGE THAT IS STILL STARTING IS WAITED FOR, ONE THAT DIED IS NOT.
 *
 * `ensureBridge` used to give a new bridge 3 seconds. On a loaded machine the
 * bridge needs more (it loads node-pty and runs a probe spawn before it
 * listens), so the first terminal answered 502 while the bridge was about to
 * open its socket. Seen in CI on the contract suite: jobs 159488994707 and
 * 159512814763, `open a shell, parked` refused after 2.78 s.
 *
 * The process started here is a script that only records its start: the socket
 * is opened by this file, when the case says so.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import { testTmpDir } from "./helpers";
import * as bridge from "../../server/routes/terminal-bridge-socket";

const ROOT = testTmpDir("bridge-slow-start");
const BRIDGE_BIN = `${ROOT}/bridge.sh`;
const STARTS = `${ROOT}/starts.txt`;
const ENV = ["TOPICS_DISABLE_PTY_BRIDGE", "TOPICS_EMBEDDED", "TOPICS_PTY_BRIDGE_BIN"] as const;
const saved = ENV.map((name) => [name, process.env[name]] as const);

let listener: net.Server | null = null;
const peers = new Set<net.Socket>();
// Short on purpose: a unix socket path cannot exceed 104 characters.
let socketPath = "";
let run = 0;

function listen(): Promise<void> {
  const server = net.createServer((socket) => {
    peers.add(socket);
    socket.on("error", () => { /* the client closes when it likes */ });
  });
  listener = server;
  return new Promise((resolve) => server.listen(socketPath, () => resolve()));
}

const starts = () => (fs.existsSync(STARTS) ? fs.readFileSync(STARTS, "utf8").trim().split("\n").length : 0);
const script = (then: string) => fs.writeFileSync(BRIDGE_BIN, `#!/bin/sh\necho start >> ${STARTS}\n${then}\n`, { mode: 0o755 });

beforeAll(() => {
  for (const name of ENV) delete process.env[name];
  process.env.TOPICS_PTY_BRIDGE_BIN = BRIDGE_BIN;
  bridge._suppressPtyBridgeReconnectForTest(true);
});

beforeEach(() => {
  bridge.disconnectBridge();
  fs.rmSync(STARTS, { force: true });
  socketPath = `${ROOT}/${run++}.sock`;
  bridge._setPtyBridgeSocketPath(socketPath);
});

afterEach(async () => {
  bridge.disconnectBridge();
  for (const socket of peers) socket.destroy();
  peers.clear();
  const server = listener;
  listener = null;
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterAll(() => {
  bridge._setPtyBridgeSocketPath(null);
  bridge._suppressPtyBridgeReconnectForTest(false);
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

test("a bridge that opens its socket after 4 seconds is connected, for the caller that waited too", async () => {
  script("exec sleep 12");
  const first = bridge.ensureBridge();
  const second = bridge.ensureBridge();
  const opened = Bun.sleep(4_000).then(listen);
  await Promise.all([first, second, opened]);
  expect(bridge.bridgeReady).toBe(true);
  expect(starts()).toBe(1);
}, 20_000);

test("a bridge whose first start dies is started again, once", async () => {
  // The first start dies; the second one gets a socket as soon as it is seen.
  script(`[ "$(wc -l < ${STARTS})" -ge 2 ] && exec sleep 12\nexit 2`);
  const attempt = bridge.ensureBridge();
  const deadline = Date.now() + 10_000;
  while (starts() < 2 && Date.now() < deadline) await Bun.sleep(10);
  await listen();
  await attempt;
  expect(bridge.bridgeReady).toBe(true);
  expect(starts()).toBe(2);
}, 20_000);

test("a bridge that always dies fails early, and everyone who waited is told why", async () => {
  script(`echo "Self-test failed: broken install" >&2\nexit 2`);
  const begun = Date.now();
  const outcomes = await Promise.allSettled([bridge.ensureBridge(), bridge.ensureBridge()]);
  for (const outcome of outcomes) {
    expect(outcome.status).toBe("rejected");
    expect(String((outcome as PromiseRejectedResult).reason)).toContain("broken install");
  }
  expect(starts()).toBe(2);
  // Well under the start deadline: a dead bridge is not waited for.
  expect(Date.now() - begun).toBeLessThan(8_000);
}, 20_000);

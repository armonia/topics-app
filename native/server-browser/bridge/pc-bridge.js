// The command `pw-remote` runs for the Rust server (src/remote_pc.rs), under Bun.
//
// The PC serves Playwright's own protocol and the engine speaks CDP, so this
// connects with playwright-core and carries the engine's messages through one
// browser CDP session. Page sessions are attached non-flattened: Playwright
// routes only its own session, so theirs travel inside `Target` messages.
const fs = require("node:fs");
const crypto = require("node:crypto");

const [out, owner] = process.argv.slice(2);
const env = process.env;
const { chromium } = require(env.TOPICS_PC_PLAYWRIGHT);
const ports = JSON.parse(env.TOPICS_PC_PORTS || "[]");

setInterval(() => { try { process.kill(Number(owner), 0); } catch { process.exit(0); } }, 1000);

/** The protocol's own words: the engine writes the method in front itself. */
const plain = (error) =>
  String((error && error.message) || error).split("\nCall log")[0]
    .replace(/^cdpSession\.send: /, "").replace(/^Protocol error \([^)]*\): /, "");

async function main() {
  // Only the listed loopback ports reach this machine, never `<loopback>`.
  const exposeNetwork = ports.flatMap((p) => [`localhost:${p}`, `127.0.0.1:${p}`]).join(",") || "localhost:9";
  const browser = await chromium.connect(env.PW_TEST_CONNECT_WS_ENDPOINT, {
    exposeNetwork,
    headers: { "x-playwright-launch-options": JSON.stringify({ headless: true, args: JSON.parse(env.TOPICS_PC_ARGS || "[]") }) },
    timeout: 60_000,
  });
  browser.on("disconnected", () => process.exit(0));
  const root = await browser.newBrowserCDPSession();
  const token = `/${crypto.randomBytes(16).toString("hex")}`;
  let engine = null;
  const reply = (message) => engine && engine.send(JSON.stringify(message));

  root.on("event", ({ method, params }) => {
    if (method === "Target.receivedMessageFromTarget") {
      const message = JSON.parse(params.message);
      message.sessionId = params.sessionId;
      reply(message);
    } else {
      reply({ method, params });
    }
  });

  const forward = async (text) => {
    const { id, method, params, sessionId } = JSON.parse(text);
    try {
      if (sessionId) {
        await root.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) });
        return;
      }
      const sent = method === "Target.attachToTarget" ? { ...params, flatten: false } : params;
      reply({ id, result: await root.send(method, sent) });
    } catch (error) {
      reply({ id, sessionId, error: { message: plain(error) } });
    }
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, self) {
      if (engine || new URL(request.url).pathname !== token || !self.upgrade(request)) return new Response("no", { status: 403 });
    },
    websocket: {
      maxPayloadLength: 256 * 1024 * 1024,
      // A dropped answer would leave its caller waiting: keep everything queued.
      backpressureLimit: 1024 * 1024 * 1024,
      idleTimeout: 0,
      open(socket) { engine = socket; },
      message(_socket, text) { void forward(String(text)); },
      close() { browser.close().finally(() => process.exit(0)); },
    },
  });
  fs.writeFileSync(`${out}.tmp`, JSON.stringify({ ws: `ws://127.0.0.1:${server.port}${token}`, pid: process.pid }));
  fs.renameSync(`${out}.tmp`, out);
}

main().catch((error) => {
  console.error(`browser bridge: ${plain(error).split("\n")[0]}`);
  process.exit(1);
});

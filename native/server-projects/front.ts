/**
 * The contract of slice S9 with the Rust library in front of Bun: the routes the
 * library claims are answered by its driver, everything else by Bun.
 *
 *   cargo build --release --manifest-path native/server-projects/Cargo.toml
 *   TOPICS_CONTRACT_SERVER_CMD='["bun","native/server-projects/front.ts"]' \
 *     TOPICS_CONTRACT_SLICE=s9 bun test ./tests/contract/slices.test.ts
 *
 * A test harness only: loopback HTTP, no WebSocket, no gate. It judges the
 * library, not the Rust server, which has no hook for this slice yet.
 * `TOPICS_PROJECTS_SLICE=0` leaves every route to Bun. With
 * `TOPICS_PROJECTS_TRACE=<file>` each route answered by Rust is appended there.
 *
 * @covers RUSTSRV-01
 */
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const port = Number(process.env.PORT);
const behind = port + 1 > 65535 ? port - 1 : port + 1;
const home = process.env.HOME ?? homedir();
const topicsHome = process.env.TOPICS_HOME || join(home, ".topics");
const stateDir = process.env.TOPICS_DATA_DIR || process.env.DATA_DIR || process.cwd();
const on = process.env.TOPICS_PROJECTS_SLICE !== "0";

const bun = Bun.spawn(["bun", "--no-env-file", "server.ts"], {
  env: { ...process.env, PORT: String(behind), BUN_PORT: String(behind), SERVER_HOST: "127.0.0.1" },
  stdout: "inherit",
  stderr: "inherit",
});
const driver = Bun.spawn(
  [join(import.meta.dir, "target/release/driver"), join(stateDir, "topics.db"), home, topicsHome, stateDir],
  { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
);
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => { driver.kill(); bun.kill(signal); });
}
void bun.exited.then((code) => process.exit(code));
void driver.exited.then((code) => { bun.kill(); process.exit(code || 1); });

const lines = (async function* () {
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of driver.stdout) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop()!;
    yield* parts;
  }
})();

interface Answer { status: number; body: unknown; refusal: boolean }

/** One question at a time: the driver answers in order. */
let queue: Promise<unknown> = Promise.resolve();
function ask(question: object): Promise<Answer | null> {
  const next = queue.then(async () => {
    driver.stdin.write(`${JSON.stringify(question)}\n`);
    await driver.stdin.flush();
    return JSON.parse((await lines.next()).value as string) as Answer | null;
  });
  queue = next.catch(() => null);
  return next;
}

// Only once Bun answers: the suite takes a listening port for a ready server.
for (;;) {
  try { await fetch(`http://127.0.0.1:${behind}/api/topics`); break; } catch { await Bun.sleep(100); }
}

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
    if (on) {
      const answer = await ask({
        method: req.method,
        path: url.pathname,
        query: url.search.slice(1),
        body: body ? new TextDecoder().decode(body) : "",
      });
      if (answer) {
        if (process.env.TOPICS_PROJECTS_TRACE) {
          appendFileSync(process.env.TOPICS_PROJECTS_TRACE, `${req.method} ${url.pathname} ${answer.status}\n`);
        }
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (!answer.refusal) headers["cache-control"] = "no-store";
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers });
      }
    }
    return fetch(`http://127.0.0.1:${behind}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body,
      redirect: "manual",
      decompress: false,
    });
  },
});

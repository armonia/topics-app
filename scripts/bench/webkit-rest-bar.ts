#!/usr/bin/env bun
/**
 * DOES THE WINDOW COME BACK TO REST AFTER A BURST OF `topic:updated`, ON WEBKIT?
 *
 * WebKitGTK runs the allocator of the macOS shell, so the web process shows what
 * Chromium's heap counter cannot: garbage collected late and pages not returned.
 * The script opens the app in MiniBrowser (through WebKitWebDriver), renames its
 * own throwaway topics many times and reads the private memory of the web process
 * from /proc before, during and after.
 *
 * Linux only, against a TEST server (never the live install): the figures are only
 * comparable between two builds on the same data, and they grow with the number
 * of topics and board cards of that data.
 *
 * Needs: apt-get install webkit2gtk-driver xvfb
 * Usage: xvfb-run -a bun run check webkit-rest -- --url http://127.0.0.1:13334
 * Exit: 0 back to rest, 1 still above the limit, 2 nothing to measure.
 *
 * @covers LEAK-06
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";

const WEBKIT_BROWSER = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser";
const DRIVER = "http://127.0.0.1:4445";

function flag(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? fallback : (process.argv[i + 1] ?? fallback);
}

const url = flag("url", "");
const EVENTS = Number(flag("events", "400"));
/** What may stay above the reading before the burst once the window is left alone. */
const MAX_REST_MB = Number(flag("max", "150"));

if (!url || process.platform !== "linux" || !existsSync(WEBKIT_BROWSER)) {
  console.log("[webkit-rest] nothing measured: needs --url of a test server and WebKitGTK on Linux");
  process.exit(2);
}

/** Private memory of every WebKit web process, in MB. */
function webProcessMB(): number {
  let kb = 0;
  for (const pid of readdirSync("/proc").filter((d) => /^\d+$/.test(d))) {
    try {
      if (!readFileSync(`/proc/${pid}/comm`, "utf8").startsWith("WebKitWebProces")) continue;
      for (const m of readFileSync(`/proc/${pid}/smaps_rollup`, "utf8").matchAll(/^Private_(?:Dirty|Clean):\s+(\d+)/gm)) {
        kb += Number(m[1]);
      }
    } catch {
      // The process ended between the listing and the read.
    }
  }
  return Math.round(kb / 1024);
}

async function send<T>(base: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`);
  return (await res.json()) as T;
}

const driver = spawn("WebKitWebDriver", ["--port=4445"], { stdio: "ignore" });
await Bun.sleep(1500);
const topics: string[] = [];
let session = "";
try {
  for (let i = 0; i < 50; i++) topics.push((await send<{ id: string }>(url, "POST", "/api/topics", { name: `rest-bar ${i}` })).id);
  const started = await send<{ value: { sessionId: string } }>(DRIVER, "POST", "/session", {
    capabilities: { alwaysMatch: { "webkitgtk:browserOptions": { binary: WEBKIT_BROWSER, args: ["--automation"] } } },
  });
  session = `/session/${started.value.sessionId}`;
  await send(DRIVER, "POST", `${session}/url`, { url });
  await Bun.sleep(30_000);
  const before = webProcessMB();
  if (before === 0) throw new Error("no web process to read");

  let peak = before;
  const sampler = setInterval(() => { peak = Math.max(peak, webProcessMB()); }, 500);
  for (let i = 0; i < EVENTS; i++) {
    await send(url, "PATCH", `/api/topics/${topics[i % topics.length]}`, { name: `rest-bar ${i} ${Date.now()}` });
    await Bun.sleep(30);
  }
  clearInterval(sampler);
  await Bun.sleep(45_000);
  const rest = webProcessMB();

  const ok = rest - before <= MAX_REST_MB;
  console.log(
    `[webkit-rest] ${ok ? "AT REST" : "STILL HIGH"}: before ${before} MB, peak ${peak} MB, ` +
      `rest ${rest} MB after ${EVENTS} events (limit +${MAX_REST_MB} MB)`,
  );
  process.exitCode = ok ? 0 : 1;
} finally {
  if (session) await send(DRIVER, "DELETE", session).catch(() => {});
  for (const id of topics) await send(url, "DELETE", `/api/topics/${id}`).catch(() => {});
  driver.kill();
}

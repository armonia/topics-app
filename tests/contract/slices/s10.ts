/**
 * S10, the browser pane: the 27 `/api/browsers/*` routes.
 *
 * No real Chromium runs. A stub that exits at once is planted where the server
 * looks first (Playwright's cache under its temporary HOME), so a route that
 * needs the browser answers what a client sees when it cannot start, the same on
 * every machine. A port that resolves the executable in another order would
 * launch the machine's own Chrome here, and go red.
 *
 * The good answers that need no Chromium come from a fake Mac pane on
 * `/ws/browser/:id`, run in a worker so that `cases` and `keep`, both
 * synchronous, can wait for it.
 *
 * NOT under contract here, all for the same reason (they need a real Chromium,
 * an S10 line of `tasks.md` of its own):
 * - the good answer of `navigate`, `snapshot`, `a11y`, `inspect`,
 *   `describe-element` and of `agent/open|observe|act|extract|screenshot|point|
 *   get-text|read-screen|eval|save-state|load-state`;
 * - `agent/point` and `agent/read-screen` go on to an external vision model.
 * Also out:
 * - `framable: true` needs a public site: loopback is refused without a fetch;
 * - `nav-error-log` only writes a line of the server log, no route reads it back;
 * - `viewers`, `console`, `site-data`, `cdp-target` and `DELETE :id` have no
 *   error branch of their own;
 * - the 500 of `forget-site` needs a state file that cannot be written.
 *
 * Today's Bun, recorded as it is: `agent/eval`, `extract`, `save-state` and
 * `load-state` answer 200 with `{ error }` when the browser cannot start, the
 * other agent routes answer 500.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { REPO, type Target } from "../target";
import type { Case } from "../cases";

/** Where the server's Playwright looks for its Chromium when HOME is the target's. */
function plantBrokenChromium(home: string): void {
  const asked = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", `process.stdout.write(require("playwright-core").chromium.executablePath())`],
    { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: home } },
  );
  const path = asked.stdout.toString();
  if (!path.startsWith(home)) throw new Error(`the stub browser would land outside the temporary home: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 1\n");
  chmodSync(path, 0o755);
}

const HOSTED = "contract-host";
const SILENT = "contract-host-silent";
const DELEGATED = "task-contract";
const HOST_URL = "http://127.0.0.1:9/host";
const MOVED_URL = "http://127.0.0.1:9/moved";

/**
 * The Mac's side: one socket per context. `HOSTED` and `SILENT` mirror their DOM
 * (only the first says where it is), `DELEGATED` only runs the agent's ops.
 * `flags[0]` is set once the panes are seen by the server, `flags[1]` once a
 * navigation sent to the host shows in `GET /api/browsers/:id`.
 */
const PANE_WORKER = `
self.onmessage = async ({ data: { base, shared, hosted, silent, delegated, url } }) => {
  const flags = new Int32Array(shared);
  const done = (i) => { Atomics.store(flags, i, 1); Atomics.notify(flags, i); };
  const until = async (id, ok) => {
    for (let n = 0; n < 500; n++) {
      const res = await fetch(base + "/api/browsers/" + id);
      if (await ok(res)) return;
      await Bun.sleep(10);
    }
    throw new Error("the pane " + id + " never showed");
  };
  const open = (id) => new Promise((ready, fail) => {
    const ws = new WebSocket(base.replace("http", "ws") + "/ws/browser/" + id + "?executor=1");
    ws.onerror = () => fail(new Error("no socket for " + id));
    ws.onopen = () => { ws.send(JSON.stringify({ type: "register_native_executor" })); ready(ws); };
    ws.onmessage = async (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.type === "host_ping") ws.send(JSON.stringify({ type: "host_pong" }));
      if (msg.type === "browser_op") ws.send(JSON.stringify({ type: "browser_op_result", opId: msg.opId, result: { cookies: 1, origins: 0 } }));
      if (msg.type === "host_nav" && msg.action === "navigate") {
        ws.send(JSON.stringify({ type: "host_page", url: msg.url, title: "moved", canGoBack: true, canGoForward: false }));
        await until(id, async (res) => res.ok && (await res.json()).url === msg.url);
        done(1);
      }
    };
  });
  const host = await open(hosted);
  host.send(JSON.stringify({ type: "native_dom_host" }));
  host.send(JSON.stringify({ type: "host_page", url, title: "host", canGoBack: false, canGoForward: false }));
  (await open(silent)).send(JSON.stringify({ type: "native_dom_host" }));
  await open(delegated);
  await until(hosted, (res) => res.status === 200);
  await until(silent, (res) => res.status === 409);
  // The delegate has no route of its own that shows it: its frame left before the others were seen.
  await Bun.sleep(50);
  done(0);
};
`;

function waitFor(flags: Int32Array, index: number, what: string): void {
  if (Atomics.wait(flags, index, 0, 20_000) === "timed-out") throw new Error(`the fake pane: ${what} did not happen`);
}

function startPanes(base: string): Int32Array {
  const shared = new SharedArrayBuffer(8);
  const flags = new Int32Array(shared);
  const worker = new Worker(URL.createObjectURL(new Blob([PANE_WORKER], { type: "application/javascript" })));
  worker.postMessage({ base, shared, hosted: HOSTED, silent: SILENT, delegated: DELEGATED, url: HOST_URL });
  // Bun has it; the DOM typing of `Worker`, which wins in the tests config, does not.
  (worker as unknown as { unref(): void }).unref();
  waitFor(flags, 0, "registration");
  return flags;
}

/** A saved session with one cookie site and one localStorage site, and the two saved logins. */
function writeStates(dataDir: string): void {
  const states = join(dataDir, "browser-state");
  for (const dir of ["contract-site", "_handles"]) mkdirSync(join(states, dir), { recursive: true });
  const cookie = { name: "sid", value: "1", domain: ".example.com", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" };
  writeFileSync(join(states, "contract-site/storage.json"), JSON.stringify({
    cookies: [cookie],
    origins: [{ origin: "https://example.org", localStorage: [{ name: "token", value: "1" }] }],
  }));
  writeFileSync(join(states, "_handles/contract-login.json"), JSON.stringify({ cookies: [cookie], origins: [] }));
}

export function cases(target: Target, _repo: string): Case[] {
  // Names are read with a placeholder target: nothing is written or started for it.
  let flags: Int32Array | null = null;
  if (target.home !== "/unused") {
    plantBrokenChromium(target.home);
    writeStates(target.dataDir);
    flags = startPanes(target.base);
  }

  const get = (name: string, path: string, match: Case["match"] = "value"): Case => ({ name, method: "GET", path, match });
  const post = (name: string, path: string, body: unknown, match: Case["match"] = "value"): Case => ({ name, method: "POST", path, body, match });
  const del = (name: string, path: string): Case => ({ name, method: "DELETE", path, match: "value" });
  const ctx = "/api/browsers/contract";
  const agent = (name: string, tool: string, body: unknown, match: Case["match"] = "value") => post(name, `${ctx}/agent/${tool}`, body, match);
  const interact = (name: string, body: unknown, match: Case["match"] = "value") => post(name, `${ctx}/interact`, body, match);
  const tab = (contextId: string, loginHandle: string, seq: number) => ({ contextId, url: HOST_URL, title: "tab", seq, loginHandle });

  return [
    // framable
    post("framable refuses a loopback page", "/api/browsers/framable", { url: "http://127.0.0.1:9/" }),
    post("framable refuses a scheme other than http", "/api/browsers/framable", { url: "about:blank" }),
    post("framable without url", "/api/browsers/framable", {}),
    { name: "framable as text", method: "POST", path: "/api/browsers/framable", body: "x", headers: { "content-type": "text/plain" }, match: "value" },
    get("framable with GET", "/api/browsers/framable"),

    // nav-error-log
    post("nav error logged", "/api/browsers/nav-error-log", { paneId: "contract", host: "example.com", code: -1003, description: "not found" }),
    post("nav error without paneId", "/api/browsers/nav-error-log", { host: "example.com", code: 1 }),
    post("nav error without host", "/api/browsers/nav-error-log", { paneId: "contract", code: 1 }),
    post("nav error without code", "/api/browsers/nav-error-log", { paneId: "contract", host: "example.com" }),

    get("viewers of a context", `${ctx}/viewers`),
    get("console of a context never opened", `${ctx}/console`),

    // site-data and forget-site, read back
    get("site data of a saved session", "/api/browsers/contract-site/site-data"),
    get("site data of nothing", `${ctx}/site-data`),
    post("forget site without names", "/api/browsers/contract-site/forget-site", {}),
    post("forget one site", "/api/browsers/contract-site/forget-site", { displayNames: ["example.com"] }),
    get("site data after forgetting", "/api/browsers/contract-site/site-data"),

    // login-state/apply
    post("login apply outside a task", `${ctx}/login-state/apply`, {}),
    post("login apply on a task tab without handle", "/api/browsers/task-contract-none/login-state/apply", {}),
    post("task tabs with saved logins", "/api/ui-state/task-browser-tabs:contract", {
      tabs: [tab(DELEGATED, "contract-login", 0), tab("task-contract-missing", "contract-missing", 1)],
    }),
    post("login apply with a handle never saved", "/api/browsers/task-contract-missing/login-state/apply", {}),
    post("login apply in the native pane", `/api/browsers/${DELEGATED}/login-state/apply`, {}),

    // GET :id
    get("context never opened", ctx),
    get("context hosted by the Mac", `/api/browsers/${HOSTED}`),
    get("context hosted, page not known yet", `/api/browsers/${SILENT}`),

    // interact: the hosted context first, then every check that precedes the browser
    post("interact navigate without url on a host", `/api/browsers/${HOSTED}/interact`, { action: "navigate" }),
    post("interact invalid input on a host", `/api/browsers/${HOSTED}/interact`, { action: "click", x: "a" }),
    post("interact click on a host", `/api/browsers/${HOSTED}/interact`, { action: "click", x: 1, y: 2 }),
    post("interact reload on a host", `/api/browsers/${HOSTED}/interact`, { action: "reload" }),
    {
      ...post("interact navigate on a host", `/api/browsers/${HOSTED}/interact`, { action: "navigate", url: MOVED_URL }),
      keep: () => waitFor(flags!, 1, "the navigation"),
    },
    get("context after the host moved", `/api/browsers/${HOSTED}`),
    interact("interact without action", {}),
    interact("interact unknown action", { action: "dance" }),
    interact("interact navigate without url", { action: "navigate" }),
    interact("interact click without point", { action: "click" }),
    interact("interact type without text", { action: "type" }),
    interact("interact keypress without key", { action: "keypress" }),
    interact("interact hover without point", { action: "hover" }),
    interact("interact evaluate without script", { action: "evaluate" }),
    interact("interact click_selector without selector", { action: "click_selector" }),
    interact("interact fill without value", { action: "fill", selector: "a" }),
    interact("interact resize without size", { action: "resize" }),
    interact("interact save_cookies without context", { action: "save_cookies" }),
    interact("interact load_cookies without context", { action: "load_cookies" }),
    interact("interact with a browser that cannot start", { action: "reload" }, "keys"),

    // navigate
    post("navigate without url", `${ctx}/navigate`, {}),
    post("navigate to a refused scheme", `${ctx}/navigate`, { url: "ftp://example.com/" }),
    post("navigate with a browser that cannot start", `${ctx}/navigate`, { url: "about:blank" }, "keys"),

    // inspect, describe-element
    post("inspect without point", `${ctx}/inspect`, {}),
    post("inspect a context never opened", `${ctx}/inspect`, { x: 1, y: 1 }),
    post("describe without point", `${ctx}/describe-element`, {}),
    post("describe in a context never opened", `${ctx}/describe-element`, { x: 1, y: 1 }),

    // agent tools: the check of the arguments, then the browser that cannot start
    agent("agent open without url", "open", {}),
    agent("agent open a refused scheme", "open", { url: "ftp://example.com/" }),
    agent("agent open", "open", { url: "about:blank" }, "keys"),
    agent("agent observe", "observe", {}, "keys"),
    agent("agent act unknown action", "act", { action: "dance" }),
    agent("agent act without ref", "act", { action: "click" }),
    agent("agent act", "act", { action: "scroll" }, "keys"),
    agent("agent extract without fields", "extract", {}),
    agent("agent extract", "extract", { fields: { title: "h1" } }, "keys"),
    agent("agent screenshot", "screenshot", {}, "keys"),
    agent("agent point without description", "point", {}),
    agent("agent point", "point", { description: "the button" }, "keys"),
    agent("agent get-text", "get-text", {}, "keys"),
    agent("agent read-screen", "read-screen", {}, "keys"),
    agent("agent eval without expression", "eval", {}),
    agent("agent eval", "eval", { expression: "1" }, "keys"),
    agent("agent save-state without handle", "save-state", {}),
    agent("agent save-state", "save-state", { handle: "contract-saved" }, "keys"),
    agent("agent load-state without handle", "load-state", {}),
    agent("agent load-state never saved", "load-state", { handle: "contract-missing" }),
    agent("agent load-state never saved outside", "load-state", { handle: "contract-login", from_external: true }),
    agent("agent load-state", "load-state", { handle: "contract-login" }, "keys"),

    // snapshot, a11y
    get("snapshot with a browser that cannot start", `${ctx}/snapshot`, "keys"),
    get("a11y with a browser that cannot start", `${ctx}/a11y`, "keys"),

    // teardown, read back
    del("forget the native pane caches", `${ctx}/cdp-target`),
    del("close a context", ctx),
    get("context after closing", ctx),
  ];
}

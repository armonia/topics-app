/**
 * S5, terminals: the terminal API, the sub-agent routes, the live terminals and
 * the environment a chat inherited.
 *
 * The PTY bridge and the shell are the server's own. The terminals whose output
 * is compared run `cat`, so the screen holds only what a case typed. The agent
 * CLI is a stub rewritten below to stay alive, so no model is ever reached.
 *
 * Not measured here, each with its reason:
 * - the 503 "standalone" answer on `/api/terminal*` and on the sub-agent routes
 *   (the first two entries of the map): it needs TOPICS_EMBEDDED in the server's
 *   environment, which `target.ts` fixes for the whole run. Only the pass-through
 *   of those two entries is recorded;
 * - the 503 of the roster warming up after a boot: a window of a few hundred ms;
 * - `spawn` on the Topics engine (the default runtime) or on a paired node: it
 *   calls a model or another machine. Only the CLI runtime runs;
 * - the 400 "bad id" of a live terminal (an id that is not valid percent
 *   encoding): `runner.ts` decodes the path to name the route and throws on it.
 *   Common change needed: fall back to the raw path there;
 * - tmux panes and Terminal.app tabs in the live terminals: programs of the
 *   machine. Only the PTYs of Topics are asked for.
 *
 * `map.ts` credits a request to the first claim of its router that matches, so
 * the gate regex of the sub-agent routes and the first live-terminals regex take
 * all of them: it keeps counting the 12 sub-agent claims and the 2 narrower
 * live-terminals ones as uncovered, although each has its cases here. Common
 * change needed: credit every claim of the router that matches.
 *
 * Behaviour of Bun recorded as it is today, to be judged outside this file:
 * - `buffer` and `screen` of an id that does not exist answer 200, empty;
 * - `resize` without cols and rows answers ok and changes nothing;
 * - a terminal created with a name answers with that name but is listed under
 *   the name of its folder (the default name of a shell session);
 * - `DELETE` writes the retirement row before it knows the session exists.
 */
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

type Lazy = {
  name: string;
  method: string;
  path: () => string;
  body?: () => unknown;
  headers?: () => Record<string, string>;
  match?: Case["match"];
  keep?: Case["keep"];
};

/** Asks the server and waits, without yielding: the getters of a case cannot await. */
function waitFor(url: string, headers: Record<string, string>, ready: string): void {
  const script = `
    const [url, headers, ready] = process.argv.slice(1);
    const ok = new Function("body", "res", "ms", "return " + ready);
    for (let i = 0; i < 200; i++) {
      const asked = performance.now();
      const res = await fetch(url, { headers: JSON.parse(headers) });
      if (ok(await res.text(), res, performance.now() - asked)) process.exit(0);
      await Bun.sleep(100);
    }
    process.exit(1);`;
  const run = Bun.spawnSync([process.execPath, "-e", script, url, JSON.stringify(headers), ready]);
  if (run.exitCode !== 0) throw new Error(`never ready: ${url} ${ready}`);
}

export function cases(target: Target, repo: string): Case[] {
  if (target.home !== "/unused") {
    const stub = join(target.home, ".local/bin/claude");
    writeFileSync(stub, `#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.220-contract-stub";; *) stty -echo 2>/dev/null; exec sleep 600;; esac\n`);
    chmodSync(stub, 0o755);
  }

  const { kept, keep } = memory();
  const auth = () => ({ authorization: `Bearer ${target.daemonToken()}` });
  const id = (name: string) => kept[name]!;

  const ask = (c: Lazy): Case => ({
    name: c.name,
    method: c.method,
    match: c.match ?? "value",
    keep: c.keep,
    get path() { return c.path(); },
    get body() { return c.body?.(); },
    get headers() { return c.headers?.(); },
  });
  const get = (name: string, path: () => string, more: Partial<Lazy> = {}) => ask({ name, method: "GET", path, ...more });
  const post = (name: string, path: () => string, body: () => unknown, more: Partial<Lazy> = {}) => ask({ name, method: "POST", path, body, ...more });

  const sessions = "/api/terminal/sessions";
  const session = (name: string, tail = "") => () => `${sessions}/${id(name)}${tail}`;
  const unknown = "00000000-0000-4000-8000-000000000000";
  const rosterReady = () => {
    waitFor(target.base + sessions, {}, `res.headers.has("x-roster-reconciled")`);
    return sessions;
  };
  /** The buffer of a `cat` terminal, once the marker came back from it. */
  const echoed = (name: string, marker: string) => () => {
    const path = `${sessions}/${id(name)}/buffer`;
    waitFor(target.base + path, auth(), `body.includes(${JSON.stringify(JSON.stringify(marker).slice(1, -1))})`);
    return path;
  };
  /**
   * `park` answers before the shell is dead, and until the bridge drops it a revive
   * gets "already exists" (500). The bridge holds a buffer for as long as it holds
   * the session: wait for the prompt before the park, so that empty afterwards means
   * gone. An empty answer after a full second is the server giving up on the bridge.
   * The waits belong in the `body` of a case: `path` is read again after the answer.
   */
  const buffered = (name: string, ready: string) => () => {
    waitFor(`${target.base}${sessions}/${id(name)}/buffer`, auth(), ready);
    return {};
  };
  const hasOutput = `JSON.parse(body).buffer !== ""`;
  const isGone = `JSON.parse(body).buffer === "" && ms < 900`;
  const cat = (name: string) => () => ({ name, command: "cat", cwd: repo, cols: 80, rows: 24 });

  /** `busy` is true for 1.5 s after a prompt or an echo the server saw late: the speed of the machine, not an answer. */
  const roster = { keep: (rows: any) => { for (const row of rows) if (typeof row.busy === "boolean") row.busy = "<boolean>"; } };

  const parent = "/api/sessions/contract-parent/agents";
  const agent = (tail: string, child = () => id("agent")) => () => `${parent}/${child()}/${tail}`;

  return [
    // Terminals: create.
    post("create with a command but no token", rosterReady, cat("refused")),
    post("create a terminal", () => sessions, cat("contract one"), { headers: auth, keep: keep("one", (b) => b.id) }),
    post("create through the older path", () => "/api/terminal/create", cat("contract two"), { headers: auth, keep: keep("two", (b) => b.id) }),
    post("the older path with a command but no token", () => "/api/terminal/create", cat("refused")),
    post("create a shell", () => sessions, () => ({ name: "contract shell", cwd: repo }), { keep: keep("shell", (b) => b.id) }),
    get("roster after the creations", () => sessions, roster),
    get("the terminal api has no root", () => "/api/terminal"),

    // Type, then read what was typed.
    post("send without a token", session("one", "/send"), () => ({ input: "nothing" })),
    post("send to no terminal", () => `${sessions}/${unknown}/send`, () => ({ input: "nothing" }), { headers: auth }),
    post("send nothing", session("one", "/send"), () => ({}), { headers: auth }),
    post("send a line", session("one", "/send"), () => ({ input: "contract-line\r" }), { headers: auth }),
    get("buffer after the line", echoed("one", "contract-line\r\ncontract-line"), { headers: auth }),
    get("buffer without a token", session("one", "/buffer")),
    get("buffer of no terminal", () => `${sessions}/${unknown}/buffer`, { headers: auth }),
    get("screen after the line", session("one", "/screen"), { headers: auth }),
    get("screen without a token", session("one", "/screen")),
    get("screen of no terminal", () => `${sessions}/${unknown}/screen`, { headers: auth }),

    // Resize, and read the size back from the screen.
    post("resize", session("one", "/resize"), () => ({ cols: 100, rows: 30 })),
    get("screen after the resize", session("one", "/screen"), { headers: auth }),
    post("resize through the older path", () => `/api/terminal/${id("one")}/resize`, () => ({ cols: 90, rows: 20 })),
    get("screen after the older resize", session("one", "/screen"), { headers: auth }),
    post("resize without a size", session("one", "/resize"), () => ({})),
    post("resize no terminal", () => `${sessions}/${unknown}/resize`, () => ({ cols: 80, rows: 24 })),
    post("older resize of no terminal", () => `/api/terminal/${unknown}/resize`, () => ({ cols: 80, rows: 24 })),

    // Live terminals.
    get("live screen", () => `/api/live-terminals/topics%3A${id("one")}/screen`),
    get("live screen of no terminal", () => "/api/live-terminals/topics%3Anone/screen"),
    post("live send", () => `/api/live-terminals/topics%3A${id("one")}/send`, () => ({ text: "from-live" })),
    get("buffer after the live send", echoed("one", "from-live\r\nfrom-live"), { headers: auth }),
    post("live send of nothing", () => `/api/live-terminals/topics%3A${id("one")}/send`, () => ({ text: "", enter: false })),
    post("live send too long", () => `/api/live-terminals/topics%3A${id("one")}/send`, () => ({ text: "x".repeat(16_001) })),
    post("live send to no terminal", () => "/api/live-terminals/topics%3Anone/send", () => ({ text: "nothing" })),

    // Rename.
    ask({ name: "rename", method: "PATCH", path: session("two"), body: () => ({ name: "  contract \n renamed " }) }),
    get("roster after the rename", () => sessions, roster),
    ask({ name: "rename with a body that is not JSON", method: "PATCH", path: session("two"), body: () => "{not json" }),
    ask({ name: "rename without a name", method: "PATCH", path: session("two"), body: () => ({}) }),
    ask({ name: "rename to blanks", method: "PATCH", path: session("two"), body: () => ({ name: "   " }) }),
    ask({ name: "rename no terminal", method: "PATCH", path: () => `${sessions}/${unknown}`, body: () => ({ name: "nobody" }) }),

    // Park (the test door: what a restart leaves), revive, reload.
    post("revive no dormant session", () => `${sessions}/${unknown}/revive`, () => ({})),
    post("revive a live one", session("shell", "/revive"), () => ({})),
    post("park the shell", () => `/api/test/terminal/${id("shell")}/park`, buffered("shell", hasOutput)),
    get("dormant after the park", () => `${sessions}/dormant`),
    post("revive the parked one", session("shell", "/revive"), buffered("shell", isGone)),
    get("dormant after the revive", () => `${sessions}/dormant`),
    get("roster after the revive", () => sessions, { match: "shape" }),
    post("reload", session("shell", "/reload"), () => ({})),
    get("roster after the reload", () => sessions, { match: "shape" }),
    post("reload no terminal", () => `${sessions}/${unknown}/reload`, () => ({})),

    // Delete.
    ask({ name: "delete", method: "DELETE", path: session("shell") }),
    ask({ name: "delete through the older path", method: "DELETE", path: () => `/api/terminal/${id("two")}` }),
    get("roster after the deletions", () => sessions, roster),
    ask({ name: "delete no terminal", method: "DELETE", path: () => `${sessions}/${unknown}` }),
    ask({ name: "older delete of no terminal", method: "DELETE", path: () => `/api/terminal/${unknown}` }),

    // Sub-agents of a parent that is neither a chat nor a terminal.
    get("agents without a token", () => parent),
    get("agents, none yet", () => parent, { headers: auth }),
    post("spawn without a token", () => `${parent}/spawn`, () => ({ prompt: "nothing" })),
    post("spawn without a prompt", () => `${parent}/spawn`, () => ({}), { headers: auth }),
    post("spawn in a folder that is not there", () => `${parent}/spawn`, () => ({ prompt: "nothing", cwd: join(repo, "missing") }), { headers: auth }),
    post("spawn on the CLI", () => `${parent}/spawn`, () => ({ prompt: "Say nothing.", name: "contract child", cwd: repo, runtime: "claude-code" }), { headers: auth, keep: keep("agent", (b) => b.agentId) }),
    get("agents with a live child", () => parent, { headers: auth, match: "shape" }),
    get("read the child", agent("read"), { headers: auth, match: "shape" }),
    get("read without a token", agent("read")),
    get("read no child", agent("read", () => unknown), { headers: auth }),
    get("wait one leg", () => `${agent("wait")()}?legMs=100`, { headers: auth }),
    get("release the wait", () => `${agent("wait")()}?release=1`, { headers: auth }),
    get("wait without a token", agent("wait")),
    get("wait for no child", agent("wait", () => unknown), { headers: auth }),
    post("send to the child", agent("send"), () => ({ input: "go on" }), { headers: auth }),
    post("send nothing to the child", agent("send"), () => ({}), { headers: auth }),
    post("send to a child without a token", agent("send"), () => ({ input: "go on" })),
    post("send to no child", agent("send", () => unknown), () => ({ input: "go on" }), { headers: auth }),
    post("stop without a token", agent("stop"), () => ({})),
    post("stop another parent's child", () => `/api/sessions/contract-other/agents/${id("agent")}/stop`, () => ({}), { headers: auth }),
    post("stop the child", agent("stop"), () => ({}), { headers: auth }),
    get("agents after the stop", () => parent, { headers: auth }),
    post("stop no child", agent("stop", () => unknown), () => ({}), { headers: auth }),

    // What a chat inherited.
    post("a chat of the fixture project", () => "/api/topics", () => ({ name: "contract environment", projectPath: repo }), { match: "keys", keep: keep("topic", (b) => b.id) }),
    get("environment of the chat", () => `/api/topics/${id("topic")}/environment`),
    get("environment of no chat", () => `/api/topics/${unknown}/environment`),

    ask({ name: "delete the last terminal", method: "DELETE", path: session("one") }),

    // A child in a worktree of its own (WORKTREE-14). The generated names make the answer a shape.
    post("isolated spawn from a folder of no project", () => `${parent}/spawn`, () => ({ prompt: "nothing", cwd: repo, runtime: "claude-code", isolation: "worktree" }), { headers: auth }),
    post("register the project", () => "/api/projects", () => ({ name: "contract", path: repo }), { match: "shape" }),
    post("isolated spawn", () => `${parent}/spawn`, () => ({ prompt: "Say nothing.", name: "isolated child", cwd: repo, runtime: "claude-code", isolation: "worktree" }), {
      headers: auth, match: "shape", keep: (b) => { if (b.cwd === repo || !b.branch) throw new Error(`not isolated: ${b.cwd} ${b.branch}`); kept.isolated = b.agentId; },
    }),
    post("stop the isolated child", agent("stop", () => id("isolated")), () => ({}), { headers: auth, match: "shape" }),
  ];
}

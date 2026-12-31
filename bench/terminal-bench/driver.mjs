// Runs inside the task container, with the node of the bundle: hands the task to
// the Topics server the way one of its three arms does, and waits for the end.
//
//   node driver.mjs <config.json>
//   { arm: "chat"|"channel"|"card", instruction, cwd, model, effort, out, port, system }
//
// Writes in `out`: usage.json (rewritten every ten seconds, so a task cut by its
// time limit still has the tokens spent so far) and done.json (how it ended).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** What `services/channels` leaves out of its chats (`FUORI`, engine.rs). */
export const CHANNEL_OFF = ["user:CLAUDE.md", "template:AGENTS.md", "synthetic:topic-switch-directory", "synthetic:goal-hint"];
/** A card with one of these chips still has, or is owed, a turn. */
const CARD_ACTIVE = new Set(["queued", "starting", "working", "waiting"]);

// ------------------------------------------------------------------- the folder

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "safe.directory=*",
    "-c", "user.name=bench", "-c", "user.email=bench@example.invalid", ...args],
  { cwd, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "pipe"] });

/**
 * A card works in a worktree, so the task folder has to be a repository with
 * everything committed. What is done here is undone by `carry`.
 */
export function prepare(cwd) {
  const own = !fs.existsSync(path.join(cwd, ".git"));
  let head = null;
  let index = null;
  if (own) git(cwd, "init", "-q", "-b", "main");
  else {
    try { head = git(cwd, "rev-parse", "--verify", "-q", "HEAD").trim(); } catch { /* a repository without a commit */ }
    const file = path.resolve(cwd, git(cwd, "rev-parse", "--git-path", "index").trim());
    if (fs.existsSync(file)) index = { file, bytes: fs.readFileSync(file) };
  }
  const dirty = own || !head || git(cwd, "status", "--porcelain").trim() !== "";
  if (dirty) {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "--allow-empty", "-m", "Task as given");
  }
  const base = git(cwd, "rev-parse", "HEAD").trim();
  // A folder that is itself a repository reaches the worktree empty.
  const nested = git(cwd, "ls-files", "-s").split("\n").filter((l) => l.startsWith("160000 ")).map((l) => l.split("\t")[1]);
  return { cwd, own, head, index, dirty, base, nested };
}

/** The folder of `branch` among the worktrees of the repository in `cwd`. */
export function worktreeOf(cwd, branch) {
  const found = git(cwd, "worktree", "list", "--porcelain").split("\n\n")
    .find((w) => w.split("\n").includes(`branch refs/heads/${branch}`));
  if (!found) throw new Error(`no worktree of ${branch}: the delivery cannot be carried back`);
  return found.split("\n")[0].slice("worktree ".length);
}

// A git that was just told to commit may still be tidying its folder.
const remove = (file) => fs.rmSync(file, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });

/**
 * What landing the card would do: the files that differ between the task as given
 * and the card's worktree (committed or not, ignored ones left out) go into the
 * task folder. A repository of the task that was clean also takes the commits.
 */
export function carry(prepared, tree) {
  const { cwd, own, head, index, dirty, base } = prepared;
  const files = [];
  if (tree && fs.existsSync(tree)) {
    git(tree, "add", "-A");
    if (git(tree, "status", "--porcelain").trim()) git(tree, "commit", "-q", "-m", "Left uncommitted by the card");
    const tip = git(tree, "rev-parse", "HEAD").trim();
    const changed = git(tree, "diff", "--no-renames", "--name-status", "-z", base, tip).split("\0");
    for (let i = 0; i + 1 < changed.length; i += 2) {
      const [status, file] = [changed[i], changed[i + 1]];
      const [from, to] = [path.join(tree, file), path.join(cwd, file)];
      files.push(file);
      if (status === "D") { remove(to); continue; }
      if (fs.lstatSync(from).isDirectory()) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      remove(to);
      fs.cpSync(from, to, { verbatimSymlinks: true, preserveTimestamps: true });
    }
    if (!own && !dirty && git(cwd, "rev-parse", "HEAD").trim() === base) git(cwd, "reset", "-q", tip);
  }
  restore({ cwd, own, head, index, dirty, base });
  return files;
}

/** Takes away the commit, or the whole repository, that `prepare` added. */
function restore({ cwd, own, head, index, dirty, base }) {
  if (own) return remove(path.join(cwd, ".git"));
  if (!dirty || git(cwd, "rev-parse", "HEAD").trim() !== base) return;
  if (head) git(cwd, "update-ref", "HEAD", head);
  else git(cwd, "update-ref", "-d", "HEAD");
  if (index) fs.writeFileSync(index.file, index.bytes);
  else git(cwd, "read-tree", "--empty");
}

// ------------------------------------------------------------------- the server

function client(port) {
  // Not `fetch`: it drops an answer that says nothing for five minutes, and a
  // long command of the agent is silent for longer.
  const ask = (method, route, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, method, path: route, agent: false,
      headers: data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {} }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(data);
  });
  const json = async (method, route, body) => {
    const r = await ask(method, route, body);
    if (r.status >= 300) throw new Error(`${method} ${route}: ${r.status} ${r.text.slice(0, 400)}`);
    return JSON.parse(r.text);
  };
  return { ask, json };
}

/** Tokens of every session of this server, sub-agents included; null when it measured none. */
export function total({ sessions }) {
  if (!sessions.length) return null;
  const sum = (key) => sessions.reduce((n, s) => n + (s[key] || 0), 0);
  return { input: sum("inputTokens"), output: sum("outputTokens"), cacheRead: sum("cacheReadTokens"),
    cacheWrite: sum("cacheWriteTokens"), sessions: sessions.length };
}

/**
 * How the last turn of a chat ended, from its history: "error" is a failure of the
 * provider or of the server, not a wrong answer. The stream of the chat does not say it.
 */
export function lastTurn({ messages }) {
  const last = messages.findLast((m) => m.role === "assistant");
  return { turnEnd: last?.endReason ?? null, turnCause: last?.blocks?.findLast?.((b) => b.kind === "error")?.text ?? null };
}

// --------------------------------------------------------------------- the arms

async function talk(cfg, { ask, json }) {
  const channel = cfg.arm === "channel";
  const topic = await json("POST", "/api/topics", {
    name: "tbench", provider: "topics", model: cfg.model, projectPath: cfg.cwd,
    ...(cfg.effort ? { effort: cfg.effort } : {}),
    ...(channel ? { systemPrompt: cfg.system, disabledContextSources: CHANNEL_OFF } : {}),
  });
  const body = {
    sessionKey: topic.sessionKey, dispatched: true,
    messages: [{ role: "user", content: cfg.instruction }],
    ...(channel
      ? { clientMessageId: "tbench-0", sender: { channel: "whatsapp", id: "10000000000@s.whatsapp.net", name: "Someone", owner: true, kind: "person" } }
      : { provider: "topics", model: cfg.model, contextMode: "full" }),
  };
  // The provider needs a few seconds after boot; a refusal before any frame ran no tool, so it is safe to retry.
  for (let attempts = 1; ; attempts++) {
    const { status, text } = await ask("POST", "/api/chat", body);
    fs.writeFileSync(path.join(cfg.out, "chat.sse"), text);
    const done = text.includes("data: [DONE]");
    const ran = /"type":"(tool|text|delta|content)/.test(text);
    if (done || ran || attempts === 30) {
      const history = await json("GET", `/api/history/${encodeURIComponent(topic.sessionKey)}`);
      return { done, attempts, error: status >= 300 || !text.startsWith("data:") ? text.slice(0, 500) : null, ...lastTurn(history) };
    }
    await sleep(5000);
  }
}

async function card(cfg, { json }) {
  const prepared = prepare(cfg.cwd);
  await json("POST", "/api/projects", { name: "tbench", path: cfg.cwd });
  const listed = await json("GET", "/api/all-boards/projects");
  const project = Object.values(listed).filter(Array.isArray).flat().find((p) => p.path === cfg.cwd);
  const board = project?.projectId ?? project?.id;
  if (!board) throw new Error(`no board for ${cfg.cwd}: ${JSON.stringify(listed).slice(0, 300)}`);
  // The name a card has in production: the server gives it to its own engine when that engine knows the model.
  await json("PATCH", "/api/all-boards/settings", { autoDispatch: true, dispatchModel: `claude-code:${cfg.model}` });
  if (cfg.effort) await json("PATCH", `/api/boards/${board}/settings`, { dispatchEffort: cfg.effort });
  const made = await json("POST", `/api/boards/${board}/tasks`, { text: "Do the work in the description", description: cfg.instruction });
  const id = made.task?.id ?? made.id;
  const route = `/api/boards/${board}/tasks/${id}`;
  await json("PATCH", route, { status: "todo" });
  // In review the agent has delivered; parked, with no turn owed, it never will.
  const queued = Date.now();
  let queueSeconds = null;
  let task;
  for (let still = 0; still < 3; ) {
    await sleep(2000);
    task = (await json("GET", route)).task;
    fs.writeFileSync(path.join(cfg.out, "card.json"), JSON.stringify(task));
    if (queueSeconds === null && task.status !== "todo") queueSeconds = (Date.now() - queued) / 1000;
    const over = !CARD_ACTIVE.has(task.dispatchState) && (task.status !== "todo" || task.dispatchState === "failed");
    still = over && task.status !== "in_progress" ? still + 1 : 0;
  }
  const delivered = task.status === "review" || task.status === "done";
  // Landing is what puts the work where the check looks: a card that did not deliver lands nothing.
  const files = carry(prepared, delivered ? worktreeOf(cfg.cwd, task.deliveryBranch) : null);
  const history = task.assignedTopicId ? await json("GET", `/api/history/topic:${task.assignedTopicId.slice(0, 8)}`) : { messages: [] };
  fs.writeFileSync(path.join(cfg.out, "card-history.json"), JSON.stringify(history));
  return { done: delivered, attempts: task.dispatchAttempts ?? 0, error: null, ...lastTurn(history), delivered,
    cardError: task.dispatchError ?? null, carried: files.length, nestedRepos: prepared.nested, queueSeconds };
}

async function main(cfg) {
  const write = (name, obj) => {
    const file = path.join(cfg.out, name);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(obj));
    fs.renameSync(`${file}.tmp`, file);
  };
  const t0 = Date.now();
  const api = client(cfg.port);
  const seconds = () => (Date.now() - t0) / 1000;
  const measure = async () => {
    const usage = total(await api.json("GET", "/api/usage/sessions"));
    if (usage) write("usage.json", usage);
    return usage;
  };
  let ticker;
  try {
    for (;;) {
      try { if ((await api.ask("GET", "/api/usage/sessions")).status === 200) break; } catch { /* not up yet */ }
      if (seconds() > 180) throw new Error("server not up after 180 s");
      await sleep(500);
    }
    ticker = setInterval(() => void measure().catch(() => {}), 10_000);
    const ended = await (cfg.arm === "card" ? card : talk)(cfg, api);
    clearInterval(ticker);
    // The server counts what its own engine runs. A card that fell back to the `claude` program has no count here.
    const measured = await measure();
    // Calls the server makes for itself, such as choosing the machine of a card: paid, and in no session.
    const side = (await api.json("GET", "/api/usage/projects")).sideCalls;
    const sideTokens = side.byPurpose.reduce((n, p) => n + (p.tokens || 0), 0);
    write("done.json", { ...ended, unmeasured: !measured, sideCalls: side.calls, sideTokens, seconds: seconds() });
  } catch (e) {
    clearInterval(ticker);
    await measure().catch(() => {});
    write("done.json", { done: false, error: String(e?.stack ?? e), seconds: seconds() });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  await main(JSON.parse(fs.readFileSync(process.argv[2], "utf8")));
}

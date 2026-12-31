/**
 * A message the server holds (project pause, machine ceiling) that comes due
 * while its chat is working: it waits in the chat's line, however long the turn
 * lasts, and arrives once, from whoever sent it. The turn here lasts longer than
 * any timed retry, and in one case the server is killed in the middle.
 *
 * @covers CHAT-QUEUE-10, USAGE-32, RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectIdForPath } from "../../shared/board-base";
import { startTarget, type Target } from "./target";

const dir = mkdtempSync(join(tmpdir(), "contract-held-"));
const asked = join(dir, "asked.log");
/** A turn asked to "keep busy <tag>" ends once `finish-<tag>` exists. */
const finish = (tag: string) => join(dir, `finish-${tag}`);
/** Longer than the thirty seconds a held message was retried for. */
const LONG_TURN_MS = 36_000;

const CLI = `#!/bin/sh
case "$1" in --version|-v) echo "2.1.358-contract-stub"; exit 0;; esac
case "$*" in *"--input-format stream-json"*) ;; *) exit 0;; esac
for word in "$@"; do
  case "$before" in --session-id|--resume) session="$word";; esac
  before="$word"
done
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue;; esac
  printf '%s\\n' "$line" >> '${asked}'
  say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"contract","tools":[]}'
  case "$line" in *"keep busy "*)
    tag=$(printf '%s' "$line" | sed -n 's/.*keep busy \\([a-z0-9]*\\).*/\\1/p')
    n=0; while [ ! -f '${dir}'/finish-"$tag" ] && [ "$n" -lt 1800 ]; do sleep 0.1; n=$((n+1)); done;;
  esac
  say '{"type":"assistant","session_id":"'"$session"'","message":{"id":"m1","role":"assistant","model":"contract","content":[{"type":"text","text":"noted"}],"usage":{"input_tokens":1,"output_tokens":1}}}'
  say '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","num_turns":1,"stop_reason":"end_turn","result":"noted","duration_ms":1,"total_cost_usd":0}'
done
`;

const cliPath = (target: Target) => join(target.home, ".local/bin/claude");

async function start(env: Record<string, string> = {}): Promise<Target> {
  const target = await startTarget({ env });
  writeFileSync(cliPath(target), CLI);
  chmodSync(cliPath(target), 0o755);
  return target;
}

/** The CLI outlives the server's process group. */
function killAgents(target: Target): void {
  try { execFileSync("pkill", ["-KILL", "-f", cliPath(target)], { stdio: "ignore" }); } catch { /* none */ }
}

function client(target: () => Target) {
  async function api(path: string, body?: unknown, method = "POST"): Promise<any> {
    const res = await fetch(target().base + path, body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${path} answered ${res.status} ${(await res.text()).slice(0, 500)}`);
    return res.json();
  }
  async function send(sessionKey: string, content: string, key: string, extra: Record<string, unknown> = {}): Promise<{ status: number; code?: string }> {
    const res = await fetch(`${target().base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], clientMessageId: key, ...extra }),
    });
    if (res.status === 200) { void res.text().catch(() => {}); return { status: 200 }; }
    return { status: res.status, code: ((await res.json()) as { code?: string }).code };
  }
  async function until(what: string, done: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
    const end = Date.now() + ms;
    while (!(await done())) {
      if (Date.now() > end) throw new Error(`${what} did not happen; server said:\n${target().log().slice(-8000)}`);
      await Bun.sleep(100);
    }
  }
  async function chat(name: string, extra: Record<string, unknown> = {}): Promise<string> {
    const { id, sessionKey } = await api("/api/topics", { name, ...extra });
    await api(`/api/topics/${id}`, { provider: "claude-code" }, "PATCH");
    return sessionKey;
  }
  const rows = async (sessionKey: string): Promise<any[]> => (await api(`/api/history/${encodeURIComponent(sessionKey)}`)).messages;
  return { api, send, until, chat, rows };
}

const requests = (): string[] => (existsSync(asked) ? readFileSync(asked, "utf8").split("\n").filter(Boolean) : []);
const times = (haystack: string, needle: string) => haystack.split(needle).length - 1;
const sender = { channel: "whatsapp", id: "39333", name: "Ada" };

/** One row of the held words, by their sender, and the model read them once. */
async function arrivedOnce(rows: any[], words: string): Promise<void> {
  const written = rows.filter((r) => r.role === "user" && r.content.includes(words));
  expect(written.map((r) => r.content)).toEqual([words]);
  expect(written[0].blocks?.[0]?.route?.from?.name, JSON.stringify(written[0])).toBe(sender.name);
  const read = requests().filter((r) => r.includes(words));
  expect(read.length).toBe(1);
  expect(times(read[0]!, words)).toBe(1);
}

describe("a message the project pause held", () => {
  let target: Target;
  const { api, send, until, chat, rows } = client(() => target);

  beforeAll(async () => { target = await start(); }, 120_000);
  afterAll(async () => {
    for (const tag of ["pause", "five", "restart"]) writeFileSync(finish(tag), "");
    await target?.stop();
    if (target) killAgents(target);
  }, 60_000);

  // A model of its own: the person's next turn does not carry it.
  const apart = { sender, model: "contract-held" };

  /** The chat of a paused project. */
  async function pausedChat(tag: string): Promise<{ sessionKey: string; words: string; projectId: string }> {
    const path = join(target.home, "projects", `held-${tag}`);
    mkdirSync(path, { recursive: true });
    await api("/api/projects", { name: `Held ${tag}`, path });
    // The id the quota brake weighs, not the registry's.
    const projectId = projectIdForPath(path);
    const sessionKey = await chat(`Held ${tag}`, { projectPath: path });
    await api(`/api/projects/${projectId}/quota/hold`, {});
    return { sessionKey, words: `held words of ${tag}.`, projectId };
  }

  /** One held message there, then a person's turn that leaves it waiting. */
  async function heldThenBusy(tag: string): Promise<{ sessionKey: string; words: string; projectId: string }> {
    const { sessionKey, words, projectId } = await pausedChat(tag);
    expect(await send(sessionKey, words, `${tag}-held`, apart)).toEqual({ status: 202, code: "project_paused" });
    expect((await send(sessionKey, `keep busy ${tag}`, `${tag}-busy`)).status).toBe(200);
    await until("the turn", () => requests().some((r) => r.includes(`keep busy ${tag}`)));
    return { sessionKey, words, projectId };
  }

  test("it shows in its chat with the reason, and a person's turn carries it, once", async () => {
    const { sessionKey, words, projectId } = await pausedChat("shown");
    const marks = async () => (await rows(sessionKey)).filter((r) => r.content === words).map((r) => (r.blocks ?? []).filter((b: any) => b.kind === "held"));
    expect(await send(sessionKey, words, "shown-held", { sender })).toEqual({ status: 202, code: "project_paused" });
    expect(await marks()).toEqual([[{ kind: "held", reason: "project-paused" }]]);
    expect((await send(sessionKey, "where is my request?", "shown-person")).status).toBe(200);
    await until("the person's turn", () => requests().some((r) => r.includes("where is my request?")));
    expect(requests().find((r) => r.includes("where is my request?"))).toContain(words);
    await api(`/api/projects/${projectId}/quota/continue`, {});
    await Bun.sleep(7_000);
    await arrivedOnce(await rows(sessionKey), words);
    expect(await marks()).toEqual([[]]);
    // Delivered, no later turn carries it again.
    expect((await send(sessionKey, "and after that?", "shown-next")).status).toBe(200);
    await until("the next turn", () => requests().some((r) => r.includes("and after that?")));
    await arrivedOnce(await rows(sessionKey), words);
  }, 60_000);

  test("the chat stays busy longer than any retry: it arrives at the turn's end, once", async () => {
    const { sessionKey, words, projectId } = await heldThenBusy("pause");
    await api(`/api/projects/${projectId}/quota/continue`, {});
    await Bun.sleep(LONG_TURN_MS);
    expect(requests().some((r) => r.includes(words))).toBe(false);
    writeFileSync(finish("pause"), "");
    await until("the held message", () => requests().some((r) => r.includes(words)));
    await Bun.sleep(7_000);
    await arrivedOnce(await rows(sessionKey), words);
  }, 120_000);

  test("five held for one busy chat enter together, in the order held, each once", async () => {
    const { sessionKey, words, projectId } = await heldThenBusy("five");
    const all = [words, ...[2, 3, 4, 5].map((n) => `held words number ${n}.`)];
    for (const [n, more] of all.slice(1).entries()) {
      expect(await send(sessionKey, more, `five-held-${n}`, apart)).toEqual({ status: 202, code: "project_paused" });
    }
    await api(`/api/projects/${projectId}/quota/continue`, {});
    await Bun.sleep(7_000);
    expect(requests().some((r) => r.includes(words))).toBe(false);
    writeFileSync(finish("five"), "");
    await until("the held messages", () => requests().some((r) => r.includes(all[4]!)));
    await Bun.sleep(7_000);
    const carrying = requests().filter((r) => all.some((w) => r.includes(w)));
    expect(carrying.length, "one turn for all of them").toBe(1);
    expect(all.map((w) => times(carrying[0]!, w))).toEqual([1, 1, 1, 1, 1]);
    const written = (await rows(sessionKey)).filter((r) => r.role === "user" && all.includes(r.content));
    expect(written.map((r) => r.content)).toEqual(all);
  }, 120_000);

  test("the server dies right after the 202: the message is still there", async () => {
    const { sessionKey, words, projectId } = await heldThenBusy("restart");
    process.kill(-target.pid, "SIGKILL");
    killAgents(target);
    await until("the server stops", () => fetch(`${target.base}/api/topics`).then(() => false, () => true));
    writeFileSync(finish("restart"), "");
    target.relaunch();
    await until("the server is back", () => fetch(`${target.base}/api/topics`).then((r) => r.ok, () => false), 90_000);
    const shown = (await rows(sessionKey)).filter((r) => r.content === words);
    expect(shown.map((r) => (r.blocks ?? []).filter((b: any) => b.kind === "held"))).toEqual([[{ kind: "held", reason: "project-paused" }]]);
    await api(`/api/projects/${projectId}/quota/continue`, {});
    await until("the held message", () => requests().some((r) => r.includes(words)), 60_000);
    await Bun.sleep(7_000);
    await arrivedOnce(await rows(sessionKey), words);
  }, 180_000);
});

describe("a message the machine ceiling held", () => {
  let target: Target;
  const { send, until, chat, rows } = client(() => target);

  // The ceiling is off on an e2e server: this one asks for it, one turn at a time.
  beforeAll(async () => { target = await start({ TOPICS_E2E: "0", TOPICS_MAX_ACTIVE_TURNS: "1" }); }, 120_000);
  afterAll(async () => {
    for (const tag of ["other", "ceiling", "rival", "working"]) writeFileSync(finish(tag), "");
    await target?.stop();
    if (target) killAgents(target);
  }, 60_000);

  test("its turn comes while the chat is busy: it waits in line, and only then leaves the disk", async () => {
    const other = await chat("Ceiling other");
    const sessionKey = await chat("Ceiling held");
    expect((await send(other, "keep busy other", "other-busy")).status).toBe(200);
    await until("the other turn", () => requests().some((r) => r.includes("keep busy other")));
    const words = "held words of ceiling.";
    // A model of its own: the person's next turn does not carry it.
    expect(await send(sessionKey, words, "ceiling-held", { sender, model: "contract-held" })).toMatchObject({ status: 202, code: "machine_busy" });
    expect((await send(sessionKey, "keep busy ceiling", "ceiling-busy")).status).toBe(200);
    await until("the turn", () => requests().some((r) => r.includes("keep busy ceiling")));
    writeFileSync(finish("other"), "");
    await Bun.sleep(LONG_TURN_MS);
    expect(requests().some((r) => r.includes(words))).toBe(false);
    writeFileSync(finish("ceiling"), "");
    await until("the held message", () => requests().some((r) => r.includes(words)));
    await Bun.sleep(7_000);
    await arrivedOnce(await rows(sessionKey), words);
  }, 120_000);

  test("five held while the chat works and the machine is full: one turn takes them all when a place frees", async () => {
    const sessionKey = await chat("Ceiling five");
    const rival = await chat("Ceiling rival");
    // A person's turn is never gated: the chat works, then another one fills the machine past its one place.
    expect((await send(sessionKey, "keep busy working", "working-busy")).status).toBe(200);
    await until("the chat's turn", () => requests().some((r) => r.includes("keep busy working")));
    expect((await send(rival, "keep busy rival", "rival-busy")).status).toBe(200);
    await until("the rival turn", () => requests().some((r) => r.includes("keep busy rival")));
    const all = [1, 2, 3, 4, 5].map((n) => `full machine words number ${n}.`);
    for (const [n, words] of all.entries()) {
      expect(await send(sessionKey, words, `full-${n}`, { sender, deliverWhenIdle: true })).toEqual({ status: 202, code: "queued_until_idle" });
    }
    const carrying = () => requests().filter((r) => all.some((w) => r.includes(w)));
    // The chat is free again, the machine is not.
    writeFileSync(finish("working"), "");
    await Bun.sleep(7_000);
    expect(carrying()).toEqual([]);
    writeFileSync(finish("rival"), "");
    await until("the held messages", () => requests().some((r) => r.includes(all[4]!)), 60_000);
    await Bun.sleep(7_000);
    expect(carrying().length, "one turn for all of them").toBe(1);
    expect(all.map((w) => times(carrying()[0]!, w))).toEqual([1, 1, 1, 1, 1]);
    const written = (await rows(sessionKey)).filter((r) => r.role === "user" && all.includes(r.content));
    expect(written.map((r) => r.content)).toEqual(all);
  }, 180_000);
});

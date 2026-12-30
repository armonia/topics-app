/**
 * The server alone is killed, and the agent CLI lives on with the turn it was
 * in: what the server restarts with is a copy on disk of a message the CLI may
 * already hold. The CLI is a script of this file: it logs every user line it is
 * given, holds a steered one until told, says it read it (`command_lifecycle`)
 * or gives it back to `cancel_async_message`.
 *
 * @covers CHAT-QUEUE-08, CHAT-QUEUE-10, RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

const dir = mkdtempSync(join(tmpdir(), "contract-server-only-"));
const asked = join(dir, "asked.log");
/** The CLI goes past its first tool once this exists. */
const go = join(dir, "go");
/** The turn ends once this exists. */
const gate = join(dir, "finish");

const CLI = `#!/bin/sh
case "$1" in --version|-v) echo "2.1.358-contract-stub"; exit 0;; esac
case "$*" in *"--input-format stream-json"*) ;; *) exit 0;; esac
for word in "$@"; do
  case "$before" in --session-id|--resume) session="$word";; esac
  before="$word"
done
say() { printf '%s\\n' "$1"; }
block() { say '{"type":"'"$1"'","session_id":"'"$session"'","message":{"id":"m'"$2"'","role":"'"$1"'","model":"contract","content":['"$3"'],"usage":{"input_tokens":1,"output_tokens":1}}}'; }
text() { block assistant "$1" '{"type":"text","text":"'"$2"'"}'; }
tool() { block assistant "$1" '{"type":"tool_use","id":"'"$2"'","name":"Bash","input":{"command":"true"}}'; }
done_tool() { block user "$1" '{"type":"tool_result","tool_use_id":"'"$2"'","content":"ok"}'; }
end() { say '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","num_turns":1,"stop_reason":"end_turn","result":"'"$1"'","duration_ms":1,"total_cost_usd":0}'; }
wait_for() { n=0; while [ ! -f "$1" ] && [ "$n" -lt 1200 ]; do sleep 0.1; n=$((n+1)); done; }
lifecycle() { say '{"type":"command_lifecycle","state":"'"$1"'","command_uuid":"'"$2"'","session_id":"'"$session"'"}'; }
field() { printf '%s' "$2" | sed -n 's/.*"'"$1"'":"\\([^"]*\\)".*/\\1/p'; }
while IFS= read -r line; do
  case "$line" in
    *'"cancel_async_message"'*)
      uuid=$(field message_uuid "$line")
      printf 'cancel %s\\n' "$uuid" >> '${asked}'
      lifecycle cancelled "$uuid"; continue;;
    *'"type":"user"'*) ;;
    *) continue;;
  esac
  printf '%s\\n' "$line" >> '${asked}'
  say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"contract","tools":[]}'
  case "$line" in
    *"read the steered one"*|*"leave the steered one"*)
      tool 1 t1
      while IFS= read -r more; do case "$more" in *'"type":"user"'*) break;; esac; done
      printf '%s\\n' "$more" >> '${asked}'
      uuid=$(field uuid "$more")
      lifecycle queued "$uuid"
      wait_for '${go}'
      done_tool 2 t1
      case "$line" in *"read the steered one"*) lifecycle started "$uuid";; esac
      wait_for '${gate}'
      text 3 'turn done'
      end 'turn done';;
    *"keep busy"*)
      text 1 'working'
      wait_for '${gate}'
      end 'working';;
    *)
      text 1 'noted'
      end 'noted';;
  esac
done
`;

let target: Target;
let serverPid = 0;

beforeAll(async () => {
  target = await startTarget();
  serverPid = target.pid;
  const cli = join(target.home, ".local/bin/claude");
  writeFileSync(cli, CLI);
  chmodSync(cli, 0o755);
}, 120_000);

afterAll(async () => {
  writeFileSync(go, "");
  writeFileSync(gate, "");
  await target?.stop();
  try { execFileSync("pkill", ["-KILL", "-f", join(target.home, ".local/bin/claude")], { stdio: "ignore" }); } catch { /* none */ }
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

const bridge = (signal: string) => { try { execFileSync("pkill", [signal, "-f", `contract-ai-${target.port}\\.sock`], { stdio: "ignore" }); } catch { /* none */ } };

/**
 * The server dies with no chance to write; the CLI and its bridge do not.
 * `slowBridge`: the bridge answers only a while after the server is back, so
 * the boot has not yet learnt which turns survived.
 */
async function restartServer(slowBridge = false): Promise<void> {
  process.kill(-serverPid, "SIGKILL");
  const gone = Date.now() + 15_000;
  while (await fetch(`${target.base}/api/topics`).then(() => true, () => false)) {
    if (Date.now() > gone) throw new Error("the server did not stop");
    await Bun.sleep(100);
  }
  if (slowBridge) bridge("-STOP");
  serverPid = target.relaunch();
  if (slowBridge) setTimeout(() => bridge("-CONT"), 3_000);
  await until("the server is back", () => fetch(`${target.base}/api/topics`).then((r) => r.ok, () => false), 90_000);
}

async function api(path: string, body?: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} answered ${res.status} ${(await res.text()).slice(0, 500)}`);
  return res.json();
}

async function chat(name: string): Promise<string> {
  rmSync(go, { force: true });
  rmSync(gate, { force: true });
  writeFileSync(asked, "");
  const { id, sessionKey } = await api("/api/topics", { name });
  await api(`/api/topics/${id}`, { provider: "claude-code" }, "PATCH");
  return sessionKey;
}

/** Sends and lets the answer be read in the background: a killed server breaks the stream. */
async function send(sessionKey: string, content: string, key: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], clientMessageId: key, ...extra }),
  });
  void res.text().catch(() => {});
  return res.status;
}

async function rows(sessionKey: string): Promise<{ role: string; content: string }[]> {
  return (await api(`/api/history/${encodeURIComponent(sessionKey)}`)).messages;
}

const requests = (): string[] => (existsSync(asked) ? readFileSync(asked, "utf8").split("\n").filter(Boolean) : []);
const linesWith = (words: string) => requests().filter((line) => line.includes(words)).length;
const rowsWith = async (sessionKey: string, words: string) => (await rows(sessionKey)).filter((r) => r.role === "user" && r.content === words).length;

async function until(what: string, done: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`${what} did not happen; server said:\n${target.log().slice(-8000)}`);
    await Bun.sleep(100);
  }
}

const answered = (sessionKey: string) => async () => (await rows(sessionKey)).some((r) => r.role === "assistant" && r.content.includes("turn done"));

/** A turn on `sessionKey` with `words` steered into it and lying in the CLI's queue. */
async function steered(sessionKey: string, opening: string, words: string): Promise<void> {
  expect(await send(sessionKey, opening, `${words}-turn`)).toBe(200);
  await until("the turn", () => linesWith(opening) === 1);
  expect(await send(sessionKey, words, `${words}-steer`, { steer: true })).toBe(202);
  await until("the CLI has it", () => linesWith(words) === 1);
}

test("a steered message the CLI reads after the server is back is not sent again", async () => {
  const sessionKey = await chat("Read after restart");
  await steered(sessionKey, "read the steered one", "urgent first");
  await restartServer();
  writeFileSync(go, "");
  await until("its row", async () => (await rowsWith(sessionKey, "urgent first")) === 1);
  writeFileSync(gate, "");
  await until("the end of the turn", answered(sessionKey));
  // Long enough for a copy on disk to be sent again.
  await Bun.sleep(8_000);
  expect(linesWith("urgent first")).toBe(1);
  expect(await rowsWith(sessionKey, "urgent first")).toBe(1);
  expect(target.log()).not.toContain("superseding");
}, 180_000);

test("a steered message the CLI never reads is taken back at the turn's end and sent once", async () => {
  const sessionKey = await chat("Never read");
  await steered(sessionKey, "leave the steered one", "urgent second");
  const steeredAs = /"uuid":"([^"]+)"/.exec(requests().find((line) => line.includes("urgent second"))!)![1]!;
  await restartServer();
  writeFileSync(go, "");
  await Bun.sleep(5_000);
  // The CLI still holds it: nothing may be sent while its turn is open.
  expect(linesWith("urgent second")).toBe(1);
  writeFileSync(gate, "");
  await until("sent after the turn", () => linesWith("urgent second") === 2);
  await Bun.sleep(8_000);
  expect(linesWith("urgent second")).toBe(2);
  // Taken out of the CLI's queue first, so the model reads it once.
  const lines = requests();
  expect(lines).toContain(`cancel ${steeredAs}`);
  expect(lines.indexOf(`cancel ${steeredAs}`)).toBeLessThan(lines.findLastIndex((line) => line.includes("urgent second")));
  expect(await rowsWith(sessionKey, "urgent second")).toBe(1);
  expect(target.log()).not.toContain("superseding");
}, 180_000);

test("the saved line waits for the turn that survived the restart", async () => {
  const sessionKey = await chat("Line behind a survivor");
  expect(await send(sessionKey, "keep busy", "line-turn")).toBe(200);
  await until("the turn", () => requests().length === 1);
  expect(await send(sessionKey, "after the survivor", "line-1", { deliverWhenIdle: true })).toBe(202);
  await restartServer(true);
  await Bun.sleep(10_000);
  expect(linesWith("after the survivor")).toBe(0);
  // No turn of its own on top of the one that survived: nothing has written its row.
  expect(await rowsWith(sessionKey, "after the survivor")).toBe(0);
  writeFileSync(gate, "");
  await until("sent after the turn", () => linesWith("after the survivor") === 1);
  await Bun.sleep(8_000);
  expect(linesWith("after the survivor")).toBe(1);
  expect(await rowsWith(sessionKey, "after the survivor")).toBe(1);
  expect(target.log()).not.toContain("superseding");
}, 180_000);

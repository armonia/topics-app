/**
 * What the server does with a turn that says nothing, and with the work a closed
 * turn left running. The agent CLI is a script of this file: it speaks the
 * stream protocol and stays silent, or leaves work behind, when it is told to.
 *
 * @covers CHAT-REL-03, BGSHELL-02, RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGolden } from "./runner";
import { startTarget, type Target } from "./target";

const WINDOW_MS = 700;
const dir = mkdtempSync(join(tmpdir(), "contract-live-turn-"));
const gate = join(dir, "speak-again");
const golden = openGolden(join(import.meta.dir, "golden", "live-turn.json"));

/** Its first words say what the message asked for, so a caller knows the turn is on. */
const CLI = `#!/bin/sh
case "$1" in --version|-v) echo "2.1.220-contract-stub"; exit 0;; esac
case "$*" in *"--input-format stream-json"*) ;; *) exit 0;; esac
for word in "$@"; do
  case "$before" in --session-id|--resume) session="$word";; esac
  before="$word"
done
say() { printf '%s\\n' "$1"; }
block() { say '{"type":"'"$1"'","session_id":"'"$session"'","message":{"id":"m'"$2"'","role":"'"$1"'","model":"contract","content":['"$3"'],"usage":{"input_tokens":1,"output_tokens":1}}}'; }
text() { block assistant "$1" '{"type":"text","text":"'"$2"'"}'; }
end() { say '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","num_turns":1,"stop_reason":"end_turn","result":"'"$1"'","duration_ms":1,"total_cost_usd":0}'; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue;; esac
  say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"contract","tools":[]}'
  case "$line" in
    *"stay silent"*)
      text 1 'before the silence, '
      n=0; while [ ! -f '${gate}' ] && [ "$n" -lt 300 ]; do sleep 0.1; n=$((n+1)); done
      text 2 'after it'
      end 'before the silence, after it';;
    *"leave work"*)
      say '{"type":"system","subtype":"task_started","session_id":"'"$session"'","task_id":"w1","description":"a long build"}'
      say '{"type":"system","subtype":"background_tasks_changed","session_id":"'"$session"'","tasks":[{"task_id":"w1","task_type":"bash","description":"a long build"}]}'
      text 1 'work left running'
      end 'work left running';;
    *"start a shell"*)
      block assistant 1 '{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm run contract-server","run_in_background":true}}'
      block user 2 '{"type":"tool_result","tool_use_id":"t1","content":"Command running in background with ID: c0ntract. Output is being written to: ${dir}/c0ntract.output. If it exits you will be told."}'
      block assistant 3 '{"type":"tool_use","id":"t2","name":"BashOutput","input":{"bash_id":"c0ntract"}}'
      block user 4 '{"type":"tool_result","tool_use_id":"t2","content":"<status>running</status><stdout>listening</stdout>"}'
      text 5 'shell started'
      end 'shell started';;
    *"kill the shell"*)
      block assistant 6 '{"type":"tool_use","id":"t3","name":"KillShell","input":{"shell_id":"c0ntract"}}'
      block user 7 '{"type":"tool_result","tool_use_id":"t3","content":"Successfully killed shell: c0ntract"}'
      text 8 'shell killed'
      end 'shell killed';;
  esac
done
`;

let model: ReturnType<typeof Bun.serve>;
let target: Target;

beforeAll(async () => {
  // A model that takes the request and never says a word.
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: (req) =>
      new URL(req.url).pathname.endsWith("/models")
        ? Response.json({ data: [{ id: "contract-model" }] })
        : new Response(new ReadableStream({ start: (out) => out.enqueue(new TextEncoder().encode(": open\n\n")) }), { headers: { "content-type": "text/event-stream" } }),
  });
  target = await startTarget({ env: { TOPICS_STREAM_SOFT_MS: String(WINDOW_MS), TOPICS_STREAM_GRACE_MS: String(WINDOW_MS) } });
  // In place of the suite's stub, which ends at once.
  const cli = join(target.home, ".local/bin/claude");
  writeFileSync(cli, CLI);
  chmodSync(cli, 0o755);
}, 120_000);

afterAll(async () => {
  writeFileSync(gate, "");
  await target?.stop();
  model?.stop(true);
  rmSync(dir, { recursive: true, force: true });
  golden.save();
}, 60_000);

async function api(path: string, body?: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} answered ${res.status} ${(await res.text()).slice(0, 500)}`);
  return res.json();
}

async function chat(provider: string): Promise<string> {
  const { id, sessionKey } = await api("/api/topics", { name: `Live turn ${provider}` });
  await api(`/api/topics/${id}`, { provider }, "PATCH");
  return sessionKey;
}

/** Starts a turn; the answer is the whole stream, once it is over. */
function say(sessionKey: string, content: string): Promise<string> {
  return fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }] }),
  }).then((res) => res.text());
}

const stop = (sessionKey: string) => api("/api/chat/abort", { sessionKey });

async function lastRow(sessionKey: string): Promise<any> {
  const { messages } = await api(`/api/history/${encodeURIComponent(sessionKey)}`);
  const row = messages.filter((m: any) => m.role === "assistant").at(-1);
  return row && { content: row.content.trim(), open: row.partial === true };
}

async function until(what: string, done: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`${what} never came:\n${target.log().slice(-3_000)}`);
    await Bun.sleep(100);
  }
}

const shells = async () =>
  [...Object.values(await api("/api/scripts")).filter(Array.isArray).flat()]
    .filter((p: any) => p.command === "npm run contract-server")
    .map((p: any) => ({ scriptName: p.scriptName, status: p.status, source: p.source, shell: p.processId.split(":").at(-1) }));

test("a live process that says nothing is waited for, and its answer arrives", async () => {
  const session = await chat("claude-code");
  const turn = say(session, "Please stay silent.");
  await until("the first words", async () => (await lastRow(session))?.content.startsWith("before") === true);
  // The silence is announced, then several grace windows go by.
  await Bun.sleep(WINDOW_MS * 6);
  const silent = await lastRow(session);
  writeFileSync(gate, "");
  const said = await turn;
  golden.check("a silent live process", { silent, after: await lastRow(session), timedOut: said.includes("timed out") }, "value");
}, 60_000);

test("a provider that has no process to vouch for is closed as timed out", async () => {
  await api("/api/providers/endpoints", { label: "Silent", baseUrl: `http://127.0.0.1:${model.port}/v1` });
  const session = await chat("direct-silent");
  await say(session, "Anybody there?");
  golden.check("a silent endpoint", await lastRow(session), "value");
}, 60_000);

test("Stop on a chat without a turn stops the work its last turn left running", async () => {
  const session = await chat("claude-code");
  await say(session, "Please leave work running.");
  golden.check("the background work of an idle chat", [await stop(session), await stop(session)], "value");
}, 60_000);

test("a shell the agent leaves in the background is a row of the processes until it is killed", async () => {
  const session = await chat("claude-code");
  await say(session, "Please start a shell.");
  const running = await shells();
  await say(session, "Now kill the shell.");
  golden.check("a background shell", { running, killed: await shells() }, "value");
}, 60_000);

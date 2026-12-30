/**
 * What becomes of the messages written to a chat that is working. The agent CLI
 * is a script of this file, speaking the stream protocol: it logs every user
 * line it is given (one line is one request to the model), it takes a line
 * steered in between two tools as the real CLI does (`command_lifecycle`), and
 * it holds a turn open until told.
 *
 * @covers CHAT-QUEUE-08, CHAT-QUEUE-10, CHAT-QUEUE-11, RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

const dir = mkdtempSync(join(tmpdir(), "contract-waiting-"));
const asked = join(dir, "asked.log");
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
hold() { n=0; while [ ! -f '${gate}' ] && [ "$n" -lt 600 ]; do sleep 0.1; n=$((n+1)); done; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue;; esac
  printf '%s\\n' "$line" >> '${asked}'
  say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"contract","tools":[]}'
  case "$line" in
    *"two tools"*)
      tool 1 t1
      while IFS= read -r more; do case "$more" in *'"type":"user"'*) break;; esac; done
      printf '%s\\n' "$more" >> '${asked}'
      uuid=$(printf '%s' "$more" | sed -n 's/.*"uuid":"\\([^"]*\\)".*/\\1/p')
      say '{"type":"command_lifecycle","state":"queued","command_uuid":"'"$uuid"'","session_id":"'"$session"'"}'
      done_tool 2 t1
      say '{"type":"command_lifecycle","state":"started","command_uuid":"'"$uuid"'","session_id":"'"$session"'"}'
      tool 3 t2
      hold
      done_tool 4 t2
      text 5 'both done'
      end 'both done';;
    *"keep busy"*)
      text 1 'working'
      hold
      end 'working';;
    *)
      text 1 'noted'
      end 'noted';;
  esac
done
`;

let target: Target;

beforeAll(async () => {
  target = await startTarget();
  const cli = join(target.home, ".local/bin/claude");
  writeFileSync(cli, CLI);
  chmodSync(cli, 0o755);
}, 120_000);

afterAll(async () => {
  writeFileSync(gate, "");
  await target?.stop();
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

async function api(path: string, body?: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} answered ${res.status} ${(await res.text()).slice(0, 500)}`);
  return res.json();
}

async function chat(name: string): Promise<string> {
  const { id, sessionKey } = await api("/api/topics", { name });
  await api(`/api/topics/${id}`, { provider: "claude-code" }, "PATCH");
  return sessionKey;
}

const send = (sessionKey: string, content: string, extra: Record<string, unknown> = {}) =>
  fetch(`${target.base}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sessionKey, messages: [{ role: "user", content }], ...extra }),
  });

async function rows(sessionKey: string): Promise<any[]> {
  return (await api(`/api/history/${encodeURIComponent(sessionKey)}`)).messages;
}

const requests = (): string[] => (existsSync(asked) ? readFileSync(asked, "utf8").trim().split("\n").filter(Boolean) : []);

async function until(what: string, done: () => Promise<boolean> | boolean): Promise<void> {
  const end = Date.now() + 20_000;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`${what} did not happen; server said:\n${target.log().slice(-3000)}`);
    await Bun.sleep(100);
  }
}

test("a message steered into a running CLI turn is read before its end, once", async () => {
  rmSync(gate, { force: true });
  const sessionKey = await chat("Steer contract");
  const turn = send(sessionKey, "use two tools").then((res) => res.text());
  await until("the turn", () => requests().some((line) => line.includes("use two tools")));

  // Asked without an id, on the real route: the button the client draws.
  const accepting = async () => (await api(`/api/chat/steer?sessionKey=${encodeURIComponent(sessionKey)}`)).accepting;
  expect(await accepting()).toBe(true);

  const answer = await send(sessionKey, "urgent warning", { steer: true, clientMessageId: "steer-1" });
  expect(answer.status).toBe(202);
  const { steerId } = (await answer.json()) as { steerId: string };
  const state = () => api(`/api/chat/steer?sessionKey=${encodeURIComponent(sessionKey)}&id=${steerId}`);
  // The turn is still open: its second tool waits for the gate.
  await until("taken before the end of the turn", async () => (await state()).state === "taken");
  expect((await rows(sessionKey)).filter((r) => r.role === "user" && r.content === "urgent warning")).toHaveLength(1);

  writeFileSync(gate, "");
  expect(await turn).toContain("both done");
  await until("no turn takes messages any more", async () => (await accepting()) === false);
  await Bun.sleep(1500);
  expect(requests().filter((line) => line.includes("urgent warning"))).toHaveLength(1);
  expect((await rows(sessionKey)).filter((r) => r.role === "user" && r.content === "urgent warning")).toHaveLength(1);
}, 60_000);

test("ten messages waiting on a busy chat go in one turn: ten rows, one request", async () => {
  rmSync(gate, { force: true });
  writeFileSync(asked, "");
  const sessionKey = await chat("Queue contract");
  const turn = send(sessionKey, "keep busy").then((res) => res.text());
  await until("the turn", () => requests().length === 1);

  const words = Array.from({ length: 10 }, (_, i) => `waiting message number ${i}`);
  const ids: string[] = [];
  for (const [i, content] of words.entries()) {
    const res = await send(sessionKey, content, { deliverWhenIdle: true, clientMessageId: `wait-${i}` });
    expect(res.status).toBe(202);
    ids.push(((await res.json()) as { steerId: string }).steerId);
  }
  // The same message sent again while it waits is not another one.
  for (const extra of [{ deliverWhenIdle: true, clientMessageId: "wait-3" }, { steer: true, clientMessageId: "wait-3" }]) {
    const again = await send(sessionKey, words[3]!, extra);
    expect(again.status).toBe(202);
    expect(((await again.json()) as { steerId: string }).steerId).toBe(ids[3]!);
  }

  writeFileSync(gate, "");
  await turn;
  await until("the waiting messages' turn", () => requests().length >= 2);
  // Long enough for every waiting sender to have tried again.
  await Bun.sleep(7_000);

  expect(requests()).toHaveLength(2);
  for (const content of words) expect(requests()[1]).toContain(content);
  const written = (await rows(sessionKey)).filter((r) => r.role === "user" && String(r.content).startsWith("waiting message"));
  expect(written.map((r) => r.content)).toEqual(words);
  expect(target.log()).not.toContain("superseding");
}, 90_000);

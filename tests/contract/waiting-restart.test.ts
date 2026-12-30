/**
 * The server is killed while messages are on their way to the model, at three
 * points: while they wait for a busy chat, after their rows are written and
 * before the send, and after the send and before the first piece of the answer.
 * At each, the rows are counted: not one less and not one more. Once for the
 * agent CLI (a script of this file) and once for the native engine (a model API
 * of this file).
 *
 * @covers CHAT-QUEUE-08, CHAT-QUEUE-10, RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTarget, type Target } from "./target";

const dir = mkdtempSync(join(tmpdir(), "contract-restart-"));
const asked = join(dir, "asked.log");
/** A turn asked to "keep busy" ends once this exists. */
const gate = join(dir, "finish");
/** While this exists the model reads a message and says nothing. */
const mute = join(dir, "mute");
/** While this exists the server stops between the rows and the send. */
const hold = join(dir, "hold");
const cliMarker = `contract-restart-cli-${process.pid}`;

const CLI = `#!/bin/sh
# ${cliMarker}
case "$1" in --version|-v) echo "2.1.358-contract-stub"; exit 0;; esac
case "$*" in *"--input-format stream-json"*) ;; *) exit 0;; esac
for word in "$@"; do
  case "$before" in --session-id|--resume) session="$word";; esac
  before="$word"
done
say() { printf '%s\\n' "$1"; }
text() { say '{"type":"assistant","session_id":"'"$session"'","message":{"id":"m1","role":"assistant","model":"contract","content":[{"type":"text","text":"'"$1"'"}],"usage":{"input_tokens":1,"output_tokens":1}}}'; }
end() { say '{"type":"result","subtype":"success","is_error":false,"session_id":"'"$session"'","num_turns":1,"stop_reason":"end_turn","result":"'"$1"'","duration_ms":1,"total_cost_usd":0}'; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue;; esac
  printf '%s\\n' "$line" >> '${asked}'
  say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"contract","tools":[]}'
  case "$line" in *"keep busy"*) while [ ! -f '${gate}' ]; do sleep 0.1; done;; esac
  case "$line" in *"keep busy"*) ;; *) while [ -f '${mute}' ]; do sleep 0.1; done;; esac
  text noted
  end noted
done
`;

let model: ReturnType<typeof Bun.serve>;
let target: Target;
let serverPid = 0;

const sse = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

beforeAll(async () => {
  model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "contract-model" }] });
      const { messages } = (await req.json()) as { messages: { role: string; content: unknown }[] };
      const said = JSON.stringify(messages.filter((m) => m.role === "user"));
      appendFileSync(asked, said + "\n");
      const last = JSON.stringify(messages.at(-1)?.content ?? "");
      while (last.includes("keep busy") && !existsSync(gate)) await Bun.sleep(100);
      while (!last.includes("keep busy") && existsSync(mute)) await Bun.sleep(100);
      return new Response(`${sse({ content: "noted" }, null)}${sse({}, "stop")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    },
  });
  target = await startTarget({ env: { TOPICS_E2E_HOLD_SEND: hold } });
  serverPid = target.pid;
  const cli = join(target.home, ".local/bin/claude");
  writeFileSync(cli, CLI);
  chmodSync(cli, 0o755);
  await api("/api/providers/endpoints", { label: "Contract", baseUrl: `http://127.0.0.1:${model.port}/v1` });
}, 120_000);

afterAll(async () => {
  writeFileSync(gate, "");
  rmSync(mute, { force: true });
  rmSync(hold, { force: true });
  await target?.stop();
  killAgents();
  model?.stop(true);
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

/** The CLI and the native turn host outlive the server's process group. */
function killAgents(): void {
  for (const pattern of [join(target.home, ".local/bin/claude"), `contract-ai-${target.port}\\.sock`]) {
    try { execFileSync("pkill", ["-KILL", "-f", pattern], { stdio: "ignore" }); } catch { /* none */ }
  }
}

/** The machine stops: the server and every agent, with no chance to write. */
async function restart(whileDown: () => void = () => {}): Promise<void> {
  process.kill(-serverPid, "SIGKILL");
  killAgents();
  const gone = Date.now() + 15_000;
  while (await fetch(`${target.base}/api/topics`).then(() => true, () => false)) {
    if (Date.now() > gone) throw new Error("the server did not stop");
    await Bun.sleep(100);
  }
  whileDown();
  serverPid = target.relaunch();
  await until("the server is back", () => fetch(`${target.base}/api/topics`).then((r) => r.ok, () => false), 90_000);
}

async function api(path: string, body?: unknown, method = "POST"): Promise<any> {
  const res = await fetch(target.base + path, body === undefined ? {} : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path} answered ${res.status} ${(await res.text()).slice(0, 500)}`);
  return res.json();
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
const times = (haystack: string, needle: string) => haystack.split(needle).length - 1;

async function until(what: string, done: () => Promise<boolean> | boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`${what} did not happen; server said:\n${target.log().slice(-12000)}`);
    await Bun.sleep(100);
  }
}

for (const [engine, provider] of [["Claude Code", "claude-code"], ["the native engine", "direct-contract"]] as const) {
  describe(engine, () => {
    async function chat(name: string): Promise<string> {
      const { id, sessionKey } = await api("/api/topics", { name: `${name} ${provider}` });
      await api(`/api/topics/${id}`, { provider }, "PATCH");
      return sessionKey;
    }

    /** A chat in a turn that will not end by itself, with ten messages waiting for it. */
    async function tenWaiting(tag: string): Promise<{ sessionKey: string; words: string[] }> {
      rmSync(gate, { force: true });
      writeFileSync(asked, "");
      const sessionKey = await chat(tag);
      expect(await send(sessionKey, `keep busy ${tag}`, `${tag}-busy`)).toBe(200);
      await until("the turn", () => requests().length === 1);
      const words = Array.from({ length: 10 }, (_, i) => `${tag} waiting message number ${i}.`);
      for (const [i, content] of words.entries()) expect(await send(sessionKey, content, `${tag}-${i}`, { deliverWhenIdle: true })).toBe(202);
      return { sessionKey, words };
    }

    /** Ten rows, in order, and a request after the restart that holds each once. */
    async function allTenArrive(sessionKey: string, words: string[], before: number): Promise<void> {
      await until("the model reads all ten", () => requests().slice(before).some((r) => words.every((w) => r.includes(w))), 60_000);
      // Long enough for every sender to have tried again.
      await Bun.sleep(7_000);
      const written = (await rows(sessionKey)).filter((r) => r.role === "user" && r.content.includes("waiting message"));
      expect(written.map((r) => r.content)).toEqual(words);
      const after = requests().slice(before).filter((r) => words.some((w) => r.includes(w)));
      // Each request is the whole conversation or the new words alone: never a message twice in one.
      for (const request of after) for (const word of words) expect(times(request, word), request).toBeLessThanOrEqual(1);
    }

    test("killed before the send: the ten that wait are all sent", async () => {
      const { sessionKey, words } = await tenWaiting("before");
      const before = requests().length;
      await restart(() => writeFileSync(gate, ""));
      await allTenArrive(sessionKey, words, before);
    }, 180_000);

    test("killed after the rows and before the send: the ten are sent, with no second row", async () => {
      const { sessionKey, words } = await tenWaiting("rows");
      writeFileSync(hold, "");
      writeFileSync(gate, "");
      await until("the rows", async () => (await rows(sessionKey)).filter((r) => r.content.includes("waiting message")).length === 10);
      const before = requests().length;
      expect(before).toBe(1);
      await restart(() => rmSync(hold, { force: true }));
      await allTenArrive(sessionKey, words, before);
    }, 180_000);

    test("killed before the first piece of the answer: the ten are sent again, with no second row", async () => {
      const { sessionKey, words } = await tenWaiting("piece");
      writeFileSync(mute, "");
      writeFileSync(gate, "");
      await until("the send", () => requests().some((r) => words.every((w) => r.includes(w))));
      const before = requests().length;
      await restart(() => rmSync(mute, { force: true }));
      await allTenArrive(sessionKey, words, before);
    }, 180_000);

    test("a message with a key and an answer cut by the restart stay one row", async () => {
      writeFileSync(asked, "");
      writeFileSync(mute, "");
      const sessionKey = await chat("Resume");
      expect(await send(sessionKey, "a lonely order", `lonely-${provider}`)).toBe(200);
      await until("the send", () => requests().length === 1);
      await restart(() => rmSync(mute, { force: true }));
      await until("the resume", () => requests().length >= 2, 60_000);
      await until("its answer", async () => (await rows(sessionKey)).some((r) => r.role === "assistant" && r.content.includes("noted")));
      expect((await rows(sessionKey)).filter((r) => r.role === "user").map((r) => r.content)).toEqual(["a lonely order"]);
    }, 180_000);

    test("the same words written twice on purpose both arrive", async () => {
      rmSync(gate, { force: true });
      writeFileSync(asked, "");
      const sessionKey = await chat("Twice");
      expect(await send(sessionKey, "keep busy twice", "twice-busy")).toBe(200);
      await until("the turn", () => requests().length === 1);
      for (const key of ["twice-1", "twice-2"]) expect(await send(sessionKey, "do it again", key, { deliverWhenIdle: true })).toBe(202);
      writeFileSync(gate, "");
      await until("their turn", () => requests().length >= 2);
      expect((await rows(sessionKey)).filter((r) => r.content === "do it again")).toHaveLength(2);
    }, 90_000);
  });
}

test("a steered message a Stop holds outlives a restart, opens no turn, and goes with the next one", async () => {
  rmSync(gate, { force: true });
  writeFileSync(asked, "");
  const { id, sessionKey } = await api("/api/topics", { name: "Stop holds" });
  await api(`/api/topics/${id}`, { provider: "claude-code" }, "PATCH");
  expect(await send(sessionKey, "keep busy stop", "stop-busy")).toBe(200);
  await until("the turn", () => requests().length === 1);

  // The CLI is in the middle of its turn and reads nothing: the Stop comes first.
  const words = "a warning the Stop came before";
  const answer = await api("/api/chat", { sessionKey, messages: [{ role: "user", content: words }], steer: true, clientMessageId: "stop-steer" });
  const state = () => api(`/api/chat/steer?sessionKey=${encodeURIComponent(sessionKey)}&id=${answer.steerId}`);
  await api("/api/chat/abort", { sessionKey });
  await until("held", async () => (await state()).state === "held");

  const stillWaits = async () => {
    // Long enough for a sender to have tried.
    await Bun.sleep(7_000);
    expect(requests()).toHaveLength(1);
    expect((await rows(sessionKey)).filter((r) => r.content === words)).toHaveLength(0);
    const again = await api("/api/chat", { sessionKey, messages: [{ role: "user", content: words }], deliverWhenIdle: true, clientMessageId: "stop-steer" });
    expect(again).toMatchObject({ queued: true, duplicate: true });
  };
  await stillWaits();
  await restart();
  await stillWaits();

  writeFileSync(gate, "");
  expect(await send(sessionKey, "and after the stop", "stop-next")).toBe(200);
  await until("the next turn", () => requests().some((r) => r.includes(words) && r.includes("and after the stop")));
  await Bun.sleep(3_000);
  expect((await rows(sessionKey)).filter((r) => r.role === "user").map((r) => r.content)).toEqual(["keep busy stop", words, "and after the stop"]);
  expect(requests()).toHaveLength(2);
}, 120_000);

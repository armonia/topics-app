/**
 * S7, machine, usage and dashboards.
 *
 * Fixtures are written under the throwaway home of the target; later cases read
 * what earlier ones wrote, so the order matters.
 *
 * Not measured here, because the branch leaves the server:
 * - `GET /api/hub-usage` and `.csv` with data: they read switchboard over HTTP.
 *   Under `TOPICS_E2E` it has no address and `target.ts` lets no other one in,
 *   so only the 503 is recorded. The filters and the CSV body are not covered.
 * - A waiting item forwarded to the hub (a close of an id the inbox does not
 *   know, or of a bridged item): same reason, only the 503.
 * - `POST /api/digest/send` through a real channel: the delivery adapter here is
 *   a script that exits 0.
 * - `POST /api/usage/top-sessions/send` to a real CLI: `claude` is the stub.
 *
 * Also not reachable from loopback: the 403 "owner only" of the usage writes.
 *
 * Needs `make` on the PATH (the fixture scripts are Makefile targets: `npm run`
 * and `bun run` print banners of their own version), and a server that
 * does not measure the machine (`TOPICS_HEAVY_SLOT_PRESSURE=off`, target.ts): over 85%
 * CPU or load per core `heavy-slot/acquire` answers "waiting".
 *
 * Common addition wanted: `make` in the list of needed programs of README.md.
 *
 * Today's behaviour of Bun, recorded as it is though it looks wrong:
 * - `POST /api/scripts/run` with a script that does not exist answers 500, not a
 *   4xx, and part of the message is in Italian;
 * - `GET /api/usage/people/:id` with an unknown id answers 200, with the id as
 *   the name, not 404;
 * - `wait` glues the last line of one read to the first of the next, without the
 *   newline, when the output comes in two reads (`server/lib/process-wait.ts`).
 */
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rustFrontSwitchedOn, type Target } from "../target";
import { memory, type Case } from "../cases";

const IDLE_SESSION = "11111111-1111-4111-8111-111111111111";
const OPEN_SESSION = "22222222-2222-4222-8222-222222222222";
const NOBODY = "00000000-0000-4000-8000-000000000000";
/** The mailbox has no adapter: its rules can be saved, and nothing ever polls it. */
const MAILBOX = { name: "fixture", addresses: ["fixture@example.com"], rulesEnabled: true };

interface Fixtures { scripts: string; sender: string }

/** Takes out of the answer the problem type that only the switched-on front adds, after asking that it is there. */
function dropRustFrontType(body: { types: string[] }): void {
  if (!rustFrontSwitchedOn) return;
  const at = body.types.indexOf("rust-front-down");
  if (at < 0) throw new Error("the Rust front is on and its problem type is not listed");
  body.types.splice(at, 1);
}

/** `target` is a placeholder while the case names are read: then nothing is written. */
function writeFixtures(target: Target): Fixtures {
  const scripts = join(target.home, "projects/scripts");
  const sender = join(target.home, "send-nowhere.sh");
  if (!target.appDataDir) return { scripts, sender };

  mkdirSync(scripts, { recursive: true });
  // `hold` outlives the stop by a moment: a recipe that dies in the same instant as `make` races GNU make 4.3,
  // which then reports "wait: No child processes" and exits 2 instead of ending on the signal.
  const hold = "trap 'sleep 0.2; trap - TERM; kill -TERM $$$$' TERM; echo held; sleep 60 & wait";
  writeFileSync(join(scripts, "Makefile"), `say:\n\t@echo said\n\nhold:\n\t@${hold}\n`);
  writeFileSync(sender, "#!/bin/sh\nexit 0\n");
  chmodSync(sender, 0o755);

  // Two transcripts for the top sessions: one quiet for an hour, one being written.
  const transcripts = join(target.home, ".claude/projects/fixture");
  mkdirSync(transcripts, { recursive: true });
  const at = new Date(Date.now() - 3_600_000);
  for (const [id, tokens, quiet] of [[IDLE_SESSION, 2000, true], [OPEN_SESSION, 1000, false]] as const) {
    const file = join(transcripts, `${id}.jsonl`);
    writeFileSync(file, `${JSON.stringify({
      type: "assistant", sessionId: id, cwd: scripts, entrypoint: "cli", timestamp: at.toISOString(), requestId: `req-${tokens}`,
      message: { id: `msg-${tokens}`, model: "claude-sonnet-4-5", role: "assistant", content: [], usage: { input_tokens: tokens, output_tokens: tokens } },
    })}\n`);
    if (quiet) utimesSync(file, at, at);
  }

  const channels = join(target.home, "Library/Application Support/jarvis-channels");
  mkdirSync(channels, { recursive: true });
  writeFileSync(join(channels, "engine.log"), "2026-01-02 03:04:05 fixture:chat turn failed: boom\n");
  return { scripts, sender };
}

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const { scripts, sender } = writeFixtures(target);
  const delivery = JSON.stringify({ adapter: { argv: [sender, "{chat}"] }, owner: { channel: "contract", chat: "1" } });
  const session = () => encodeURIComponent(kept.session!);
  const of = (tail: string) => () => `/api/sessions/${session()}/${tail}`;
  const byId = (name: string, tail: string) => () => `/api/scripts/${kept[name]}/${tail}`;
  const scoped = (name: string, tail: string) => () => `/api/sessions/${session()}/scripts/${kept[name]}/${tail}`;
  const startedAs = (name: string) => keep(name, (b) => b.processId);
  const post = (name: string, path: string, body: unknown, match: Case["match"] = "value"): Case => ({ name, method: "POST", path, body, match });
  const get = (name: string, path: string, match: Case["match"] = "value"): Case => ({ name, method: "GET", path, match });

  /** What `make` says when it is stopped is its own, and Bun may glue it to the line before: see the header. */
  const stopped = (b: any) => { b.output = b.output.replace(/^held\n?make: .*$/, "held <the words of make>"); };

  /**
   * Over 85% CPU or under 1.5 GB free the server answers "waiting" after 15 s. That is the machine: the answers
   * are then rewritten as those of a granted place. A wait for any other reason stays red.
   */
  let machineFull = false;
  const slotAsked = (b: any) => {
    kept.slot = b.id;
    // "idle": the pressure went between the refusal and the reading of its reason.
    machineFull = b.state === "waiting" && /^(cpu busy|memory critical|idle)/.test(b.reason);
    if (!machineFull) return;
    delete b.position;
    delete b.reason;
    Object.assign(b, { state: "granted", waitedMs: 0 });
  };
  const slotHeld = (b: any) => {
    if (!machineFull) return;
    b.held = b.waiting.map(({ polled, ...row }: any) => ({ ...row, renewed: polled }));
    b.waiting = [];
  };
  const slotRenewed = (b: any) => { if (machineFull && b.ok === false) b.ok = true; };

  const now = Date.now();
  const usage = (id: string, who: string, tokens: number) => ({
    id, ts: now - 60_000, model: "claude-sonnet-4-5", purpose: "contract", label: "a request", inputTokens: tokens, outputTokens: tokens,
    sender: { channel: "contract", id: who, name: `Fixture ${who}` },
  });
  const person = (name: string) => (body: any) => body.people.find((p: any) => p.name === name).personId as string;
  // The id of an inbox entry is eight random hex digits, and the normalizer only
  // masks those that mix figures and letters: mask it here, so no run differs.
  const keepWaiting = (body: any) => { kept.waiting = body.id; body.id = "<hex>"; };
  const maskWaiting = (body: any) => { for (const item of body) item.key = item.key.replace(kept.waiting, "<hex>"); };
  const rule = { mailbox: MAILBOX.name, name: "Alert on invoices", condition: { subjectContains: "invoice" }, actions: [{ kind: "alert" }] };

  return [
    // ── processes ───────────────────────────────────────────────────────────
    get("scripts of a session without any", "/api/sessions/contract/scripts"),
    { ...post("a chat bound to the fixture project", "/api/topics", { name: "Contract scripts", projectPath: scripts }, "shape"), keep: keep("session", (b) => b.sessionKey ?? b.topic.sessionKey) },

    post("run a script without its name", "/api/scripts/run", { projectPath: scripts }),
    post("run a script that is not there", "/api/scripts/run", { projectPath: scripts, scriptName: "nope", tty: false }),
    { ...post("run a script", "/api/scripts/run", { projectPath: scripts, scriptName: "say", tty: false }, "shape"), keep: startedAs("said") },
    later({ name: "wait for the script", method: "GET", path: scoped("said", "wait"), match: "value" }),
    later({ name: "output of the script", method: "GET", path: byId("said", "output"), match: "value" }),
    later({ name: "output of the script past its end", method: "GET", path: () => `${byId("said", "output")()}?offset=99`, match: "value" }),
    later({ name: "how the script ended", method: "GET", path: byId("said", "end"), match: "value" }),
    later({ name: "output of the script, by session", method: "GET", path: scoped("said", "output"), match: "value" }),
    get("output of an unknown process", `/api/scripts/${NOBODY}/output`),
    get("end of an unknown process", `/api/scripts/${NOBODY}/end`),
    post("stop an unknown process", `/api/scripts/${NOBODY}/stop`, {}),

    { ...post("run a script that stays up", "/api/scripts/run", { projectPath: scripts, scriptName: "hold", tty: false }, "shape"), keep: startedAs("held") },
    // Waits for the line of the script, so that the stop never races its start.
    later({ name: "wait until a line shows", method: "GET", path: () => `${scoped("held", "wait")()}?until=held`, match: "value" }),
    later({ name: "wait that runs out", method: "GET", path: () => `${scoped("held", "wait")()}?timeout_ms=1`, match: "value" }),
    later({ name: "wait with a bad pattern", method: "GET", path: () => `${scoped("held", "wait")()}?until=%28`, match: "value" }),
    later({ name: "stop the script", method: "POST", path: byId("held", "stop"), match: "value" }),
    later({ name: "wait after the stop", method: "GET", path: scoped("held", "wait"), match: "value", keep: stopped }),
    later({ name: "how the stopped script ended", method: "GET", path: byId("held", "end"), match: "value" }),
    later({ name: "stop it a second time", method: "POST", path: byId("held", "stop"), match: "value" }),

    later({ name: "run a script by session without its name", method: "POST", path: of("scripts/run"), body: () => ({}), match: "value" }),
    later({ name: "run an undeclared script by session", method: "POST", path: of("scripts/run"), body: () => ({ scriptName: "nope" }), match: "value" }),
    post("run a script of an unbound session", "/api/sessions/contract/scripts/run", { scriptName: "say" }),
    later({ name: "run a script by session", method: "POST", path: of("scripts/run"), body: () => ({ scriptName: "hold", tty: false }), match: "shape", keep: startedAs("agent") }),
    later({ name: "scripts of the session", method: "GET", path: of("scripts"), match: "keys" }),
    later({ name: "wait until the script by session is up", method: "GET", path: () => `${scoped("agent", "wait")()}?until=held`, match: "value" }),
    later({ name: "stop the script by session", method: "POST", path: scoped("agent", "stop"), match: "value" }),
    later({ name: "wait after the stop by session", method: "GET", path: scoped("agent", "wait"), match: "value", keep: stopped }),
    later({ name: "stop by session a second time", method: "POST", path: scoped("agent", "stop"), match: "value" }),
    later({ name: "output of an unknown process, by session", method: "GET", path: () => `${of("scripts")()}/${NOBODY}/output`, match: "value" }),
    later({ name: "wait for an unknown process", method: "GET", path: () => `${of("scripts")()}/${NOBODY}/wait`, match: "value" }),

    later({ name: "run an empty command", method: "POST", path: of("commands/run"), body: () => ({ command: "  " }), match: "value" }),
    later({ name: "run a command outside the project", method: "POST", path: of("commands/run"), body: () => ({ command: "pwd", cwd: "/" }), match: "value" }),
    post("run a command of an unbound session", "/api/sessions/contract/commands/run", { command: "pwd" }),
    // `wake: false`: an ended command must not start a model turn.
    later({ name: "run a command", method: "POST", path: of("commands/run"), body: () => ({ command: "echo contract", description: "say contract", wake: false }), match: "shape", keep: startedAs("command") }),
    later({ name: "wait for the command", method: "GET", path: scoped("command", "wait"), match: "value" }),
    later({ name: "output of the command", method: "GET", path: scoped("command", "output"), match: "value" }),

    // ── heavy slot ──────────────────────────────────────────────────────────
    { ...post("acquire a heavy slot", "/api/heavy-slot/acquire", { label: "contract" }, "shape"), keep: slotAsked },
    { ...get("the slot is held", "/api/heavy-slot", "shape"), keep: slotHeld },
    later({ name: "renew the slot", method: "POST", path: () => "/api/heavy-slot/renew", body: () => ({ id: kept.slot }), match: "value", keep: slotRenewed }),
    later({ name: "release the slot", method: "POST", path: () => "/api/heavy-slot/release", body: () => ({ id: kept.slot }), match: "value" }),
    later({ name: "renew a released slot", method: "POST", path: () => "/api/heavy-slot/renew", body: () => ({ id: kept.slot }), match: "value" }),
    later({ name: "release a released slot", method: "POST", path: () => "/api/heavy-slot/release", body: () => ({ id: kept.slot }), match: "value" }),
    get("no slot is held", "/api/heavy-slot", "shape"),
    post("release without an id", "/api/heavy-slot/release", {}),
    get("acquire with the wrong method", "/api/heavy-slot/acquire"),

    // ── usage ───────────────────────────────────────────────────────────────
    get("top sessions", "/api/usage/top-sessions", "shape"),
    post("send to a session that is not listed", "/api/usage/top-sessions/send", { sessionId: NOBODY, text: "hello" }),
    post("send nothing to a session", "/api/usage/top-sessions/send", { sessionId: IDLE_SESSION, text: " " }),
    post("send to an idle session", "/api/usage/top-sessions/send", { sessionId: IDLE_SESSION, text: "hello" }),
    post("send to an open session", "/api/usage/top-sessions/send", { sessionId: OPEN_SESSION, text: "hello" }),

    post("record a call without a model", "/api/usage/records", { ts: now }),
    post("record a call without a sender", "/api/usage/records", { ts: now, model: "m", purpose: "p" }),
    post("record a call", "/api/usage/records", usage("contract-one", "One", 100)),
    post("record the same call again", "/api/usage/records", usage("contract-one", "One", 100)),
    post("record a call of a second person", "/api/usage/records", usage("contract-two", "Two", 10)),
    {
      ...get("people after the records", "/api/usage/people", "shape"),
      keep: (body) => { keep("one", person("Fixture One"))(body); keep("two", person("Fixture Two"))(body); },
    },
    later({ name: "one person's requests", method: "GET", path: () => `/api/usage/people/${kept.one}`, match: "value" }),
    get("calls with no author", "/api/usage/people/none"),
    get("an unknown person", `/api/usage/people/${NOBODY}`),
    post("merge without the two people", "/api/usage/people/merge", {}),
    post("merge an unknown person", "/api/usage/people/merge", { from: NOBODY, into: "nobody" }),
    later({ name: "merge two people", method: "POST", path: () => "/api/usage/people/merge", body: () => ({ from: kept.two, into: kept.one }), match: "value" }),
    later({ name: "requests after the merge", method: "GET", path: () => `/api/usage/people/${kept.one}`, match: "value" }),
    later({ name: "the merged person is gone", method: "GET", path: () => `/api/usage/people/${kept.two}`, match: "value" }),

    // ── digest ──────────────────────────────────────────────────────────────
    post("reply before any digest", "/api/digest/reply", { text: "ok" }),
    post("reply without a text", "/api/digest/reply", {}),
    post("send a digest with nothing to say", "/api/digest/send", {}),
    { name: "board without dispatch", method: "PATCH", path: "/api/boards/contract/settings", body: { autoDispatch: false, maxAgents: 1 }, match: "shape" },
    { ...post("a card in progress", "/api/boards/contract/tasks", { text: "Contract card", status: "in_progress" }, "shape"), keep: keep("card", (b) => (b.task ?? b).id) },
    later({ name: "the card asks", method: "POST", path: () => `/api/boards/contract/tasks/${kept.card}/comments`, body: () => ({ content: "```question\nWhich one?\n- first\n- second\n```", kind: "comment" }), match: "shape" }),
    // From here the digest text carries the date and the minute: only its types are compared.
    post("send a digest with no adapter", "/api/digest/send", {}, "shape"),
    post("nothing was kept without an adapter", "/api/digest/reply", { text: "1.1 2" }),
    // The receiver and the sending command are the person's (PERSON-SIG-16): without their mark nothing is set.
    { name: "set a delivery adapter without a person", method: "PUT", path: "/api/app-settings", body: { scheduledDelivery: delivery }, match: "value" },
    post("still no adapter after the refusal", "/api/digest/reply", { text: "1.1 2" }),
    { name: "set a delivery adapter", method: "PUT", path: "/api/app-settings", body: { scheduledDelivery: delivery }, headers: { "x-topics-action-origin": "interface" }, match: "shape" },
    // Its state shows in the reply below: only a delivered digest is kept.
    post("send a digest", "/api/digest/send", {}, "shape"),
    post("reply with a number that is not there", "/api/digest/reply", { text: "9.9 ok" }),
    post("reply to the digest", "/api/digest/reply", { text: "1.1 2" }),
    get("nothing waits after the reply", "/api/needs-you"),
    post("reply to an item already answered", "/api/digest/reply", { text: "1.1 1" }),

    // ── hub ─────────────────────────────────────────────────────────────────
    get("hub usage without switchboard", "/api/hub-usage"),
    get("hub usage as csv without switchboard", "/api/hub-usage.csv"),
    post("open a waiting item that is not json", "/api/hub/attesa", "{"),
    post("open a waiting item without a title", "/api/hub/attesa", { tipo: "decisione" }), // allow-italian: the hub's wire values
    { ...post("open a waiting item", "/api/hub/attesa", { tipo: "decisione", title: "Pick one", why: "Contract.", from: "contract", key: "contract" }), keep: keepWaiting }, // allow-italian: the hub's wire values
    { ...get("what waits after the open", "/api/needs-you"), keep: maskWaiting },
    post("close without a reference", "/api/hub/attesa", { kind: "chiudi" }), // allow-italian: the hub's wire verb
    later({ name: "close the waiting item", method: "POST", path: () => "/api/hub/attesa", body: () => ({ kind: "chiudi", ref: kept.waiting }), match: "value" }), // allow-italian: the hub's wire verb
    get("what waits after the close", "/api/needs-you"),
    post("close an item the inbox does not know", "/api/hub/attesa", { kind: "chiudi", ref: "unknown" }), // allow-italian: the hub's wire verb

    // ── mail rules ──────────────────────────────────────────────────────────
    get("mail rules without a mailbox", "/api/mail-rules"),
    post("a rule for an undeclared mailbox", "/api/mail-rules", rule),
    { name: "declare a mailbox", method: "PUT", path: "/api/app-settings", body: { mailboxes: JSON.stringify([MAILBOX]) }, match: "shape" },
    post("a rule without a condition", "/api/mail-rules", { ...rule, condition: {} }),
    post("create a mail rule", "/api/mail-rules", rule),
    get("mail rules after the create", "/api/mail-rules"),

    // ── system ──────────────────────────────────────────────────────────────
    get("engine log", "/api/system/engine-log"),
    get("engine log of an agent with no lines", "/api/system/engine-log?agent=nobody&level=error"),
    post("engine log with the wrong method", "/api/system/engine-log", {}),
    get("scheduled wake", "/api/system/power"),
    post("scheduled wake with the wrong method", "/api/system/power", {}),
    { ...get("agents health, fresh", "/api/system/agents-health?fresh=1"), keep: dropRustFrontType },
    post("agents health with the wrong method", "/api/system/agents-health", {}),
    // Version, host name and figures of the machine: only the types.
    get("node version report", "/api/version", "shape"),
    post("version with the wrong method", "/api/version", {}),
  ];
}

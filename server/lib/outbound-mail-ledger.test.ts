/**
 * A MAIL LEAVES ONCE, EVEN ACROSS A RESTART (agent mail change, bar E5).
 *
 * The bridge (`callSendMail`) and the route run for real against a fake CLI
 * that records every start in a file: the number of lines in that file is the
 * number of mails that would have left. The register is a real SQLite file, and
 * a "restart" is what a new process sees: a second connection on the same file,
 * a new router (whose boot step judges what was mid-send) and the in-memory maps
 * of the gate emptied.
 * @covers MAIL-08
 * @covers LOSSLESS-08
 */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOutboundRouter } from "../routes/outbound";
import { callSendMail } from "../mcp/outbound-tools";
import { CONFIRM_LABEL, confirmKey, _resetOutboundHolds } from "./outbound-gate";
import { cancelAsk, deliverAnswer } from "./ask-user-bridge";
import { _resetRoutedAsks } from "../services/board-ask-routing";
import { _resetTurnBodyFlushers } from "./turn-body-flush";
import { pickChatMailRow, answerMailFromChat, answerPendingMailFromThread, createMailLedger, messageIdOf, registerPendingMailAnswer, registerMailChatAnswer } from "./outbound-mail-ledger";

const root = realpathSync(mkdtempSync(join(tmpdir(), "mail-once-")));
const LOG = join(root, "starts.log");
const STAGING = join(root, "staging");
const MIGRATIONS = join(import.meta.dir, "../../runtime/db/migrations");
const SESSION = "topic:abcd1234";
const CARD = { id: "task-1", project_id: "project-1", assigned_topic_id: "topic-abcd1234" };

/** One line per start; `exit` and `sleep` shape the outcome. */
function installCli(name: string, opts: { exit?: number; sleep?: number } = {}): void {
  const file = join(root, name);
  writeFileSync(file, [
    "#!/bin/bash",
    `echo started >> "${LOG}"`,
    opts.sleep ? `sleep ${opts.sleep}` : "",
    `echo '{"id":"msg-'"$(wc -l < "${LOG}" | tr -d ' ')"'"}'`,
    `exit ${opts.exit ?? 0}`,
  ].join("\n"), "utf8");
  chmodSync(file, 0o755);
}
installCli("mail-ok");
installCli("mail-fail", { exit: 1 });
installCli("mail-slow", { sleep: 1 });

/**
 * A fake gws AND a fake Exchange CLI in one script: a send logs a start, every
 * read answers from the files `answer()` writes (`triage.out`, `get-<id>.out`,
 * `search.out`, `read-<uid>.out`), and every call is recorded in `argv.log`.
 *
 * A SLOW SEND (`send.sleep`) has the shape of the real `gws`: the sending is
 * done by a CHILD of the script (as the node launcher runs the Rust binary), so
 * the kill at the deadline leaves it running with the pipes. When it finishes,
 * the `late-*` answers become the folder's: the mail reached Sent only then.
 */
const ARGV_LOG = join(root, "argv.log");
const ANSWERS = ["triage.out", "triage.exit", "search.out", "send.sleep"];
writeFileSync(join(root, "mail-box"), [
  "#!/bin/bash",
  `printf '%s\\n' "$*" >> "${ARGV_LOG}"`,
  'case " $* " in',
  `  *" +send "*|*" mail_send "*) if [ -f "${root}/send.sleep" ]; then echo started >> "${LOG}"; ( sleep "$(cat "${root}/send.sleep")"; for f in "${root}"/late-*; do [ -f "$f" ] && mv "$f" "${root}/\${f##*/late-}"; done ); exit 0; fi`,
  `    echo started >> "${LOG}"; echo '{"id":"resent-'"$(wc -l < "${LOG}" | tr -d ' ')"'"}'; exit 0 ;;`,
  `  *" +triage "*) [ -f "${root}/triage.out" ] && cat "${root}/triage.out"; exit "$(cat "${root}/triage.exit" 2>/dev/null || echo 0)" ;;`,
  `  *" mail_search "*) cat "${root}/search.out"; exit 0 ;;`,
  `  *" mail_read "*) uid="$(printf '%s' "$*" | sed -n 's/.*"uid":\\([0-9]*\\).*/\\1/p')"; [ -f "${root}/read-$uid.out" ] || exit 1; cat "${root}/read-$uid.out"; exit 0 ;;`,
  `  *" messages get "*) id="$(printf '%s' "$*" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')"; [ -f "${root}/get-$id.out" ] || exit 1; cat "${root}/get-$id.out"; exit 0 ;;`,
  "esac",
  "exit 3",
].join("\n"), "utf8");
chmodSync(join(root, "mail-box"), 0o755);
const answer = (file: string, content: unknown) => writeFileSync(join(root, file), typeof content === "string" ? content : JSON.stringify(content), "utf8");
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const gmailMessage = (id: string, text: string) => ({ id, payload: { mimeType: "text/plain", body: { data: b64(text) } } });
const sendCalls = () => (existsSync(ARGV_LOG) ? readFileSync(ARGV_LOG, "utf8").split("\n").filter((l) => /(^| )(\+send|mail_send)( |$)/.test(l)).length : 0);

const envFor = (cli: string) => ({
  TOPICS_MAIL_CLI: cli,
  TOPICS_MAIL_ACCOUNT: "first",
  TOPICS_MAIL_FROM: "first@example.test",
  TOPICS_MAIL_ACCOUNTS: "first:first@example.test,second:second@example.test",
  TOPICS_MAIL_EDM_FROM: "second@example.test",
  TOPICS_MAIL_EDM_CLI: "mail-box",
});
const starts = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).length : 0);

/** The sent-folder checks the routers scheduled, fired by hand instead of after minutes. */
const timers: Array<{ run: () => void; ms: number }> = [];
const fireTimers = () => { for (const t of timers.splice(0)) t.run(); };

let dbFile = "";
function openRegister(): Database {
  const db = new Database(dbFile);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 2000;");
  return db;
}
const opened: Database[] = [];

beforeEach(() => {
  dbFile = join(root, `register-${Math.random().toString(36).slice(2)}.db`);
  const db = new Database(dbFile);
  for (const file of ["20261126100000-scheduled-delivery.sql", "20261128061145-mail-sent-once.sql"]) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8").replace(/ALTER TABLE app_settings[^;]*;/g, ""));
  }
  db.close();
});
afterEach(() => {
  cancelAsk(SESSION, "end of test");
  _resetRoutedAsks(); _resetOutboundHolds(); _resetTurnBodyFlushers();
  registerPendingMailAnswer(null);
  registerMailChatAnswer(null);
  for (const db of opened.splice(0)) db.close();
  timers.splice(0);
  for (const file of [LOG, ARGV_LOG, ...ANSWERS.map((f) => join(root, f))]) if (existsSync(file)) unlinkSync(file);
  for (const file of readdirSync(root)) if (/^(late-|get-|read-)/.test(file)) unlinkSync(join(root, file));
});
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

/** One server process: its own connection on the register file and its own router. */
function boot(cli = "mail-ok", opts: { cliTimeoutMs?: number; messageRows?: unknown[] } = {}) {
  const messageRows = opts.messageRows ?? [];
  const db = openRegister();
  opened.push(db);
  const comments: Array<{ id: string; content: string; options: string[] }> = [];
  const ctx = {
    db: {
      prepare: (sql: string) => ({ get: () => (String(sql).includes("FROM messages") ? undefined : CARD), all: () => (String(sql).includes("FROM messages") ? messageRows : []) }),
      query: () => ({ get: () => null }),
    },
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    matchRoute: (pathname: string, pattern: string): Record<string, string> | null => {
      const pp = pattern.split("/"); const xp = pathname.split("/");
      if (pp.length !== xp.length) return null;
      const params: Record<string, string> = {};
      for (let i = 0; i < pp.length; i++) {
        if (pp[i].startsWith(":")) params[pp[i].slice(1)] = decodeURIComponent(xp[i]);
        else if (pp[i] !== xp[i]) return null;
      }
      return params;
    },
    broadcastToAll: () => {},
    getTopicBySessionKey: (key: string) => ({ id: `topic-of-${key}`, sessionKey: key, projectPath: root }),
    updateToolCallFields: () => {},
  } as never;
  const ledger = createMailLedger(db);
  const router = createOutboundRouter(ctx, {
    env: envFor(cli), searchDirs: [root], stagingRoot: STAGING, cliTimeoutMs: opts.cliTimeoutMs ?? 10_000, ledger,
    reconcileRetryMs: [60_000, 300_000], schedule: (run, ms) => { timers.push({ run, ms }); },
    comment: (args) => { const id = `c-${comments.length + 1}`; comments.push({ id, content: args.content, options: args.options }); return id; },
  });
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const req = new Request(String(url), init);
    const u = new URL(req.url);
    return (await router(req, u, u.pathname, req.method)) ?? new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { db, ledger, router, comments, fetchImpl };
}

const ARGS = { baseUrl: "http://topics.test", sessionKey: SESSION };
const MESSAGE = { to: "someone@example.test", subject: "Quote", body: "Hello, the quote is attached." };
const LEGS = { legMs: 300, backoffMs: [5], transportGraceMs: 15_000 };
const questions = (comments: Array<{ content: string }>) => comments.filter((c) => /Confermi\? \(/.test(c.content));
const digestOf = (comments: Array<{ content: string }>) => /Confermi\? \(([0-9a-f]+)\)/.exec(questions(comments).at(-1)?.content ?? "")?.[1] ?? "";

/** Says yes to the newest question of the card as soon as one is on it. */
function confirmEachQuestion(comments: Array<{ content: string }>, seen = { n: 0 }): () => void {
  const timer = setInterval(() => {
    const asked = questions(comments).length;
    if (asked > seen.n) { seen.n = asked; deliverAnswer(SESSION, { [confirmKey(digestOf(comments))]: CONFIRM_LABEL }); }
  }, 15);
  return () => clearInterval(timer);
}

/** A raw leg, as the bridge sends it: the key of the call plus the hold of its previous leg. */
async function leg(server: ReturnType<typeof boot>, key: string, hold?: string) {
  const res = await server.fetchImpl(`${ARGS.baseUrl}/api/sessions/${SESSION}/outbound/mail`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...MESSAGE, key, legMs: 120, ...(hold ? { hold } : {}) }),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

async function until(check: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("condition never met"); await Bun.sleep(20); }
}

describe("a mail leaves once", () => {
  test("restart between the send and its record: no second send, `unknown`, then found in Sent and recorded", async () => {
    const before = boot("mail-slow");
    const stop = confirmEachQuestion(before.comments);
    const call = callSendMail(ARGS, MESSAGE, before.fetchImpl, LEGS).catch((error: unknown) => error);
    // The CLI started and has not answered: this is where the process dies.
    await until(() => starts() === 1);
    stop();
    const key = (before.db.query("SELECT key FROM deliveries").get() as { key: string }).key;
    expect(before.ledger.registry.get(key)?.state).toBe("delivering");

    _resetOutboundHolds(); _resetRoutedAsks(); cancelAsk(SESSION, "restart");
    const after = boot("mail-box");
    expect(after.ledger.registry.get(key)?.state).toBe("unknown");
    // The check waits for the orphaned CLI: the CLI deadline plus 30 s.
    expect(timers.map((t) => t.ms)).toEqual([40_000]);

    const again = await leg(after, key.slice("mail:".length));
    expect(again.body.unknown).toBe(true);
    await call;
    // The late answer of the dead process cannot overwrite what boot judged.
    expect(after.ledger.registry.get(key)?.state).toBe("unknown");

    // The dead process's send did leave: Gmail has it in Sent.
    answer("triage.out", { messages: [{ id: "msg-1", from: "first@example.test", subject: MESSAGE.subject, date: "now" }] });
    answer("get-msg-1.out", gmailMessage("msg-1", MESSAGE.body));
    fireTimers();
    await until(() => after.ledger.registry.get(key)?.state === "delivered");
    expect(JSON.parse(after.ledger.registry.get(key)!.detail!).messageId).toBe("msg-1");
    expect(after.comments.some((c) => /era gia' partita prima del riavvio/.test(c.content))).toBe(true);
    expect(starts()).toBe(1);
    expect(sendCalls()).toBe(0);
    expect((await leg(after, key.slice("mail:".length))).body.sent).toBe(true);
  });

  test("confirmation given after a restart: the server sends from the row, once", async () => {
    const before = boot();
    const key = "call-after-restart-01";
    const first = await leg(before, key);
    expect(first.body.pending).toBe(true);
    expect(starts()).toBe(0);
    const askId = before.comments.find((c) => /Confermi\?/.test(c.content))!.id;

    _resetOutboundHolds(); _resetRoutedAsks(); cancelAsk(SESSION, "restart");
    const after = boot();
    expect(answerPendingMailFromThread(askId, CONFIRM_LABEL)).toBe(true);
    await until(() => after.ledger.registry.get(`mail:${key}`)?.state === "delivered");
    // A second click on the same question, and the bridge that still polls: nothing more leaves.
    expect(answerPendingMailFromThread(askId, CONFIRM_LABEL)).toBe(false);
    const polled = await leg(after, key);
    expect(polled.body.sent).toBe(true);
    expect(polled.body.messageId).toBe("msg-1");
    expect(starts()).toBe(1);
  });

  test("a no given after a restart closes the row and sends nothing", async () => {
    const before = boot();
    const key = "call-refused-0001";
    await leg(before, key);
    const askId = before.comments.find((c) => /Confermi\?/.test(c.content))!.id;
    _resetOutboundHolds(); _resetRoutedAsks(); cancelAsk(SESSION, "restart");
    const after = boot();
    expect(answerPendingMailFromThread(askId, "Annulla")).toBe(true);
    expect(after.ledger.registry.get(`mail:${key}`)?.state).toBe("not_delivered");
    expect((await leg(after, key)).body.refused).toBe(true);
    expect(starts()).toBe(0);
  });

  test("a click on the chat panel after a restart sends from the row, once", async () => {
    const server = boot();
    const key = "mail:call-chat-panel-01";
    const frozen = { dir: "", files: [] };
    server.ledger.registry.hold(key, "mail", {
      sessionKey: SESSION, account: "first", to: "someone@example.test", subject: "Quote", body: "Hello", frozen, toolCallId: "tool-chat-1", digest: "aaaa1111",
    });
    const asked = ["Invio una mail.\n\nConfermi? (aaaa1111)"];
    // Another session's panel with the same id is not this message.
    expect(answerMailFromChat("topic:other", "tool-chat-1", asked, CONFIRM_LABEL)).toBe("none");
    expect(answerMailFromChat(SESSION, "tool-chat-1", asked, CONFIRM_LABEL)).toBe("answered");
    await until(() => server.ledger.registry.get(key)?.state === "delivered");
    expect(answerMailFromChat(SESSION, "tool-chat-1", asked, CONFIRM_LABEL)).toBe("settled");
    expect(starts()).toBe(1);
  });

  test("two messages on one chat row: the click sends the message it names, never the other", async () => {
    const server = boot();
    const frozen = { dir: "", files: [] };
    const base = { sessionKey: SESSION, account: "first", to: "someone@example.test", body: "Hello", frozen, toolCallId: "tool-shared" };
    server.ledger.registry.hold("mail:call-two-aaaa-01", "mail", { ...base, subject: "Mail A", digest: "aaaa0001" });
    server.ledger.registry.hold("mail:call-two-bbbb-02", "mail", { ...base, subject: "Mail B", digest: "bbbb0002" });
    const asksA = ["Oggetto: Mail A\n\nConfermi? (aaaa0001)"];
    const asksB = ["Oggetto: Mail B\n\nConfermi? (bbbb0002)"];
    expect(answerMailFromChat(SESSION, "tool-shared", asksA, CONFIRM_LABEL)).toBe("answered");
    await until(() => server.ledger.registry.get("mail:call-two-aaaa-01")?.state === "delivered");
    // A is gone and B waits: the panel still showing A touches nothing.
    expect(answerMailFromChat(SESSION, "tool-shared", asksA, CONFIRM_LABEL)).toBe("settled");
    expect(server.ledger.registry.get("mail:call-two-bbbb-02")?.state).toBe("pending");
    expect(starts()).toBe(1);
    // A question that names neither row sends nothing and says so.
    expect(answerMailFromChat(SESSION, "tool-shared", ["Confermi? (cccc0003)"], CONFIRM_LABEL)).toBe("mismatch");
    expect(answerMailFromChat(SESSION, "tool-shared", asksB, CONFIRM_LABEL)).toBe("answered");
    await until(() => server.ledger.registry.get("mail:call-two-bbbb-02")?.state === "delivered");
    expect(starts()).toBe(2);
  });

  // The wiring, end to end: the gate paints on the last running `send_mail` of
  // the chat row, the route puts that row and the message fingerprint into the
  // register row, and a click after a restart is matched on the fingerprint.
  describe.each([
    { delivered: "Mail A", waiting: "Mail B" },
    { delivered: "Mail B", waiting: "Mail A" },
  ])("two send_mail of one model message, $delivered delivered and $waiting waiting", ({ delivered, waiting }) => {
    test("the click after a restart sends the waiting one, once, and never the other", async () => {
      const rows = [{ id: "row-1", tool_calls: "[]", blocks: JSON.stringify([
        { kind: "tool", toolCall: { id: "toolu_A", name: "mcp__topics__send_mail", status: "success" } },
        { kind: "tool", toolCall: { id: "toolu_B", name: "mcp__topics__send_mail", status: "running" } },
      ]) }];
      const server = boot("mail-ok", { messageRows: rows });
      const post = async (key: string, subject: string, hold?: string) => {
        const res = await server.fetchImpl(`${ARGS.baseUrl}/api/sessions/${SESSION}/outbound/mail`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...MESSAGE, subject, key, legMs: 120, ...(hold ? { hold } : {}) }),
        });
        return await res.json() as Record<string, unknown>;
      };
      const settle = async (key: string, subject: string) => {
        const first = await post(key, subject);
        expect(first.pending).toBe(true);
        deliverAnswer(SESSION, { [confirmKey(digestOf(server.comments))]: CONFIRM_LABEL });
        await post(key, subject, first.hold as string);
        _resetOutboundHolds(); _resetRoutedAsks(); cancelAsk(SESSION, "next message");
      };
      const keyOf = (subject: string) => `call-wiring-${subject.slice(-1).toLowerCase()}`;
      await settle(keyOf(delivered), delivered);
      expect(starts()).toBe(1);
      expect((await post(keyOf(waiting), waiting)).pending).toBe(true);
      const askOf = (index: number) => /Confermi\? \([0-9a-f]+\)/.exec(questions(server.comments)[index]!.content)![0];
      const askDelivered = askOf(0);
      const askWaiting = askOf(1);
      for (const subject of [delivered, waiting]) {
        const payload = server.ledger.registry.payloadOf<{ toolCallId?: string; digest?: string }>(`mail:${keyOf(subject)}`)!;
        expect(payload.toolCallId).toBe("toolu_B");
        expect(askOf(subject === delivered ? 0 : 1)).toBe(`Confermi? (${payload.digest})`);
      }

      // Restart: new process, nobody polling.
      _resetOutboundHolds(); _resetRoutedAsks(); cancelAsk(SESSION, "restart");
      const after = boot("mail-ok", { messageRows: rows });
      expect(answerMailFromChat(SESSION, "toolu_B", [askDelivered], CONFIRM_LABEL)).toBe("settled");
      expect(after.ledger.registry.get(`mail:${keyOf(waiting)}`)?.state).toBe("pending");
      expect(starts()).toBe(1);
      expect(answerMailFromChat(SESSION, "toolu_B", [askWaiting], CONFIRM_LABEL)).toBe("answered");
      await until(() => after.ledger.registry.get(`mail:${keyOf(waiting)}`)?.state === "delivered");
      expect(starts()).toBe(2);
    });
  });

  test("two identical messages on one chat row: the one still waiting is picked", () => {
    const rows = [{ key: "k1", state: "delivered", digest: "abcd0001" }, { key: "k2", state: "pending", digest: "abcd0001" }];
    expect(pickChatMailRow(rows, ["Confermi? (abcd0001)"])).toEqual({ row: rows[1]! });
  });

  test("a no on the chat panel after a restart closes the row and sends nothing", () => {
    const server = boot();
    const key = "mail:call-chat-panel-02";
    server.ledger.registry.hold(key, "mail", {
      sessionKey: SESSION, account: "first", to: "someone@example.test", subject: "Quote", body: "Hello", frozen: { dir: "", files: [] }, toolCallId: "tool-chat-2", digest: "dddd0004",
    });
    expect(answerMailFromChat(SESSION, "tool-chat-2", ["Confermi? (dddd0004)"], "Annulla")).toBe("answered");
    expect(server.ledger.registry.get(key)?.state).toBe("not_delivered");
    expect(starts()).toBe(0);
  });

  test("`failed` is final for its key: a retry starts nothing", async () => {
    const server = boot("mail-fail");
    const stop = confirmEachQuestion(server.comments);
    await expect(callSendMail(ARGS, MESSAGE, server.fetchImpl, LEGS)).rejects.toThrow(/send_failed|exited 1/);
    stop();
    const key = (server.db.query("SELECT key FROM deliveries").get() as { key: string }).key;
    expect(server.ledger.registry.get(key)?.state).toBe("delivery_failed");
    const again = await leg(server, key.slice("mail:".length));
    expect(again.status).toBe(502);
    expect(starts()).toBe(1);
  });
});

describe("one call, one question; two calls, two", () => {
  test("the same content asked twice is two questions and two mails", async () => {
    const server = boot();
    const stop = confirmEachQuestion(server.comments);
    const a = await callSendMail(ARGS, MESSAGE, server.fetchImpl, LEGS);
    const b = await callSendMail(ARGS, MESSAGE, server.fetchImpl, LEGS);
    stop();
    expect(a).toContain("Message id: msg-1");
    expect(b).toContain("Message id: msg-2");
    expect(questions(server.comments)).toHaveLength(2);
    expect(starts()).toBe(2);
  });

  test("a call whose answer is lost retries with its key: one question, one mail", async () => {
    const server = boot();
    const stop = confirmEachQuestion(server.comments);
    let dropped = false;
    // The send happens on the server, and the socket dies before its answer arrives.
    const dropOnce = (async (url: string | URL | Request, init?: RequestInit) => {
      const res = await server.fetchImpl(url, init);
      const peek = await res.clone().json() as Record<string, unknown>;
      if (peek.sent && !dropped) { dropped = true; throw new TypeError("socket hang up"); }
      return res;
    }) as typeof fetch;
    const out = await callSendMail(ARGS, MESSAGE, dropOnce, LEGS);
    stop();
    expect(dropped).toBe(true);
    expect(out).toContain("Message id: msg-1");
    expect(questions(server.comments)).toHaveLength(1);
    expect(starts()).toBe(1);
  });
});

/** Leaves on the register file what a server killed mid-send leaves: a `delivering` mail row with its payload. */
function plantCut(key: string, over: Record<string, unknown> = {}): string {
  const db = openRegister();
  try {
    const registry = createMailLedger(db).registry;
    registry.hold(key, "mail", { sessionKey: SESSION, account: "first", ...MESSAGE, frozen: { dir: "", files: [] }, ...over });
    registry.start(key);
  } finally { db.close(); }
  return key;
}

/** Fires the scheduled checks until `done` holds; each round may schedule the next. */
async function fireUntil(done: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("condition never met");
    fireTimers();
    await Bun.sleep(30);
  }
}

describe("a cut mail resumes by itself, never twice", () => {
  const told = (comments: Array<{ content: string }>, pattern: RegExp) => comments.filter((c) => pattern.test(c.content)).length;

  test("Gmail, not in Sent: sent again exactly once", async () => {
    const key = plantCut("mail:cut-absent-01");
    const server = boot("mail-box");
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    answer("triage.out", { resultSizeEstimate: 0 });
    await fireUntil(() => server.ledger.registry.get(key)?.state === "delivered");
    expect(sendCalls()).toBe(1);
    expect(told(server.comments, /non risulta partita .*: la rimando/)).toBe(1);
    expect(JSON.parse(server.ledger.registry.get(key)!.detail!).messageId).toBe("resent-1");
    // A later boot finds nothing left to check.
    boot("mail-box");
    expect(timers).toHaveLength(0);
  });

  // MACHINE-27: the mail belongs to the real primary, which may have sent it.
  test("a quiet copy of the database never checks nor sends a cut mail; a normal boot still does", async () => {
    const key = plantCut("mail:cut-quiet-01");
    answer("triage.out", { resultSizeEstimate: 0 });
    process.env.TOPICS_QUIET = "1";
    try {
      const copy = boot("mail-box");
      expect(timers).toHaveLength(0);
      expect(starts()).toBe(0);
      expect(copy.ledger.registry.get(key)?.state).toBe("unknown");
    } finally {
      delete process.env.TOPICS_QUIET;
    }
    const primary = boot("mail-box");
    await fireUntil(() => primary.ledger.registry.get(key)?.state === "delivered");
    expect(sendCalls()).toBe(1);
  });

  test("two boots before the check: both timers fire, one send", async () => {
    const key = plantCut("mail:cut-twice-01");
    const first = boot("mail-box");
    const second = boot("mail-box");
    expect(timers).toHaveLength(2);
    answer("triage.out", { messages: [] });
    fireTimers();
    await until(() => first.ledger.registry.get(key)?.state === "delivered");
    await Bun.sleep(300);
    expect(sendCalls()).toBe(1);
    expect(second.ledger.registry.get(key)?.state).toBe("delivered");
  });

  // ONE OWNER PER ROW. The chat click (main, 96e176348f) moves only a `pending`
  // row and answers "settled" to any other state; the resume moves only an
  // `unknown` one. A cut row is never `pending` again, so the two roads cannot
  // both send it, in either order.
  test("the resume resends a cut mail, then the person clicks in chat: one send, the chat is told it is done", async () => {
    const key = plantCut("mail:cut-chat-after", { toolCallId: "tool-cut-after", digest: "eeee0001" });
    const server = boot("mail-box");
    answer("triage.out", { messages: [] });
    await fireUntil(() => server.ledger.registry.get(key)?.state === "delivered");
    expect(sendCalls()).toBe(1);
    expect(answerMailFromChat(SESSION, "tool-cut-after", ["Confermi? (eeee0001)"], CONFIRM_LABEL)).toBe("settled");
    await Bun.sleep(200);
    expect(sendCalls()).toBe(1);
    expect(server.ledger.registry.get(key)?.state).toBe("delivered");
  });

  test("the person clicks in chat on a cut mail before the check, then the resume: one send", async () => {
    const key = plantCut("mail:cut-chat-first", { toolCallId: "tool-cut-first", digest: "eeee0002" });
    const server = boot("mail-box");
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    // The click lands while the check is still waiting: it touches nothing.
    expect(answerMailFromChat(SESSION, "tool-cut-first", ["Confermi? (eeee0002)"], CONFIRM_LABEL)).toBe("settled");
    await Bun.sleep(200);
    expect(sendCalls()).toBe(0);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    answer("triage.out", { messages: [] });
    await fireUntil(() => server.ledger.registry.get(key)?.state === "delivered");
    expect(sendCalls()).toBe(1);
    // A second click after the resend changes nothing either.
    expect(answerMailFromChat(SESSION, "tool-cut-first", ["Confermi? (eeee0002)"], CONFIRM_LABEL)).toBe("settled");
    await Bun.sleep(200);
    expect(sendCalls()).toBe(1);
  });

  test("a search that fails: no send, stays `unknown`, retried; after the last retry the card is told once", async () => {
    const key = plantCut("mail:cut-failing-01");
    const server = boot("mail-box");
    answer("triage.out", "Using keyring backend: keyring");
    answer("triage.exit", "1");
    fireTimers();
    await until(() => timers.length === 1);
    expect(timers[0].ms).toBe(60_000);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    await fireUntil(() => told(server.comments, /non sono riuscito a controllare la posta inviata/) === 1);
    await Bun.sleep(100);
    expect(timers).toHaveLength(0);
    expect(sendCalls()).toBe(0);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    // The next boot tries again, and does not tell the card a second time.
    const next = boot("mail-box");
    await fireUntil(() => timers.length === 0 && (readFileSync(ARGV_LOG, "utf8").match(/\+triage/g) ?? []).length === 6);
    await Bun.sleep(100);
    expect(told(next.comments, /non sono riuscito/)).toBe(0);
    expect(sendCalls()).toBe(0);
  });

  test("malformed search output is a failure, not an absence: no send", async () => {
    const key = plantCut("mail:cut-garbled-1");
    const server = boot("mail-box");
    answer("triage.out", '{"messages":"none"}');
    fireTimers();
    await until(() => timers.length === 1);
    expect(sendCalls()).toBe(0);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
  });

  test("same subject, other text: ambiguous, settled, told once, never sent", async () => {
    const key = plantCut("mail:cut-ambiguous");
    const server = boot("mail-box");
    answer("triage.out", { messages: [{ id: "g-other", subject: MESSAGE.subject }] });
    answer("get-g-other.out", gmailMessage("g-other", "Another text entirely."));
    fireTimers();
    await until(() => told(server.comments, /stesso oggetto .* testo diverso/) === 1);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    expect(sendCalls()).toBe(0);
    boot("mail-box");
    expect(timers).toHaveLength(0);
  });

  test("a get that fails: failed, no send", async () => {
    const key = plantCut("mail:cut-get-fails");
    const server = boot("mail-box");
    answer("triage.out", { messages: [{ id: "g-unreadable", subject: MESSAGE.subject }] });
    fireTimers();
    await until(() => timers.length === 1);
    expect(sendCalls()).toBe(0);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
  });

  /** A row of Topics already delivered, asked `askedMs` ago and delivered now, whose send printed `messageId`. */
  function plantDelivered(key: string, messageId: string, askedMs: number, account = "first"): void {
    const db = openRegister();
    db.run("INSERT INTO deliveries (key, kind, state, attempts, detail, payload_json, created_at, updated_at) VALUES (?, 'mail', 'delivered', 1, ?, ?, ?, ?)",
      [key, JSON.stringify({ account, to: MESSAGE.to, subject: MESSAGE.subject, traced: true, messageId }),
        JSON.stringify({ sessionKey: SESSION, account, ...MESSAGE, frozen: { dir: "", files: [] } }),
        new Date(Date.now() - askedMs).toISOString(), new Date().toISOString()]);
    db.close();
  }

  test("a same-subject mail recorded on a row asked BEFORE the cut one is that row's: absent, one send", async () => {
    plantDelivered("mail:earlier-0001", "g-earlier", 3_600_000);
    const key = plantCut("mail:cut-recurring");
    const server = boot("mail-box");
    answer("triage.out", { messages: [{ id: "g-earlier", subject: MESSAGE.subject }] });
    answer("get-g-earlier.out", gmailMessage("g-earlier", MESSAGE.body));
    await fireUntil(() => server.ledger.registry.get(key)?.state === "delivered");
    expect(sendCalls()).toBe(1);
    expect(readFileSync(ARGV_LOG, "utf8")).not.toContain("messages get");
  });

  test("a same-subject mail recorded on a row asked AFTER the cut one (asked again during the wait): told, never resent", async () => {
    const key = plantCut("mail:cut-asked-again");
    await Bun.sleep(5);
    plantDelivered("mail:asked-again-01", "g-again", 0);
    const server = boot("mail-box");
    answer("triage.out", { messages: [{ id: "g-again", subject: MESSAGE.subject }] });
    fireTimers();
    await until(() => told(server.comments, /un'altra mail con lo stesso oggetto/) === 1);
    expect(sendCalls()).toBe(0);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
  });

  test("a sent message larger than the default output cap of the CLI runner still parses: found", async () => {
    const body = `Dear client,\n${"the quote covers every line we discussed. ".repeat(150)}\nRegards`;
    const key = plantCut("mail:cut-long-body", { body });
    const server = boot("mail-box");
    answer("triage.out", { messages: [{ id: "g-long", subject: MESSAGE.subject }] });
    answer("get-g-long.out", JSON.stringify(gmailMessage("g-long", body), null, 2));
    expect(readFileSync(join(root, "get-g-long.out"), "utf8").length).toBeGreaterThan(4000);
    fireTimers();
    await until(() => server.ledger.registry.get(key)?.state === "delivered", 5_000);
    expect(sendCalls()).toBe(0);
  });

  test("a resend whose frozen copies are gone does not leave without them", async () => {
    const gone = join(root, "staging-gone");
    const key = plantCut("mail:cut-no-copies", { frozen: { dir: gone, files: [{ path: join(gone, "quote.pdf"), name: "quote.pdf", bytes: 3, sha256: "0".repeat(64), shortSha: "00000000" }] } });
    const server = boot("mail-box");
    answer("triage.out", { messages: [] });
    await fireUntil(() => server.ledger.registry.get(key)?.state === "not_delivered");
    expect(sendCalls()).toBe(0);
    expect(told(server.comments, /^Invio NON partito .*quote\.pdf/)).toBe(1);
  });

  test("Exchange, not in Sent Items: never resent, settled, told once", async () => {
    const key = plantCut("mail:cut-exchange-1", { account: "second" });
    const server = boot("mail-box");
    answer("search.out", []);
    fireTimers();
    await until(() => told(server.comments, /copia solo dopo averla spedita/) === 1);
    expect(sendCalls()).toBe(0);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    expect(readFileSync(ARGV_LOG, "utf8")).toContain('mail_search {"folder":"Sent Items"');
    boot("mail-box");
    expect(timers).toHaveLength(0);
  });

  const exchangeCopy = { uid: 77, seq: 1, date: new Date().toISOString(), from: "second@example.test", to: MESSAGE.to, cc: "", subject: MESSAGE.subject, seen: true, flagged: false };

  test("Exchange, found in Sent Items with the same text: delivered with its uid", async () => {
    const key = plantCut("mail:cut-exchange-2", { account: "second" });
    const server = boot("mail-box");
    answer("search.out", [exchangeCopy]);
    answer("read-77.out", { uid: 77, subject: MESSAGE.subject, text: `${MESSAGE.body}\r\n` });
    fireTimers();
    await until(() => server.ledger.registry.get(key)?.state === "delivered");
    expect(JSON.parse(server.ledger.registry.get(key)!.detail!).messageId).toBe("77");
    expect(sendCalls()).toBe(0);
  });

  test("Exchange, a same-subject copy another delivered row may own: never recorded as this one's", async () => {
    // That row's send printed an SMTP Message-ID, which no uid of the folder can equal.
    plantDelivered("mail:exchange-earlier", "<a1@mail.example.test>", 60_000, "second");
    const key = plantCut("mail:cut-exchange-3", { account: "second" });
    const server = boot("mail-box");
    answer("search.out", [exchangeCopy]);
    answer("read-77.out", { uid: 77, subject: MESSAGE.subject, text: MESSAGE.body });
    fireTimers();
    await until(() => told(server.comments, /un'altra mail con lo stesso oggetto/) === 1);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    expect(sendCalls()).toBe(0);
  });

  test("a send whose CLI hits its deadline ends `unknown`, and the check waits for the real sender to finish", async () => {
    const server = boot("mail-box", { cliTimeoutMs: 800 });
    answer("send.sleep", "2");
    // Sent is empty while the orphaned sender uploads; its copy lands there when it is done.
    answer("triage.out", { messages: [] });
    answer("late-triage.out", { messages: [{ id: "g-late", subject: MESSAGE.subject }] });
    answer("late-get-g-late.out", gmailMessage("g-late", MESSAGE.body));
    const stop = confirmEachQuestion(server.comments);
    await expect(callSendMail(ARGS, MESSAGE, server.fetchImpl, LEGS)).rejects.toThrow(/may already have gone out/);
    stop();
    const key = (server.db.query("SELECT key FROM deliveries").get() as { key: string }).key;
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    await until(() => timers.length === 1, 5_000);
    expect(timers.map((t) => t.ms)).toEqual([30_800]);
    // The timer stands for the wait: fired at once, the folder must already hold the copy.
    fireTimers();
    await until(() => server.ledger.registry.get(key)?.state !== "unknown" || sendCalls() > 1, 5_000);
    await Bun.sleep(100);
    expect(sendCalls()).toBe(1);
    expect(server.ledger.registry.get(key)?.state).toBe("delivered");
    // No restart happened: the card does not say one did.
    expect(told(server.comments, /era partita anche se la CLI non aveva risposto in tempo/)).toBe(1);
    expect(told(server.comments, /riavvio|server si era fermato/)).toBe(0);
  });

  test("a resend that is cut again is not sent a third time: settled, told once", async () => {
    const key = plantCut("mail:cut-resend-cut");
    const server = boot("mail-box", { cliTimeoutMs: 500 });
    answer("send.sleep", "1");
    answer("triage.out", { messages: [] });
    await fireUntil(() => told(server.comments, /gia' rimandata una volta/) === 1, 10_000);
    await Bun.sleep(1_500);
    fireTimers();
    await Bun.sleep(200);
    expect(sendCalls()).toBe(1);
    expect(server.ledger.registry.get(key)?.state).toBe("unknown");
    expect(timers).toHaveLength(0);
    boot("mail-box");
    expect(timers).toHaveLength(0);
  });
});

describe("messageIdOf", () => {
  test("reads `id` or `messageId`, and nothing from text that is not JSON", () => {
    expect(messageIdOf('{"id":"18c2f","threadId":"t"}')).toBe("18c2f");
    expect(messageIdOf('log line\n{"messageId":"<a@b>"}')).toBe("<a@b>");
    expect(messageIdOf("sent")).toBeUndefined();
  });
});

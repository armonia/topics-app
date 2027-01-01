/**
 * S11, chat, messages and providers: topicsRouter, orchestratorSessionsRouter
 * and goalsRouter.
 *
 * Nothing leaves the machine and no real agent CLI, browser or account is used.
 * The model is an OpenAI-compatible endpoint served by this file on loopback:
 * it answers at once, or holds the turn open when the prompt says HOLD.
 *
 * Good answers NOT recorded, and why (their refusals are):
 * - sessions|topics/browser/open-pane: opening a pane starts Chromium. The good
 *   answer of the `browser` prefix routes is recorded on close-pane, list-tabs
 *   and login-done.
 * - sessions|topics/browser/import-chrome: reads the real Chrome cookies of the person.
 * - sessions|topics/browser/:tool: drives a real Chromium.
 * - topics/:id/side-question (POST): forks a live Claude Code session.
 * - sessions/:key/outbound/mail: sends a mail through a configured account.
 * - sessions/:key/outbound/google: calls Google through the person's CLI and OAuth client.
 * - person-key/code (202): sends a code on the owner's channel.
 *
 * Platform: person-key and the permission grants answer as on Linux (no root
 * anchor, no enrolled key); on macOS they differ by design.
 *
 * For whoever regenerates the map: `scripts/rust-port/map.ts` credits a request
 * to the first claim that matches it, so the two `…/browser(?:\/|$)` regexes and
 * the first `resumable-sessions` claim hide the twelve pane routes and the second
 * one. They have cases here.
 *
 * Common additions this file does without: `normalize` does not mask the scratch
 * path once it is re-encoded (a transcript folder name, a project id), so those
 * two cases compare shapes only.
 *
 * Behaviour of Bun worth knowing before the port, recorded as it is:
 * - POST /api/topics/reorder answers ok for ids that do not exist.
 * - POST /api/topics/:id/system-message and POST /api/topics/:id/link take no
 *   account of who calls.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const NOBODY = "00000000-0000-4000-8000-000000000000";
const NO_SESSION = "topic:00000000";
const WHEN = "2026-01-02T03:04:05.000Z";
const RESUMABLE = "11111111-1111-4111-8111-111111111111";
const ADOPTABLE = "22222222-2222-4222-8222-222222222222";

/** The model. A prompt with HOLD gets one piece and then nothing: the turn stays open. */
function startModel(): string {
  const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "contract-model" }] });
      const body = (await req.json().catch(() => ({}))) as { stream?: boolean; messages?: { role: string; content: unknown }[] };
      const asked = JSON.stringify(body.messages?.filter((m) => m.role === "user").at(-1)?.content ?? "");
      if (!body.stream) return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "Model answer." }, finish_reason: "stop" }] });
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(out) {
          out.enqueue(encoder.encode(chunk({ content: "Model answer." })));
          if (asked.includes("HOLD")) return;
          out.enqueue(encoder.encode(`${chunk({}, "stop")}data: [DONE]\n\n`));
          out.close();
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  server.unref();
  return `http://127.0.0.1:${server.port}/v1`;
}

const jsonl = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const transcript = (sessionId: string, cwd: string) => jsonl([
  { type: "user", sessionId, cwd, uuid: `${sessionId}-u`, timestamp: WHEN, message: { role: "user", content: "Contract transcript question" } },
  { type: "assistant", sessionId, cwd, uuid: `${sessionId}-a`, timestamp: WHEN, message: { role: "assistant", model: "claude-contract", content: [{ type: "text", text: "Contract transcript answer" }] } },
]);

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** Pairs a device and returns its cookie. Synchronous: it runs while a case is built. */
function pairDevice(base: string): string {
  const script = `
    const post = (p, b) => fetch(process.argv[1] + p, { method: "POST", headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (iPhone)" }, body: JSON.stringify(b) }).then((r) => r.json());
    const asked = await post("/api/auth/pair/request", {});
    await post("/api/auth/pair/approve", { requestId: asked.requestId });
    const got = await fetch(process.argv[1] + "/api/auth/pair/status?requestId=" + asked.requestId + "&claim=" + asked.claim);
    process.stdout.write(got.headers.getSetCookie()[0].split(";")[0]);`;
  return Bun.spawnSync([process.execPath, "-e", script, base]).stdout.toString();
}

export function cases(target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const live = repo !== "/unused";
  const model = live ? startModel() : "";
  const transcripts = join(target.home, ".claude/projects");
  const imported = join(transcripts, "contract-import/imported.jsonl");
  const adoptable = join(transcripts, "contract-adopt", `${ADOPTABLE}.jsonl`);
  if (live) {
    write(join(target.home, ".claude/commands/contract-command.md"), "---\ndescription: A contract command\n---\nSay the contract.\n");
    write(join(transcripts, repo.replace(/[^a-zA-Z0-9]/g, "-"), `${RESUMABLE}.jsonl`), transcript(RESUMABLE, repo));
    write(adoptable, transcript(ADOPTABLE, repo));
    write(imported, transcript("imported", repo));
    write(join(target.home, "outside.jsonl"), transcript("outside", repo));
  }

  type Spec = { match?: Case["match"]; keep?: Case["keep"]; headers?: () => Record<string, string> };
  /** A case whose path and body are built when it runs, after the ids they need were kept. */
  const at = (name: string, method: string, path: string | (() => string), body?: unknown, spec: Spec = {}): Case => {
    const c = later({
      name, method, match: spec.match ?? "value", keep: spec.keep,
      path: typeof path === "string" ? () => path : path,
      body: () => (typeof body === "function" ? (body as () => unknown)() : body),
    });
    if (spec.headers) Object.defineProperty(c, "headers", { get: spec.headers, enumerable: true });
    return c;
  };
  const daemon = () => ({ "x-daemon-token": target.daemonToken() });
  /** The mark the app puts on what the person does by hand. */
  const person = () => ({ "x-topics-action-origin": "interface" });

  const id = (name: string) => kept[name]!;
  const key = (name: string) => encodeURIComponent(kept[`${name}Key`]!);
  const topicPath = (name: string, rest = "") => () => `/api/topics/${id(name)}${rest}`;
  const sessionPath = (name: string, rest: string) => () => `/api/sessions/${key(name)}${rest}`;

  /** A topic, its id kept under `name` and its session key under `<name>Key`. */
  const topic = (name: string, body: () => object = () => ({})): Case =>
    at(`a topic: ${name}`, "POST", "/api/topics", () => ({ name: `Slice ${name}`, ...body() }), {
      match: "keys",
      keep: (b) => { keep(name, (t) => t.id)(b); keep(`${name}Key`, (t) => t.sessionKey)(b); },
    });
  const seed = (name: string, topicName: string, role: string, content: string, order: number, extra: object = {}): Case =>
    at(`seed ${name}`, "POST", "/api/test/seed-message", () => ({ id: `contract-${name}`, sessionKey: id(`${topicName}Key`), role, content, sortOrder: order, timestamp: WHEN, ...extra }));
  /**
   * A leg of a question nobody answers: it also gives a turn in flight the time to end. The model is served by
   * this process, so nothing here may block on the turn: the time is wide, for a machine under load.
   */
  const wait = (name: string): Case =>
    at(`a pause, ${name}`, "POST", `/api/sessions/${encodeURIComponent("contract-pause")}/permission`, { toolName: "ContractPause", toolUseId: `pause-${name}`, legMs: 4000 });
  const chat = (topicName: string, text: string, extra: object = {}) => () => ({ sessionKey: id(`${topicName}Key`), messages: [{ role: "user", content: text }], ...extra });

  return [
    at("register the project", "POST", "/api/projects", { name: "contract", path: repo }, { match: "shape" }),
    topic("main"),
    topic("other"),
    topic("project", () => ({ projectPath: repo })),
    topic("empty"),

    // --- Slash commands, resumable sessions, previews ---
    at("a slash command", "GET", "/api/slash-commands/contract-command"),
    at("a slash command that is not there", "GET", "/api/slash-commands/contract-missing"),
    at("a slash command with a path for a name", "GET", "/api/slash-commands/..%2Fetc"),
    // Shape only: `transcriptPath` holds the scratch path re-encoded as a folder name, which `normalize` does not know.
    at("resumable sessions of a project chat", "GET", topicPath("project", "/resumable-sessions"), undefined, { match: "shape" }),
    at("resumable sessions of a chat without project", "GET", topicPath("main", "/resumable-sessions")),
    at("resumable sessions of no chat", "GET", `/api/topics/${NOBODY}/resumable-sessions`),
    at("start a preview", "POST", topicPath("main", "/preview"), {}),
    at("preview of no chat", "POST", `/api/topics/${NOBODY}/preview`, {}),

    // --- Adopting and importing transcripts ---
    at("adopt a claude session", "POST", "/api/topics/adopt-claude", { sessionId: ADOPTABLE, name: "Adopted" }, { keep: keep("adopted", (b) => b.id) }),
    at("adopt it again", "POST", "/api/topics/adopt-claude", { sessionId: ADOPTABLE }),
    at("messages of the adopted chat", "GET", topicPath("adopted", "/messages")),
    at("adopt a session id with a path", "POST", "/api/topics/adopt-claude", { sessionId: "../x" }),
    at("adopt a session without transcript", "POST", "/api/topics/adopt-claude", { sessionId: NOBODY }),
    at("import a transcript", "POST", "/api/transcripts/import", { provider: "claude-code", path: imported, sessionKey: "external:contract-import" }),
    at("find in the imported transcript", "POST", "/api/history-find", { sessionKey: "external:contract-import", query: "transcript" }),
    at("import under a chat key nobody has", "POST", "/api/transcripts/import", { provider: "claude-code", path: imported, sessionKey: "contract-import" }),
    at("import for an unknown provider", "POST", "/api/transcripts/import", { provider: "nobody", path: imported }),
    at("import a missing transcript", "POST", "/api/transcripts/import", { provider: "claude-code", path: join(transcripts, "none.jsonl") }),
    at("import a file outside the store", "POST", "/api/transcripts/import", { provider: "claude-code", path: join(target.home, "outside.jsonl") }),

    // --- Messages: system message, one row, tool detail, find, search, changes ---
    seed("question", "project", "user", "Where is the zebrafinch?", 1),
    seed("answer", "project", "assistant", "In untracked.txt.", 2, {
      toolCalls: [{ id: "contract-tool", name: "Write", args: { file_path: join(repo, "untracked.txt"), content: "new\n" }, status: "success", result: "written", detail: "one line written" }],
    }),
    at("one message", "GET", topicPath("project", "/messages/contract-answer")),
    at("a message of another chat", "GET", topicPath("main", "/messages/contract-answer")),
    at("tool detail", "GET", "/api/messages/contract-answer/tool/contract-tool/detail"),
    at("tool detail of no tool", "GET", "/api/messages/contract-answer/tool/nothing/detail"),
    at("tool detail of no message", "GET", "/api/messages/nothing/tool/contract-tool/detail"),
    at("find in a chat", "POST", "/api/history-find", () => ({ sessionKey: id("projectKey"), query: "zebrafinch" })),
    at("find without a session", "POST", "/api/history-find", { query: "zebrafinch" }),
    at("find a query too long", "POST", "/api/history-find", { sessionKey: "contract", query: "x".repeat(501) }),
    at("search", "POST", "/api/search", { query: "zebrafinch" }),
    at("search without a query", "POST", "/api/search", {}),
    at("changes of a chat", "GET", topicPath("project", "/changes")),
    at("changes of no chat", "GET", `/api/topics/${NOBODY}/changes`),
    at("changeset of a chat", "GET", topicPath("project", "/changes/diff")),
    at("one file of the changeset", "GET", topicPath("project", "/changes/diff?file=untracked.txt")),
    at("a file outside the changeset", "GET", topicPath("project", "/changes/diff?file=src%2Findex.ts")),
    at("changeset of no chat", "GET", `/api/topics/${NOBODY}/changes/diff`),
    at("a system message", "POST", topicPath("main", "/system-message"), { content: "A service line." }),
    at("messages after the system message", "GET", topicPath("main", "/messages")),
    at("a system message without content", "POST", topicPath("main", "/system-message"), {}),
    at("a system message to no chat", "POST", `/api/topics/${NOBODY}/system-message`, { content: "x" }),

    // --- Links, order, bulk archive ---
    at("link two chats", "POST", topicPath("main", "/link"), () => ({ targetId: id("other") })),
    at("the linked chat", "GET", topicPath("main")),
    at("link without a target", "POST", topicPath("main", "/link"), {}),
    at("link to no chat", "POST", topicPath("main", "/link"), { targetId: NOBODY }),
    at("unlink them", "DELETE", () => `/api/topics/${id("main")}/link/${id("other")}`),
    at("the unlinked chat", "GET", topicPath("main")),
    at("unlink from no chat", "DELETE", `/api/topics/${NOBODY}/link/${NOBODY}`),
    at("reorder", "POST", "/api/topics/reorder", () => ({ order: [id("other"), id("main")] })),
    at("the first after the reorder", "GET", topicPath("other")),
    at("reorder without an order", "POST", "/api/topics/reorder", {}),
    at("archive the project chats", "POST", "/api/topics/bulk-archive", { projectPath: repo, archived: true }, { match: "shape" }),
    at("a chat archived in bulk", "GET", topicPath("project")),
    at("reopen the project chats", "POST", "/api/topics/bulk-archive", { projectPath: repo, archived: false }, { match: "shape" }),
    at("a chat reopened in bulk", "GET", topicPath("project")),
    at("bulk archive without the flag", "POST", "/api/topics/bulk-archive", { projectPath: repo }),
    at("bulk archive of no project", "POST", "/api/topics/bulk-archive", { projectPath: "/nothing", archived: true }),

    // --- Project, live work, open ---
    // Shape only: the id ends in a hash of the project's scratch path.
    at("project id of a chat", "GET", topicPath("project", "/project-id"), undefined, { match: "shape" }),
    at("project id of a chat without project", "GET", topicPath("main", "/project-id")),
    at("live work of a chat", "GET", topicPath("main", "/live-work")),
    at("live work of no chat", "GET", `/api/topics/${NOBODY}/live-work`),
    at("open a project", "POST", "/api/open-project", { path: repo }),
    at("open a project without a path", "POST", "/api/open-project", {}),
    at("open a folder that is not there", "POST", "/api/open-project", { path: "/nothing/here" }),

    // --- Session control ---
    at("switch topic", "POST", sessionPath("main", "/switch-topic"), () => ({ topicId: id("other") })),
    at("switch without a target", "POST", sessionPath("main", "/switch-topic"), {}),
    at("switch from no session", "POST", `/api/sessions/${NO_SESSION}/switch-topic`, { topicId: NOBODY }),
    at("new topic from a chat", "POST", sessionPath("main", "/new-topic"), { title: "Born from a chat" }, { keep: keep("born", (b) => b.topicId) }),
    at("read the new topic", "GET", topicPath("born")),
    at("new topic without a title", "POST", sessionPath("main", "/new-topic"), {}),
    at("new topic from no session", "POST", `/api/sessions/${NO_SESSION}/new-topic`, { title: "x" }),
    at("create a project", "POST", sessionPath("main", "/create-project"), { name: "contract-born" }),
    at("the chat bound to the new project", "GET", topicPath("main")),
    at("create the same project again", "POST", sessionPath("main", "/create-project"), { name: "contract-born" }),
    at("create a project without a name", "POST", sessionPath("main", "/create-project"), {}),
    at("open a project by name", "POST", sessionPath("other", "/open-project"), { ref: "contract" }),
    at("the chat bound to the opened project", "GET", topicPath("other")),
    at("open an unknown project", "POST", sessionPath("other", "/open-project"), { ref: "/etc" }),

    // --- Terminal tab into a project: a local shell through the PTY bridge ---
    at("a terminal tab", "POST", "/api/terminal/sessions", {}, { match: "keys", keep: keep("terminal", (b) => b.id) }),
    at("move the tab into a project", "POST", () => `/api/sessions/${id("terminal")}/move-to-project`, { projectPath: repo }, { match: "keys" }),
    at("move a chat as if it were a tab", "POST", sessionPath("main", "/move-to-project"), { projectPath: repo }),
    at("move without a path", "POST", sessionPath("main", "/move-to-project"), {}),
    at("move to a folder that is not there", "POST", sessionPath("main", "/move-to-project"), { projectPath: "/nothing/here" }),

    // --- Moving chats ---
    at("move a chat under another", "POST", topicPath("empty", "/move"), () => ({ parent: id("other") }), { headers: person }),
    at("the moved chat", "GET", topicPath("empty")),
    at("move to a folder that does not exist", "POST", topicPath("empty", "/move"), { projectPath: join(repo, "nothing") }),
    at("an agent moves without naming itself", "POST", topicPath("empty", "/move"), { parent: null }, { headers: daemon }),
    at("an agent moves its own chat", "POST", sessionPath("empty", "/move-chat"), () => ({ topicId: id("empty"), parent: null }), { headers: daemon }),
    at("an agent moves a chat that is not its own", "POST", sessionPath("main", "/move-chat"), () => ({ topicId: id("empty"), parent: null }), { headers: daemon }),
    at("an agent moves a chat without naming it", "POST", sessionPath("main", "/move-chat"), {}, { headers: daemon }),
    at("move-chat without a credential", "POST", sessionPath("main", "/move-chat"), {}),
    at("move grant of no session", "GET", `/api/sessions/${NO_SESSION}/move-grant`),
    at("move grant, none", "GET", sessionPath("main", "/move-grant")),
    at("give the move grant", "PUT", sessionPath("main", "/move-grant"), { granted: true }, { headers: person }),
    at("move grant, given", "GET", sessionPath("main", "/move-grant")),
    at("an agent cannot grant itself", "PUT", sessionPath("main", "/move-grant"), { granted: true }, { headers: daemon }),
    at("move grant without a flag", "PUT", sessionPath("main", "/move-grant"), {}),

    // --- Person key ---
    at("approve a key from a paired phone", "POST", "/api/person-key/approve", { fingerprint: "0123456789abcdef" }, { headers: () => { kept.cookie ??= pairDevice(target.base); return { cookie: kept.cookie, ...person() }; } }),
    at("approve a malformed fingerprint", "POST", "/api/person-key/approve", { fingerprint: "nope" }, { headers: () => ({ cookie: id("cookie"), ...person() }) }),
    at("approve from this machine", "POST", "/api/person-key/approve", { fingerprint: "0123456789abcdef" }),
    at("ask for a code without a channel", "POST", "/api/person-key/code", {}, { headers: person }),
    at("a bare request asks for a code", "POST", "/api/person-key/code", {}),
    at("an agent asks for a code", "POST", "/api/person-key/code", {}, { headers: daemon }),

    // --- Question, permission, grants ---
    seed("panel", "main", "assistant", "", 10, {
      toolCalls: [{ id: "contract-ask", name: "mcp__topics__ask_user_question", args: { questions: [{ question: "Go on?", class: "decision" }] }, status: "waiting_for_input" }],
    }),
    at("ask the person, one leg", "POST", sessionPath("main", "/ask-user"), { questions: [{ question: "Go on?", class: "decision", options: ["yes", "no"] }], legMs: 100 }),
    at("answer the question", "POST", "/api/chat/tool-response", () => ({ sessionKey: id("mainKey"), toolCallId: "contract-ask", response: { kind: "questions", answers: { "Go on?": "yes" } } })),
    at("the next leg has the answer", "POST", sessionPath("main", "/ask-user"), { questions: [{ question: "Go on?", class: "decision", options: ["yes", "no"] }], legMs: 100 }),
    at("ask a question with no person class", "POST", sessionPath("main", "/ask-user"), { questions: [{ question: "Go on?", options: ["yes", "no"] }], legMs: 100 }),
    at("ask a technical question", "POST", sessionPath("main", "/ask-user"), { questions: [{ question: "Go on?", class: "money", options: ["yes", "no"] }, { question: "Which?", class: "technical", options: ["a", "b"] }], legMs: 100 }),
    at("ask without questions", "POST", sessionPath("main", "/ask-user"), {}),
    at("tool response without its fields", "POST", "/api/chat/tool-response", {}),
    at("ask a permission, one leg", "POST", sessionPath("main", "/permission"), { toolName: "ContractTool", toolUseId: "contract-use", legMs: 100 }),
    at("decide the permission", "POST", sessionPath("main", "/permission-response"), { toolCallId: "contract-use", decision: "allow" }),
    at("the next leg has the decision", "POST", sessionPath("main", "/permission"), { toolName: "ContractTool", toolUseId: "contract-use", legMs: 100 }),
    at("permission without a tool", "POST", sessionPath("main", "/permission"), {}),
    at("decide nothing pending", "POST", sessionPath("main", "/permission-response"), { toolCallId: "nothing", decision: "allow" }),
    at("an unknown decision", "POST", sessionPath("main", "/permission-response"), { toolCallId: "contract-use", decision: "maybe" }),
    at("an agent cannot allow for ever", "POST", sessionPath("main", "/permission-response"), { toolCallId: "contract-use", decision: "allow_always" }, { headers: daemon }),
    at("add a tool grant", "POST", "/api/tool-grants", { pattern: "ContractGranted" }, { headers: person }),
    at("grants after the addition", "GET", "/api/tool-grants"),
    at("a granted tool asks no one", "POST", sessionPath("main", "/permission"), { toolName: "ContractGranted", toolUseId: "contract-granted", legMs: 100 }),
    at("a grant of everything", "POST", "/api/tool-grants", { pattern: "*" }, { headers: person }),
    at("an agent cannot add a grant", "POST", "/api/tool-grants", { pattern: "Other" }, { headers: daemon }),
    at("remove the grant", "DELETE", "/api/tool-grants/ContractGranted"),
    at("grants after the removal", "GET", "/api/tool-grants"),
    at("remove a grant that is not there", "DELETE", "/api/tool-grants/Nothing"),

    // --- Outbound: only the branches that never leave ---
    at("mail without a recipient", "POST", sessionPath("main", "/outbound/mail"), {}),
    at("mail on a machine with no mailbox", "POST", sessionPath("main", "/outbound/mail"), { to: "someone@example.com", subject: "Contract", body: "Contract" }),
    at("google call without a method", "POST", sessionPath("main", "/outbound/google"), {}),
    at("google call that sends mail", "POST", sessionPath("main", "/outbound/google"), { service: "gmail", resource: "users", subresource: "messages", method: "send" }),
    at("google call with a flag for a name", "POST", sessionPath("main", "/outbound/google"), { service: "drive", resource: "files", method: "--upload-file" }),
    at("google on a machine with no client", "POST", sessionPath("main", "/outbound/google"), { service: "drive", resource: "files", method: "list" }),

    // --- Browser bridge ---
    at("open a pane for no chat", "POST", `/api/topics/${NOBODY}/browser/open-pane`, { url: "http://example.com" }),
    at("open a pane for no session", "POST", `/api/sessions/${NO_SESSION}/browser/open-pane`, { url: "http://example.com" }),
    at("open a pane without a url, chat", "POST", topicPath("main", "/browser/open-pane"), {}),
    at("open a pane without a url, session", "POST", sessionPath("main", "/browser/open-pane"), {}),
    at("close a pane of a chat", "POST", topicPath("main", "/browser/close-pane"), {}),
    at("close a pane of a session", "POST", sessionPath("main", "/browser/close-pane"), { contextId: "contract-context" }),
    at("close a pane of no session", "POST", `/api/sessions/${NO_SESSION}/browser/close-pane`, {}),
    at("close a pane of no chat", "POST", `/api/topics/${NOBODY}/browser/close-pane`, {}),
    at("a browser path that is no route", "GET", topicPath("main", "/browser")),
    at("a session browser path that is no route", "GET", sessionPath("main", "/browser")),
    at("import cookies without a credential, chat", "POST", topicPath("main", "/browser/import-chrome"), {}),
    at("import cookies without a credential, session", "POST", sessionPath("main", "/browser/import-chrome"), {}),
    at("import cookies for no chat", "POST", `/api/topics/${NOBODY}/browser/import-chrome`, {}, { headers: daemon }),
    at("import cookies for no session", "POST", `/api/sessions/${NO_SESSION}/browser/import-chrome`, {}, { headers: daemon }),
    at("a browser tool without a credential, chat", "POST", topicPath("main", "/browser/observe"), {}),
    at("a browser tool without a credential, session", "POST", sessionPath("main", "/browser/observe"), {}),
    at("a browser tool on an unknown tab, chat", "POST", topicPath("main", "/browser/observe"), { contextId: "contract-nothing" }, { headers: daemon }),
    at("a browser tool on no session", "POST", `/api/sessions/${NO_SESSION}/browser/observe`, {}, { headers: daemon }),
    at("list tabs of a chat", "POST", topicPath("main", "/browser/list-tabs"), {}, { headers: daemon }),
    at("list tabs of a session", "POST", sessionPath("main", "/browser/list-tabs"), {}, { headers: daemon }),
    at("list tabs without a credential, chat", "POST", topicPath("main", "/browser/list-tabs"), {}),
    at("list tabs without a credential, session", "POST", sessionPath("main", "/browser/list-tabs"), {}),
    at("focus an unknown tab, chat", "POST", topicPath("main", "/browser/focus-pane"), { contextId: "contract-nothing" }, { headers: daemon }),
    at("focus for no session", "POST", `/api/sessions/${NO_SESSION}/browser/focus-pane`, {}, { headers: daemon }),
    at("focus without a credential, chat", "POST", topicPath("main", "/browser/focus-pane"), {}),
    at("focus without a credential, session", "POST", sessionPath("main", "/browser/focus-pane"), {}),
    at("focus the pane of a chat", "POST", topicPath("main", "/browser/focus-pane"), {}, { headers: daemon }),
    at("focus the pane of a session", "POST", sessionPath("main", "/browser/focus-pane"), {}, { headers: daemon }),
    at("login done", "POST", sessionPath("main", "/browser/login-done"), { contextId: "contract-context" }, { headers: daemon }),

    // --- The coordinator ---
    at("ensure the coordinator", "POST", "/api/orchestrator-sessions/global/ensure", {}, { keep: keep("coordinator", (b) => b.topicId) }),
    at("ensure it again", "POST", "/api/orchestrator-sessions/global/ensure", {}),
    at("the coordinator wants a post", "GET", "/api/orchestrator-sessions/global/ensure"),
    at("goal of the coordinator", "GET", topicPath("coordinator", "/goal")),

    // --- Open questions ---
    at("open questions of a chat, none", "GET", topicPath("main", "/open-questions")),
    at("open questions of no chat", "GET", `/api/topics/${NOBODY}/open-questions`),
    at("pin a question", "POST", sessionPath("main", "/open-questions"), { question: "Which colour?", class: "visual", options: ["red", "blue"] }, { keep: keep("qid", (b) => b.question.id) }),
    at("open questions of the session", "GET", sessionPath("main", "/open-questions")),
    at("open questions of the chat", "GET", topicPath("main", "/open-questions")),
    at("pin a question with no person class", "POST", sessionPath("main", "/open-questions"), { question: "Which size?" }),
    at("pin an empty question", "POST", sessionPath("main", "/open-questions"), {}),
    at("withdraw the question", "DELETE", () => `/api/sessions/${key("main")}/open-questions/${id("qid")}`),
    at("open questions after the withdrawal", "GET", sessionPath("main", "/open-questions")),
    at("withdraw it again", "DELETE", () => `/api/sessions/${key("main")}/open-questions/${id("qid")}`),
    at("open questions of no session", "GET", `/api/sessions/${NO_SESSION}/open-questions`),

    // --- Goals ---
    at("goal of a chat, none", "GET", topicPath("main", "/goal")),
    at("close no goal", "DELETE", topicPath("main", "/goal")),
    at("loop of no goal", "POST", topicPath("main", "/goal/loop"), {}),
    at("an empty goal", "PUT", topicPath("main", "/goal"), {}),
    at("declare a goal", "PUT", topicPath("main", "/goal"), { content: "Ship the contract" }, { keep: keep("goal", (b) => b.goal.id) }),
    at("the declared goal", "GET", topicPath("main", "/goal")),
    at("stop the goal loop", "POST", topicPath("main", "/goal/loop"), { state: "stopped" }),
    at("the goal after the stop", "GET", sessionPath("main", "/goal")),
    at("an agent cannot replace a person's goal", "PUT", sessionPath("main", "/goal"), { content: "Something else" }),
    at("the agent writes the steps", "PUT", sessionPath("main", "/goal/steps"), { steps: ["Read", { content: "Write", status: "in_progress" }] }),
    at("steps without a list", "PUT", sessionPath("main", "/goal/steps"), {}),
    at("steps by goal id", "PUT", () => `/api/goals/${id("goal")}/steps`, { steps: [{ content: "Verify", status: "completed" }] }),
    at("goal steps without a list", "PUT", () => `/api/goals/${id("goal")}/steps`, {}),
    at("steps of no goal", "PUT", `/api/goals/${NOBODY}/steps`, { steps: [] }),
    at("the goal with its steps", "GET", topicPath("main", "/goal")),
    at("close the goal", "DELETE", topicPath("main", "/goal"), { status: "achieved" }),
    at("reopen it", "POST", () => `/api/goals/${id("goal")}/reopen`, {}),
    at("reopen no goal", "POST", `/api/goals/${NOBODY}/reopen`, {}),
    at("close it from the session", "DELETE", sessionPath("main", "/goal")),
    at("the session has no goal", "GET", sessionPath("main", "/goal")),
    at("close no goal from the session", "DELETE", sessionPath("main", "/goal")),
    at("steps with no goal", "PUT", sessionPath("main", "/goal/steps"), { steps: [] }),
    at("goal of no session", "GET", `/api/sessions/${NO_SESSION}/goal`),
    at("steps of no session", "PUT", `/api/sessions/${NO_SESSION}/goal/steps`, { steps: [] }),
    at("the agent declares a goal", "PUT", sessionPath("main", "/goal"), { content: "A proposal" }, { keep: keep("proposal", (b) => b.goal.id) }),
    at("the person adopts it", "POST", () => `/api/goals/${id("proposal")}/promote`, {}),
    at("the adopted goal", "GET", topicPath("main", "/goal")),
    at("promote no goal", "POST", `/api/goals/${NOBODY}/promote`, {}),
    at("drop the adopted goal", "DELETE", topicPath("main", "/goal")),

    // --- Commands ---
    topic("command"),
    at("command status", "POST", "/api/command", () => ({ command: "status", sessionKey: id("commandKey") }), { match: "shape" }),
    at("command model", "POST", "/api/command", () => ({ command: "model", sessionKey: id("commandKey"), args: { model: "claude-contract" } })),
    at("command effort", "POST", "/api/command", () => ({ command: "effort", sessionKey: id("commandKey"), args: { level: "high" } })),
    at("the chat after the commands", "GET", topicPath("command")),
    at("command with a bad effort", "POST", "/api/command", () => ({ command: "effort", sessionKey: id("commandKey"), args: { level: "enormous" } })),
    at("command compact", "POST", "/api/command", () => ({ command: "compact", sessionKey: id("commandKey") })),
    at("command project", "POST", "/api/command", () => ({ command: "project", sessionKey: id("commandKey") })),
    at("command clear", "POST", "/api/command", () => ({ command: "clear", sessionKey: id("commandKey") })),
    at("an unknown command", "POST", "/api/command", () => ({ command: "dance", sessionKey: id("commandKey") })),
    at("a command without its fields", "POST", "/api/command", {}),

    // --- Auto name, before any provider of our own exists ---
    at("auto name a chat without messages", "POST", topicPath("empty", "/auto-name"), {}),
    at("auto name no chat", "POST", `/api/topics/${NOBODY}/auto-name`, {}),

    // --- Turns on the model of this file ---
    at("add the model", "POST", "/api/providers/endpoints", () => ({ label: "Contract", baseUrl: model }), { match: "keys" }),
    topic("turn"),
    at("put the chat on the model", "PATCH", topicPath("turn"), { provider: "direct-contract" }),
    at("fork a chat with no answer", "POST", topicPath("turn", "/fork"), {}),
    at("a chat turn", "POST", "/api/chat", chat("turn", "Say it.", { clientMessageId: "contract-once" })),
    wait("for the turn"),
    at("messages after the turn", "GET", topicPath("turn", "/messages"), undefined, {
      keep: (b) => {
        keep("userMessage", (m) => m.messages.find((x: any) => x.role === "user").id)(b);
        keep("reply", (m) => m.messages.find((x: any) => x.role === "assistant").id)(b);
      },
    }),
    at("the same message again", "POST", "/api/chat", chat("turn", "Say it.", { clientMessageId: "contract-once" })),
    at("a chat turn without a body", "POST", "/api/chat", "{not json"),
    at("auto name a chat", "POST", topicPath("turn", "/auto-name"), {}),
    at("fork the chat", "POST", topicPath("turn", "/fork"), { name: "A branch" }, { keep: keep("fork", (b) => b.id) }),
    at("messages of the branch", "GET", topicPath("fork", "/messages")),
    at("fork no chat", "POST", `/api/topics/${NOBODY}/fork`, {}),
    at("fork with an empty tool list", "POST", topicPath("turn", "/fork"), { tools: [] }),
    at("a side question outside claude code", "POST", topicPath("turn", "/side-question"), {}),
    at("a side question of no chat", "POST", `/api/topics/${NOBODY}/side-question`, {}),
    at("drop a side question that is gone", "DELETE", `/api/topics/side-question-${NOBODY}/side-question`),
    at("drop a chat as if it were a side question", "DELETE", topicPath("turn", "/side-question")),
    at("read a side question", "GET", topicPath("turn", "/side-question")),
    at("regenerate the answer", "POST", () => `/api/messages/${id("reply")}/regenerate`, {}),
    wait("for the regeneration"),
    at("messages after the regeneration", "GET", topicPath("turn", "/messages")),
    at("regenerate a question", "POST", () => `/api/messages/${id("userMessage")}/regenerate`, {}),
    at("regenerate no message", "POST", "/api/messages/nothing/regenerate", {}),
    at("edit the question", "POST", () => `/api/messages/${id("userMessage")}/edit`, { content: "Say it again." }),
    wait("for the edit"),
    at("messages after the edit", "GET", topicPath("turn", "/messages")),
    at("edit without content", "POST", () => `/api/messages/${id("userMessage")}/edit`, {}),
    at("edit no message", "POST", "/api/messages/nothing/edit", { content: "x" }),

    // --- A turn held open, then stopped ---
    topic("held"),
    at("put the held chat on the model", "PATCH", topicPath("held"), { provider: "direct-contract" }),
    at("a turn that stays open", "POST", "/api/chat", chat("held", "HOLD")),
    wait("for the open turn"),
    at("fork during a turn", "POST", topicPath("held", "/fork"), {}),
    at("stop the turn", "POST", "/api/chat/abort", () => ({ sessionKey: id("heldKey") })),
    wait("after the stop"),
    at("messages after the stop", "GET", topicPath("held", "/messages")),
    at("stop with nothing running", "POST", "/api/chat/abort", () => ({ sessionKey: id("heldKey") })),
    at("stop without a session", "POST", "/api/chat/abort", {}),
  ];
}

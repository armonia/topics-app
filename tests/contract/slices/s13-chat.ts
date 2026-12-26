/**
 * S13, what a chat asks the server about itself: the person's prompts, the
 * scheduled jobs an answer switches on, and the settings of the MCP gateway.
 *
 * The rows of a chat are written straight into the database: only a turn of a
 * model writes them otherwise.
 *
 * @covers RUSTSRV-01, SCHED-16, CHAT-MYPROMPTS-01
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { memory, type Case } from "../cases";
import type { Target } from "../target";

const CHAT = "topic:s13-chat";
const QUESTION = "Which jobs do I switch on?";
const YES = "Switch them on";
const LATER = "Not now";
const PERSON = { "x-topics-action-origin": "interface" };

interface Row { id: string; role: string; content: string; blocks?: unknown; order: number; parent: string | null; branch?: number }

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const real = !!target.port;
  const token: Record<string, string> = real ? { "x-daemon-token": target.daemonToken() } : {};

  // The runner reads a path twice: a row already there is left as it is.
  const write = (rows: Row[]) => {
    const db = new Database(join(target.dataDir, "topics.db"));
    try {
      db.run("PRAGMA busy_timeout = 5000");
      for (const r of rows) {
        db.query("INSERT OR IGNORE INTO messages (id, session_key, role, content, timestamp, blocks, sort_order, parent_id, branch_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(r.id, CHAT, r.role, r.content, new Date(Date.UTC(2026, 0, 2, 3, 4, r.order)).toISOString(), r.blocks ? JSON.stringify(r.blocks) : null, r.order, r.parent, r.branch ?? 0);
      }
    } finally {
      db.close();
    }
  };
  /** A question on record, asked at `startedAt`, whose yes option names the job. */
  const ask = (id: string, startedAt: number, order: number, parent: string) => write([{
    id: `row-${id}`, role: "assistant", content: "", order, parent,
    blocks: [{ kind: "tool", toolCall: {
      id, name: "mcp__topics__ask_user_question", status: "waiting_for_input", startedAt,
      args: { questions: [{ question: QUESTION, options: [{ label: YES, enable_job_ids: [kept.job] }, { label: LATER }] }] },
    } }],
  }]);

  if (real) write([
    { id: "s13-u1", role: "user", content: "[Attached file: /tmp/photo.png]\nfirst question", order: 0, parent: null },
    { id: "s13-a1", role: "assistant", content: "answer", order: 1, parent: "s13-u1" },
    { id: "s13-m1", role: "user", content: "Objective still open", blocks: [{ kind: "goal-nudge", attempt: 1 }], order: 2, parent: "s13-a1" },
    { id: "s13-m2", role: "user", content: "from another chat", blocks: [{ kind: "agent-message" }], order: 3, parent: "s13-m1" },
    { id: "s13-u2", role: "user", content: `second ${"word ".repeat(60)}end`, order: 4, parent: "s13-m2" },
    { id: "s13-a2", role: "assistant", content: "answer", order: 5, parent: "s13-u2" },
  ]);

  const get = (name: string, path: string, extra: Partial<Case> = {}): Case => ({ name, method: "GET", path, match: "value", ...extra });
  const send = (method: string) => (name: string, path: string, body?: unknown, extra: Partial<Case> = {}): Case => ({ name, method, path, body, match: "value", ...extra });
  const post = send("POST");
  const put = send("PUT");
  const prompts = (name: string, body: unknown) => post(name, "/api/history-prompts", body);
  const on = (method: string, name: string, path: () => string, body?: () => unknown, extra: Omit<Partial<Case>, "path" | "body"> = {}): Case =>
    later({ name, method, path, body, match: "value", ...extra });

  const command = (word: string) => ({ kind: "command", argv: ["echo", word], cwd: "/tmp" });
  const look = (id: string) => `/api/chat/askable-jobs?sessionKey=${encodeURIComponent(CHAT)}&toolCallId=${id}&ids=${kept.job},nope`;
  /** The id of a job is of this run, so the shape is compared and the verdicts are asked here. */
  const verdicts = (...wanted: string[]) => (body: any) => {
    const got = body.jobs.map((j: any) => j.verdict).join();
    if (got !== wanted.join()) throw new Error(`verdicts ${got}, not ${wanted.join()}`);
  };
  const click = (id: string, label: string) => ({ sessionKey: CHAT, toolCallId: id, response: { kind: "questions", answers: { [QUESTION]: label } } });
  const job = () => `/api/scheduled-jobs/${kept.job}`;

  return [
    // ── The person's prompts.
    prompts("the prompts of a chat, as its bubbles are numbered", { sessionKey: CHAT }),
    prompts("one prompt whole", { sessionKey: CHAT, id: "s13-u2" }),
    prompts("a prompt of another chat", { sessionKey: "topic:other", id: "s13-u2" }),
    prompts("the prompts of a chat that is not there", { sessionKey: "topic:other" }),
    prompts("prompts with no chat", {}),
    get("prompts by GET", "/api/history-prompts"),

    // ── Scheduled jobs named by a question.
    get("askable jobs with no chat", "/api/chat/askable-jobs?toolCallId=x&ids=a"),
    get("askable jobs with no question", `/api/chat/askable-jobs?sessionKey=${CHAT}&ids=a`),
    post("an agent makes a job", "/api/scheduled-jobs", { name: "Nightly", schedule: { kind: "every", minutes: 60 }, action: command("hi") }, { match: "shape", keep: keep("job", (b) => b.id) }),
    on("GET", "the job under a question nobody recorded", () => look("toolu-none"), undefined, { match: "shape", keep: verdicts("changed", "not_found") }),
    on("GET", "the job under its question", () => { ask("toolu-1", Date.now() + 1_000, 6, "s13-a2"); return look("toolu-1"); }, undefined, { match: "shape", keep: verdicts("switchable", "not_found") }),
    on("POST", "the other option switches nothing on", () => "/api/chat/tool-response", () => click("toolu-1", LATER), { headers: PERSON, match: "shape" }),
    on("GET", "the job is still off", job, undefined, { match: "shape" }),
    on("POST", "the person's answer switches the job on", () => { ask("toolu-2", Date.now() + 1_000, 7, "row-toolu-1"); return "/api/chat/tool-response"; }, () => click("toolu-2", YES), { headers: PERSON, match: "shape", keep: (b) => { if (b.jobSwitches?.[0]?.outcome !== "switched_on") throw new Error("the job was not switched on"); } }),
    on("GET", "the job is on", job, undefined, { match: "shape", keep: (b) => { if (b.enabled !== true) throw new Error("the job is off"); } }),
    on("PATCH", "the job is switched off", job, () => ({ enabled: false }), { headers: PERSON, match: "shape" }),
    on("POST", "an agent's answer switches nothing on", () => { ask("toolu-3", Date.now() + 1_000, 8, "row-toolu-2"); return "/api/chat/tool-response"; }, () => click("toolu-3", YES), { match: "shape", keep: (b) => { if (b.jobSwitches) throw new Error("an agent switched a job on"); } }),
    on("POST", "a job changed after its question stays off", () => { ask("toolu-4", 1_000, 9, "row-toolu-3"); return "/api/chat/tool-response"; }, () => click("toolu-4", YES), { headers: PERSON, match: "shape", keep: (b) => { if (b.jobSwitches?.[0]?.outcome !== "changed") throw new Error("the change was not seen"); } }),
    on("GET", "the job is off again", job, undefined, { match: "shape", keep: (b) => { if (b.enabled !== false) throw new Error("the job is on"); } }),
    on("PATCH", "a job switched on as it no longer is", job, () => ({ enabled: true, seen: "another version" }), { headers: PERSON }),

    // ── The settings of the MCP gateway.
    get("gateway settings without the token", "/api/mcp/gateway/settings"),
    put("change them without the token", "/api/mcp/gateway/settings", { idleParkMinutes: 3 }),
    get("gateway settings", "/api/mcp/gateway/settings", { headers: token }),
    put("change them", "/api/mcp/gateway/settings", { idleParkMinutes: 3, skillsDir: "/tmp/skills", children: [{ name: "" }, null, { name: "one", command: "true" }] }, { headers: token }),
    put("a change that is not one", "/api/mcp/gateway/settings", { idleParkMinutes: -1, skillsDir: 4, children: "x" }, { headers: token }),
    get("gateway settings after the changes", "/api/mcp/gateway/settings", { headers: token }),
  ];
}

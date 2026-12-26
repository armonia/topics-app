/**
 * S16, scheduled jobs switched on from a chat: what a question card shows of the
 * jobs it names, and what the person's click and an agent's click do to them.
 *
 * @covers SCHED-16, RUSTSRV-01
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const WHEN = "2026-01-01T10:00:00.000Z";
/** Asked long after and long before the job was last written. */
const LATER = 4_000_000_000_000;
const EARLIER = 1_000;
const person = { "x-topics-action-origin": "interface" };

export function cases(_target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  /** Ids, instants and the next occurrence differ run by run: only their presence is compared. */
  const steady = (value: any): any => {
    if (Array.isArray(value)) return value.map(steady);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, k === "jobId" ? (v === kept.job ? "<job>" : v) : k === "next" || k === "submittedAt" ? typeof v : steady(v)]));
  };
  const seen = (b: any) => {
    b.seen = steady({ ...b });
    for (const key of Object.keys(b)) if (key !== "seen") delete b[key];
  };
  const question = (name: string) => `Switch ${name} on?`;
  const ask = (call: string, startedAt: number, order: number): Case =>
    later({
      name: `seed the question ${call}`, method: "POST", path: () => "/api/test/seed-message", match: "shape",
      body: () => ({
        id: `row-${call}`, sessionKey: kept.session, role: "assistant", content: "", sortOrder: order, timestamp: WHEN,
        toolCalls: [{
          id: call, name: "mcp__topics__ask_user_question", status: "waiting_for_input", askerGone: true, startedAt,
          args: { questions: [{ question: question(call), header: "Job", options: [{ label: "Yes", enable_job_ids: [kept.job, "no-such-job"] }, { label: "No" }] }] },
        }],
      }),
    });
  const askable = (label: string, call: () => string): Case =>
    later({ name: label, method: "GET", path: () => `/api/chat/askable-jobs?sessionKey=${encodeURIComponent(kept.session!)}&toolCallId=${call()}&ids=${kept.job},no-such-job,${kept.job}`, match: "value", keep: seen });
  const click = (label: string, call: string, headers: Record<string, string>): Case =>
    later({
      name: label, method: "POST", path: () => "/api/chat/tool-response", headers, match: "value", keep: seen,
      body: () => ({ sessionKey: kept.session, toolCallId: call, response: { kind: "questions", answers: { [question(call)]: "Yes" } } }),
    });
  const jobs = (label: string): Case => ({
    name: label, method: "GET", path: "/api/scheduled-jobs", match: "value",
    keep: (b: any) => { b.jobs = b.jobs.filter((j: any) => j.id === kept.job).map((j: any) => ({ name: j.name, enabled: j.enabled })); delete b.inFlight; },
  });

  /** The answer as the chat keeps it, with the line that says what went on. */
  const answerKept = (label: string, call: string): Case =>
    later({
      name: label, method: "GET", path: () => `/api/history/${encodeURIComponent(kept.session!)}`, match: "value",
      keep: (b: any) => {
        const tool = b.messages?.flatMap((m: any) => m.toolCalls ?? []).find((c: any) => c.id === call);
        b.answers = tool?.userResponse?.answers ?? null;
        for (const key of Object.keys(b)) if (key !== "answers") delete b[key];
      },
    });

  return [
    { name: "a chat", method: "POST", path: "/api/topics", body: { name: "Chat jobs", projectPath: repo }, match: "shape", keep: (b) => { kept.session = b.sessionKey; } },
    { name: "askable without a session", method: "GET", path: "/api/chat/askable-jobs?toolCallId=x", match: "value" },
    {
      name: "a job that is off", method: "POST", path: "/api/scheduled-jobs", headers: person, match: "shape", keep: keep("job", (b) => b.id),
      body: { name: "Nightly", enabled: false, schedule: { kind: "cron", expr: "0 3 * * *", tz: "Europe/Rome" }, action: { kind: "command", argv: ["true"], cwd: repo } },
    },
    ask("old", EARLIER, 0),
    askable("a question older than the job", () => "old"),
    askable("a question that is not stored", () => "gone"),
    click("yes to the older question", "old", person),
    jobs("still off"),
    ask("new", LATER, 1),
    askable("a question after the job", () => "new"),
    click("yes from no person", "new", {}),
    jobs("still off after that"),
    ask("mine", LATER, 2),
    click("yes from the person", "mine", person),
    jobs("on"),
    answerKept("what the chat keeps", "mine"),
    askable("asked again once on", () => "mine"),
  ];
}

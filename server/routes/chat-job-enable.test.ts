/**
 * A person's click on an option that names scheduled jobs switches them on; nothing else does. Through the
 * real chat tool-response route and the real scheduled-jobs route on one jobs service.
 *
 * @covers SCHED-16
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "os";
import { createToolResponseRoutes } from "./topics-tool-response";
import { beginAsk, cancelAsk } from "../lib/ask-user-bridge";
import { jobsInAnswer } from "../lib/chat-job-enable";
import { INTERFACE_MARK } from "../lib/person-signature-test-support";
import { commandJob, openJobsHarness, type JobsHarness } from "../../tests/helpers/scheduled-job-harness";

const QUESTION = "Which jobs do I switch on?";
const YES = "Switch them on";
const NO = "Not now";
const SK = "topic:chat-job-enable";
const AGENT = { "X-Topics-Action-Origin": "interface", Authorization: "Bearer gateway-token" };

let h: JobsHarness;
beforeEach(async () => { h = await openJobsHarness("chat-job-enable-"); h.mode = "ask"; h.dropKey(); });
afterEach(() => { cancelAsk(SK); h.close(); });

/** The chat route on a session whose stored question, asked now, names `jobIds` on its yes option. */
function ask(jobIds: string[]) {
  h.clock.now = new Date(h.clock.now.getTime() + 1000);
  const args = { questions: [{ question: QUESTION, options: [{ label: YES, enable_job_ids: jobIds }, { label: NO }] }] };
  const call = { id: "toolu_jobs", name: "mcp__topics__ask_user_question", status: "waiting_for_input", startedAt: h.clock.now.getTime(), args };
  const rows = [{ id: "turn-row", tool_calls: null, blocks: JSON.stringify([{ kind: "tool", toolCall: call }]) }];
  h.clock.now = new Date(h.clock.now.getTime() + 1000);
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  const answered: Array<Record<string, string>> = [];
  const ctx = {
    APP_DATA_DIR: tmpdir(),
    db: {
      prepare: () => ({ get: () => undefined, all: () => rows, run: () => {} }),
      query: () => ({ get: () => null, all: () => [] }),
      transaction: (fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => fn(...a),
    },
    loadActiveThread: () => rows.map((r) => ({ id: r.id })),
    json,
    errorResponse: (status: number, error: string) => json({ error }, status),
    readJSON: async (req: Request) => { try { return await req.json(); } catch { return null; } },
    broadcastToAll: () => {},
    getTopicBySessionKey: (key: string) => ({ id: `topic-of-${key}`, name: "Chat", sessionKey: key }),
    updateToolCallFields: (_s: string, _t: string, patch: { userResponse?: { answers: Record<string, string> } }) => {
      if (patch.userResponse) answered.push(patch.userResponse.answers);
    },
    chatJobs: h.chatJobs,
  } as never;
  const route = createToolResponseRoutes(ctx, { resolveProvider: () => ({ clearPendingInput() {} }) as never, answerRelay: {} as never });
  beginAsk(SK);
  const send = async (label: string, headers: Record<string, string>, toolCallId = "toolu_jobs", sessionKey = SK) => {
    const url = new URL("http://topics.test/api/chat/tool-response");
    const body = JSON.stringify({ sessionKey, toolCallId, response: { kind: "questions", answers: { [QUESTION]: label } } });
    const res = (await route(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body }), url, url.pathname, "POST"))!;
    return { status: res.status, ...(await res.json() as { code?: string; jobSwitches?: Array<{ outcome: string }> }) };
  };
  const look = async (ids: string[]) => {
    const url = new URL(`http://topics.test/api/chat/askable-jobs?sessionKey=${SK}&toolCallId=toolu_jobs&ids=${ids.join(",")}`);
    return (await (await route(new Request(url), url, url.pathname, "GET"))!.json()) as { jobs: Array<{ verdict: string; name?: string; deliver?: unknown }> };
  };
  return { send, look, answered };
}

/** A job an agent created, born off and waiting for the person. */
const born = async () => (await h.call("POST", "", commandJob("auto-apply", ["echo", "hi"]))).id;
const enabled = () => h.rows().map((r) => r.enabled);

describe("SCHED-16: a job is switched on by the person's click in the chat", () => {
  test("the panel reads name and recipient, and the click switches the job on", async () => {
    const id = await born();
    const chat = ask([id]);
    expect((await chat.look([id])).jobs).toMatchObject([{ verdict: "switchable", name: "Nightly", deliver: null }]);
    expect(enabled()).toEqual([0]);
    const r = await chat.send(YES, INTERFACE_MARK);
    expect([r.status, r.jobSwitches?.map((s) => s.outcome)]).toEqual([200, ["switched_on"]]);
    expect(enabled()).toEqual([1]);
    expect(h.rows()[0]!.next_run_at).not.toBeNull();
    expect(chat.answered.at(-1)![QUESTION]).toContain("Nightly");
  });

  test("a long command is shown as cut, never as if it were whole", async () => {
    const { id } = await h.call("POST", "", commandJob("auto-apply", ["echo", "x".repeat(400)]));
    const [job] = (await ask([id]).look([id])).jobs as Array<{ runs?: string }>;
    expect(job!.runs!.endsWith("x…")).toBe(true);
  });

  test("without a click the agent is still refused, and its own answer switches nothing on", async () => {
    const id = await born();
    expect((await h.call("PATCH", `/${id}`, { enabled: true })).status).toBe(403);
    const r = await ask([id]).send(YES, AGENT);
    expect([r.status, r.jobSwitches]).toEqual([200, undefined]);
    expect(enabled()).toEqual([0]);
  });

  test("a job changed after the question stays off, and the answer says why", async () => {
    const id = await born();
    const chat = ask([id]);
    await h.call("PATCH", `/${id}`, { action: { kind: "command", argv: ["echo", "something else"] } });
    expect((await chat.look([id])).jobs[0]!.verdict).toBe("changed");
    const r = await chat.send(YES, INTERFACE_MARK);
    expect(r.jobSwitches?.map((s) => s.outcome)).toEqual(["changed"]);
    expect(enabled()).toEqual([0]);
    expect(chat.answered.at(-1)![QUESTION]).toContain("cambiato dopo la domanda"); // allow-italian: the line the person reads
  });

  test("words typed by hand, the other option, or another chat's answer switch nothing on", async () => {
    const id = await born();
    for (const label of [`${YES}, later`, `no, ${YES}`, NO]) expect((await ask([id]).send(label, INTERFACE_MARK)).jobSwitches).toBeUndefined();
    await ask([id]).send(YES, INTERFACE_MARK, "toolu_of_another_chat", "topic:another");
    expect(enabled()).toEqual([0]);
  });

  test("with a key registered the unsigned click is asked to sign", async () => {
    h.restoreKey();
    const id = await born();
    const r = await ask([id]).send(YES, INTERFACE_MARK);
    expect([r.status, r.code]).toEqual([403, "person_only"]);
    expect(enabled()).toEqual([0]);
  });

  test("only a listed label counts, whole", () => {
    const args = { questions: [{ question: QUESTION, multiSelect: true, options: [{ label: "A", enable_job_ids: ["1"] }, { label: "B", enable_job_ids: ["2"] }] }] };
    expect(jobsInAnswer(args, { [QUESTION]: "A, B" })).toEqual([{ question: QUESTION, jobIds: ["1", "2"] }]);
    expect(jobsInAnswer(args, { [QUESTION]: "C" })).toEqual([]);
  });
});

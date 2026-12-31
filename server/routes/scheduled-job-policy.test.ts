/**
 * A scheduled job an agent starts by itself (`agentJobs: "auto"`) obeys the fixed refusals and the permission
 * policy, as its `run_command` would. Real database, real repository, the real route and the real engine with
 * its command action; only the model call and the process launch are stubs.
 *
 * @covers PERMPOL-08
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { INTERFACE_MARK } from "../lib/person-signature-test-support";
import { mintSessionToken, sessionHeaders } from "../../scripts/lib/bridge/session-token";
import { agentChatPin } from "../schedule/unsigned-start";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { commandJob as job, openJobsHarness, push, type JobsHarness } from "../../tests/helpers/scheduled-job-harness";

let h: JobsHarness;
let live = "";
let root = "";

beforeAll(async () => { h = await openJobsHarness("scheduled-job-policy-"); ({ live, root } = h); });
afterAll(() => h.close());
beforeEach(() => h.build());

const call: JobsHarness["call"] = (...args) => h.call(...args);
const rows = () => h.rows();
const runs = () => h.runs();
const tickAtNine = () => h.tickAtNine();

/** What no agent may run, said as argv, through a shell, through its variables and on its stdin. */
const refused = (): Array<[string[], Record<string, unknown>?]> => [
  [push("origin", "+main")],
  [["bash", "-c", push("--mirror").join(" ")]],
  [["env", "sh", "-lc", push("origin", ":main").join(" ")]],
  [["bash"], { stdin: `echo ok\n${push("--force", "origin", "main").join(" ")}\n` }],
  [["bash", "-c", "--", push("--mirror").join(" ")]],
  [["pkill", "node", "-f"]],
  [["env", "bash", "-o", "pipefail", "-c", "--", "pkill node -f"]],
  [["git", "-C", live, "switch", "other"]],
  [["bash", "-c", "--", `git -C ${live} switch other`]],
  [["bash", "-c", `cd ${live} && sh -c "git switch other"`]],
  [["git", "switch", "other"], { cwd: live }],
];

describe("PERMPOL-08 the fixed refusals", () => {
  test.each(["review", "ask", "auto-apply"])("%s: an agent's job with a refused command is not created, and no model is asked", async (policy) => {
    for (const [argv, action] of refused()) {
      const out = await call("POST", "", job(policy, argv, action));
      expect([argv, out.status, out.code]).toEqual([argv, 403, "permission_refused"]);
      expect(out.error).toContain("refused by a fixed rule");
    }
    expect([rows(), h.asked]).toEqual([[], []]);
    expect(tickAtNine()).toEqual([]);
  });

  test("a free project keeps the refusal on the server's checkout", async () => {
    expect((await call("POST", "", job("yolo", ["git", "-C", live, "switch", "other"]))).status).toBe(403);
    expect(rows()).toEqual([]);
  });

  test("no other door starts it: the switch-on, the rewrite of a job that is on, the run now", async () => {
    const [argv] = refused()[0]!;
    const off = await call("POST", "", { ...job("auto-apply", argv), enabled: false });
    expect([off.status, off.enabled]).toEqual([201, false]);
    expect((await call("PATCH", `/${off.id}`, { enabled: true })).status).toBe(403);
    expect((await call("POST", `/${off.id}/run`, {})).status).toBe(403);
    const on = await call("POST", "", job("auto-apply", ["echo", "hi"]));
    expect(on.enabled).toBe(true);
    expect((await call("PATCH", `/${on.id}`, { action: job("auto-apply", argv).action })).status).toBe(403);
    expect(tickAtNine()).toEqual([["echo", "hi"]]);
  });

  test("they look again at every start: the folder became the server's checkout after the switch-on", async () => {
    h.build({ serverCheckout: join(root, "review") });
    h.git("init", "-q", "-b", "main", join(root, "review"));
    expect((await call("POST", "", job("review", ["git", "switch", "other"]))).enabled).toBe(true);
    expect(tickAtNine()).toEqual([]);
    expect(runs()).toMatchObject([{ status: "failed_to_start", reason: expect.stringContaining("refused by a fixed rule") }]);
  });
});

describe("PERMPOL-08 the permission policy", () => {
  test("ask: an agent's job waits for the person, who is told", async () => {
    const out = await call("POST", "", job("ask", ["echo", "hi"]));
    expect([out.status, out.enabled]).toEqual([201, false]);
    expect(rows()).toMatchObject([{ id: out.id, enabled: 0, awaiting_owner: 1 }]);
    expect([h.told, h.asked]).toEqual([[out.id], []]);
    expect(tickAtNine()).toEqual([]);
    expect((await call("PATCH", `/${out.id}`, { enabled: true }, { signed: true })).enabled).toBe(true);
    expect(tickAtNine()).toEqual([["echo", "hi"]]);
  });

  test("ask of the project holds in a folder the job names elsewhere", async () => {
    expect((await call("POST", "", job("ask", ["echo", "hi"], { cwd: join(root, "auto-apply") }))).enabled).toBe(false);
  });

  test("ask of a folder holds however the job spells it: through a link, with dots, or when the project itself is the link", async () => {
    symlinkSync(join(root, "ask"), join(root, "auto-apply", "link"));
    symlinkSync(join(root, "ask"), join(root, "ask-by-link"));
    for (const cwd of [join(root, "auto-apply", "link"), `${join(root, "auto-apply")}/../ask`]) {
      expect([cwd, (await call("POST", "", job("auto-apply", ["echo", "hi"], { cwd }))).enabled]).toEqual([cwd, false]);
    }
    h.db.run("UPDATE projects SET path = ? WHERE id = 'p-ask'", [join(root, "ask-by-link")]);
    try {
      expect((await call("POST", "", job("auto-apply", ["echo", "hi"], { cwd: join(root, "ask") }))).enabled).toBe(false);
    } finally { h.db.run("UPDATE projects SET path = ? WHERE id = 'p-ask'", [join(root, "ask")]); }
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"], { cwd: `${join(root, "ask")}/../auto-apply` }))).enabled).toBe(true);
  });

  test("review: the reviewer reads the command, its stdin and the project's rules; allowed, it starts and is not judged again", async () => {
    expect((await call("POST", "", job("review", ["node", "report.js"], { stdin: "body of the report", env: { REPORT_KIND: "week" } }))).enabled).toBe(true);
    expect(h.asked).toHaveLength(1);
    for (const part of ["REPORT_KIND=week node report.js", "body of the report", "ask me before every deploy"]) expect(h.asked[0]).toContain(part);
    expect(tickAtNine()).toEqual([["node", "report.js"]]);
    expect(h.asked).toHaveLength(1);
  });

  test("review: a deny does not start it, a flag and a silent model leave it to the person", async () => {
    h.modelSays = "DENY\noff task";
    expect(await call("POST", "", job("review", ["node", "a.js"]))).toMatchObject({ status: 403, error: "the reviewer: off task" });
    expect(rows()).toEqual([]);
    for (const says of ["FLAG\na deploy", "I cannot tell"]) {
      h.modelSays = says;
      const out = await call("POST", "", job("review", ["node", "deploy.js"]));
      expect([out.status, out.enabled, h.told.at(-1)]).toEqual([201, false, out.id]);
    }
    expect(tickAtNine()).toEqual([]);
  });

  test("review: a flagged rewrite of a job that is on takes it off until the person answers; from the app it asks for the signature", async () => {
    const on = await call("POST", "", job("review", ["node", "a.js"]));
    h.modelSays = "FLAG\na deploy";
    const rewrite = { action: job("review", ["node", "deploy.js"]).action };
    expect(await call("PATCH", `/${on.id}`, rewrite, { headers: INTERFACE_MARK })).toMatchObject({ status: 403, code: "person_only" });
    expect(rows()).toMatchObject([{ enabled: 1, action_json: expect.not.stringContaining("deploy") }]);
    expect((await call("PATCH", `/${on.id}`, rewrite)).enabled).toBe(false);
    expect([rows()[0]!.awaiting_owner, h.told]).toEqual([1, [on.id]]);
    expect((await call("PATCH", `/${on.id}`, { ...rewrite, enabled: true }, { signed: true })).enabled).toBe(true);
  });

  test("the chat that asks counts too: one that asks for every command cannot start a job alone", async () => {
    const own = { ...INTERFACE_MARK, ...sessionHeaders(mintSessionToken(topicsHome(), "topic:strict"), "topic:strict") };
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"]), { headers: own })).enabled).toBe(false);
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"]))).enabled).toBe(true);
    expect(h.asked).toEqual([]);
  });

  test("a stricter policy after the switch-on stops the start", async () => {
    expect((await call("POST", "", job("auto-apply", ["echo", "hi"]))).enabled).toBe(true);
    h.db.run("UPDATE projects SET permission_policy = 'ask' WHERE id = 'p-auto-apply'");
    try {
      expect(tickAtNine()).toEqual([]);
      expect(runs()).toMatchObject([{ status: "failed_to_start", reason: expect.stringContaining("stricter") }]);
    } finally { h.db.run("UPDATE projects SET permission_policy = 'auto-apply' WHERE id = 'p-auto-apply'"); }
  });

  test("a command rewritten while the job is off is not covered by the older judgement", async () => {
    const on = await call("POST", "", job("review", ["node", "a.js"]));
    await call("PATCH", `/${on.id}`, { enabled: false });
    await call("PATCH", `/${on.id}`, { action: job("review", ["node", "b.js"]).action });
    h.db.run("UPDATE scheduled_jobs SET enabled = 1, next_run_at = '2026-01-01T09:00:00.000Z'"); // a run already queued when the rewrite came
    expect(tickAtNine()).toEqual([]);
    expect(runs()).toMatchObject([{ status: "failed_to_start", reason: expect.stringContaining("nobody judged it") }]);
  });

  test("what the person signs starts and no policy judges it", async () => {
    const argv = ["node", "a.js"];
    expect((await call("POST", "", job("ask", argv), { signed: true })).enabled).toBe(true);
    expect([tickAtNine(), h.asked]).toEqual([[argv], []]);
  });

  test("the fixed refusals hold at the start for what the person signed too", async () => {
    const [argv] = refused()[0]!;
    expect((await call("POST", "", job("review", argv), { signed: true })).enabled).toBe(true);
    expect([tickAtNine(), h.asked]).toEqual([[], []]);
  });

  test("the chat of an agent job is pinned to the policy of the chat that made it, and follows its folder otherwise", async () => {
    const agentJob = { ...job("auto-apply", []), action: { kind: "agent", prompt: "Summarise the week" } };
    const own = sessionHeaders(mintSessionToken(topicsHome(), "topic:strict"), "topic:strict");
    const pinOf = (id: string) => agentChatPin(h.db, (h.db.query("SELECT unsigned_start AS s FROM scheduled_jobs WHERE id = ?").get(id) as { s: string | null }).s, join(root, "auto-apply"));
    const strict = await call("POST", "", agentJob, { headers: own });
    expect([strict.enabled, pinOf(strict.id)]).toEqual([true, "ask"]);
    expect(pinOf((await call("POST", "", agentJob)).id)).toBeNull();
    expect(pinOf((await call("POST", "", agentJob, { signed: true })).id)).toBeNull();
  });
});

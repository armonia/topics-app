/**
 * S12, board, dispatcher and scheduled work: the routes of `cronRouter`,
 * `tasksRouter`, `planRouter` and `scheduledJobsRouter` that had no case yet.
 *
 * Nothing leaves the machine. The scheduler (`jarvis-channels`), the mail
 * adapter and `gh` are stubs written into the scratch home (the scheduler cases
 * are left out on a machine that has the real one); "publish" pushes to
 * a bare repository next to the fixture one.
 *
 * Branches that have no case, and why:
 * - `dispatch/memory-queue`, `dispatch/brakes`: the guest refusal needs a paired
 *   guest, which only exists from a non-loopback address.
 * - `attempts/:id/select`, good answer: the attempts of a fan-out are born only
 *   from a live dispatch of real agents.
 * - `brakes/lift`, good answer: needs an early stop of a real provider plan.
 * - `start-anyway`, good answer: needs a card held by the memory gate, which
 *   depends on the machine.
 * - `tasks/:id/stop`, good answer: needs a live agent on the card.
 * - `tasks/:id/diff` with a patch: needs the worktree of a dispatched card.
 * - `retitle` with a new title: needs a model.
 * - `pr-waits` when the event happens: needs GitHub. The wait is created and its
 *   chat archived at once, so the poller cancels it without reading anything.
 *
 * For whoever owns the common files (not changed here):
 * - A board id derived from the fixture path changes on every run and the
 *   normalizer does not know it: `stable` rewrites it in bodies and `shownAs`
 *   in the recorded request. A `scratch` list per case would replace both.
 * - `map.ts` gives a request to the FIRST claim that matches, so a later claim
 *   of the same route stays "not under contract" whatever is recorded: the four
 *   `dispatch`/`capacity` path tests of the router, the second claim of
 *   `GET all-boards/tasks`, `GET dispatch/memory-queue`, `GET
 *   system/dispatch-capacity`, and the second test of `/api/mail-waits`. Each of
 *   those routes is asked by a case here.
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

/** As `projectIdForPath` of the server: folder name and a hash of the path. */
function boardId(path: string): string {
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${path.split("/").pop()}-${Math.abs(hash).toString(36).slice(0, 6)}`;
}

/**
 * A real scheduler on this machine wins over the stub (the server looks in the
 * real home first): its cases would call it and answer with someone's jobs.
 */
function hasRealScheduler(): boolean {
  const dirs = [join(homedir(), ".local/bin"), join(homedir(), ".bun/bin"), "/opt/homebrew/bin", "/usr/local/bin", ...(process.env.PATH ?? "").split(delimiter)];
  return dirs.some((dir) => existsSync(join(dir, "jarvis-channels")));
}

function writeStub(path: string, script: string): void {
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

/** The commit dates are fixed, so hashes and diffs are the same on every run. */
function writePublishRepo(target: Target): string {
  const repo = join(target.home, "projects/publish");
  const remote = join(target.home, "publish-remote.git");
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOME: target.home, GIT_AUTHOR_NAME: "Contract", GIT_AUTHOR_EMAIL: "contract@example.com",
      GIT_COMMITTER_NAME: "Contract", GIT_COMMITTER_EMAIL: "contract@example.com",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
    },
  });
  git("init", "--initial-branch=main");
  writeFileSync(join(repo, "notes.txt"), "one\n");
  git("add", "-A");
  git("commit", "-m", "initial");
  git("init", "--bare", "--initial-branch=main", remote);
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "main");
  writeFileSync(join(repo, "notes.txt"), "one\ntwo\n");
  git("commit", "-am", "second line");
  return repo;
}

/** The request is recorded from `split`, the fetch uses the string: see the header. */
function shownAs(real: string, shown: string): string {
  return { toString: () => real, split: (separator: string) => shown.split(separator) } as unknown as string;
}

export function cases(target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const live = target.home !== "/unused";
  const scheduler = !hasRealScheduler();
  const mailAdapter = join(target.home, "mail-adapter");
  let publishRepo = "/unused";
  if (live) {
    const bin = join(target.home, ".local/bin");
    publishRepo = writePublishRepo(target);
    writeStub(join(bin, "gh"), "exit 1");
    writeStub(mailAdapter, `if grep -q '"op":"read"'; then echo '{"body":"Contract mail body."}'; else echo '{"messages":[]}'; fi`);
    // `cron <list|enable|disable|run|rm> ...`: a job called `missing` is not there, `broken` fails.
    writeStub(join(bin, "jarvis-channels"), [
      `case "$*" in`,
      `*missing*) echo "job non trovato" >&2; exit 1;;`,
      `*broken*) echo "scheduler broke" >&2; exit 1;;`,
      `*"run --id refused"*) echo '{"ok":false,"reason":"disabled"}';;`,
      `"cron list"*) if [ -f "$HOME/cron-down" ]; then echo "scheduler is down" >&2; exit 1; fi`,
      ` echo '{"jobs":[{"id":"nightly","name":"Nightly","enabled":true,"schedule":{"kind":"cron","expr":"0 3 * * *"},"state":{"nextRunAtMs":1767323045000,"lastStatus":"ok"}}]}';;`,
      `*) echo '{"ok":true}';;`,
      `esac`,
    ].join("\n"));
  }

  const board = () => boardId(publishRepo);
  const q = encodeURIComponent;

  /** Ids that change with the run and that the normalizer does not know. */
  const shortIds = new Set<string>();
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") {
      let out = value.split(board()).join("<board>");
      for (const id of shortIds) out = out.replace(new RegExp(`\\b${id}\\b`, "g"), "<short>");
      return out;
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k) as string, scrub(v)]));
    return value;
  };
  /** Rewrites the parsed body in place: what is compared is what is left here. */
  const rewrite = (body: any, next: unknown) => {
    for (const key of Object.keys(body)) delete body[key];
    Object.assign(body, next);
  };
  const stable = (body: any) => rewrite(body, scrub(body));
  const only = (project: (body: any) => unknown) => (body: any) => rewrite(body, scrub(project(body)));
  const pick = (from: any, ...fields: string[]) => Object.fromEntries(fields.map((f) => [f, from?.[f]]));
  const cardFields = (t: any) => pick(t, "text", "status", "priority", "labels", "projectId", "dispatchState", "archived", "description");
  const threadOf = (b: any) => ({ task: cardFields(b.task ?? b), comments: (b.comments ?? []).filter((c: any) => c.kind !== "status" && c.kind !== "service").map((c: any) => c.content) });

  /** Creates a card through the board door and keeps its id under `name`. */
  const card = (name: string, text: string, project: () => string = () => "contract", extra: Record<string, unknown> = {}): Case => later({
    name: `seed card ${name}`, method: "POST", path: () => `/api/boards/${project()}/tasks`,
    body: () => ({ text, description: `About ${name}.`, allow_duplicate: true, ...extra }), match: "shape",
    keep: (b) => { const id = (b.task ?? b).id; kept[name] = id; shortIds.add(id.slice(0, 8)); },
  });
  const id = (name: string) => () => kept[name]!;
  const onCard = (name: string, project = "contract") => (tail = "") => () => `/api/boards/${project}/tasks/${kept[name]}${tail}`;

  const interfaceMark = { "x-topics-action-origin": "interface" };
  const session = () => q(kept.session!);
  const sessionPath = (tail: string) => () => `/api/sessions/${session()}${tail}`;
  const orchestratorPath = (tail: string) => () => `/api/orchestrator-sessions/${q(kept.orchestrator!)}${tail}`;
  /** The proof of a session: HMAC of its key under the signing key of this scratch server. */
  const token = () => {
    const file = join(target.home, "../topics-home/session-signing.key");
    if (!existsSync(file)) {
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "c0".repeat(32), { mode: 0o600 });
    }
    return createHmac("sha256", Buffer.from(readFileSync(file, "utf8").trim(), "hex")).update(kept.orchestrator!).digest("hex");
  };
  const proven = (c: Case): Case => Object.defineProperty(c, "headers", { get: () => ({ "x-topics-session-token": token() }), enumerable: true });

  const setEnabled = (on: boolean) => {
    const db = new Database(join(target.dataDir, "topics.db"));
    db.run("UPDATE scheduled_jobs SET enabled = ? WHERE id = 'contract-job'", [on ? 1 : 0]);
    db.close();
  };

  const cron: Case[] = [
    { name: "cron jobs", method: "GET", path: "/api/cron/jobs", match: "value" },
    { name: "cron run history sync", method: "POST", path: "/api/cron/runs/sync", match: "shape" },
    { name: "cron disable a job", method: "PATCH", path: "/api/cron/jobs/nightly", body: { enabled: false }, match: "value" },
    { name: "cron disable a job that is not there", method: "PATCH", path: "/api/cron/jobs/missing", body: { enabled: false }, match: "value" },
    { name: "cron run a job", method: "POST", path: "/api/cron/jobs/nightly/run", headers: interfaceMark, match: "value" },
    { name: "cron run refused by the scheduler", method: "POST", path: "/api/cron/jobs/refused/run", headers: interfaceMark, match: "value" },
    { name: "cron run when the scheduler fails", method: "POST", path: "/api/cron/jobs/broken/run", headers: interfaceMark, match: "value" },
    { name: "cron remove a job", method: "DELETE", path: "/api/cron/jobs/nightly", match: "value" },
    { name: "cron remove a job that is not there", method: "DELETE", path: "/api/cron/jobs/missing", match: "value" },
  ];

  const scheduledJobs: Case[] = [
    { name: "scheduled jobs, none", method: "GET", path: "/api/scheduled-jobs", match: "value" },
    {
      name: "create a scheduled job", method: "POST", path: "/api/scheduled-jobs", match: "shape",
      body: { id: "contract-job", name: "Contract job", schedule: { kind: "cron", expr: "0 9 1 1 *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: "/" }, enabled: false },
    },
    { name: "create an empty scheduled job", method: "POST", path: "/api/scheduled-jobs", body: {}, match: "value" },
    {
      name: "create a scheduled job without a name", method: "POST", path: "/api/scheduled-jobs", match: "value",
      body: { schedule: { kind: "cron", expr: "0 9 1 1 *", tz: "UTC" }, action: { kind: "command", argv: ["true"], cwd: "/" }, enabled: false },
    },
    { name: "scheduled jobs after the create", method: "GET", path: "/api/scheduled-jobs", match: "value", keep: only((b) => ({ jobs: b.jobs.map((j: any) => pick(j, "id", "name", "enabled", "schedule", "createdBy", "nextRunAt")), startsPaused: b.startsPaused })) },
    { name: "a scheduled job that is not there", method: "GET", path: "/api/scheduled-jobs/nothing", match: "value" },
  ];

  const cronOwned: Case[] = [
    { name: "cron toggle without enabled", method: "PATCH", path: "/api/cron/jobs/nightly", body: {}, match: "value" },
    // The copy is switched on by hand: this client is no person, so the API would create it off.
    later({ name: "cron toggle a job that lives in Topics", method: "PATCH", path: () => { setEnabled(true); return "/api/cron/jobs/contract-job"; }, body: () => ({ enabled: true }), headers: interfaceMark, match: "value" }),
    { name: "cron run a job that lives in Topics", method: "POST", path: "/api/cron/jobs/contract-job/run", headers: interfaceMark, match: "value" },
    { name: "cron remove a job that lives in Topics", method: "DELETE", path: "/api/cron/jobs/contract-job", match: "value" },
    { name: "cron switch off the other copy of a job on in Topics", method: "PATCH", path: "/api/cron/jobs/contract-job", body: { enabled: false }, match: "value" },
    later({ name: "cron run a job whose Topics copy is off", method: "POST", path: () => { setEnabled(false); return "/api/cron/jobs/contract-job/run"; }, headers: interfaceMark, match: "value" }),
  ];

  // Last of the cron cases: it leaves the stub scheduler down.
  const cronDown: Case[] = [
    later({ name: "cron run history, then the stub scheduler goes down", method: "GET", path: () => { writeFileSync(join(target.home, "cron-down"), ""); return "/api/cron/runs?limit=1"; }, match: "shape" }),
    { name: "cron jobs when the scheduler does not answer", method: "GET", path: "/api/cron/jobs", match: "value" },
    { name: "cron sync when the scheduler does not answer", method: "POST", path: "/api/cron/runs/sync", match: "value" },
  ];

  const dispatch: Case[] = [
    // The global switch goes off before any card exists: nothing may start.
    { name: "auto dispatch off", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false }, match: "shape" },
    { name: "dispatch capacity", method: "GET", path: "/api/system/dispatch-capacity", match: "keys" },
    { name: "dispatch capacity cannot be written", method: "POST", path: "/api/system/dispatch-capacity", body: {}, match: "value" },
    { name: "memory queue", method: "GET", path: "/api/dispatch/memory-queue", match: "keys" },
    { name: "memory queue cannot be written", method: "POST", path: "/api/dispatch/memory-queue", body: {}, match: "value" },
    { name: "brakes", method: "GET", path: "/api/dispatch/brakes", match: "value" },
    { name: "brakes cannot be written", method: "POST", path: "/api/dispatch/brakes", body: {}, match: "value" },
    { name: "lift without an early stop", method: "POST", path: "/api/dispatch/brakes/lift", match: "value" },
    { name: "lift is only a POST", method: "GET", path: "/api/dispatch/brakes/lift", match: "value" },
  ];

  const plan: Case[] = [
    card("planned", "Plan card"),
    { name: "create an area", method: "POST", path: "/api/plan/areas", body: { projectId: "contract", name: "Area" }, match: "value", keep: keep("area", (b) => b.id) },
    { name: "area without a name", method: "POST", path: "/api/plan/areas", body: { projectId: "contract" }, match: "value" },
    later({ name: "rename the area", method: "PATCH", path: () => `/api/plan/areas/${kept.area}`, body: () => ({ name: "Area renamed" }), match: "value" }),
    { name: "rename an area that is not there", method: "PATCH", path: "/api/plan/areas/nothing", body: { name: "x" }, match: "value" },
    later({ name: "create a milestone", method: "POST", path: () => "/api/plan/milestones", body: () => ({ areaId: kept.area, title: "Milestone" }), match: "value", keep: keep("milestone", (b) => b.id) }),
    { name: "milestone of no area", method: "POST", path: "/api/plan/milestones", body: { areaId: "nothing", title: "x" }, match: "value" },
    later({ name: "close the milestone", method: "PATCH", path: () => `/api/plan/milestones/${kept.milestone}`, body: () => ({ status: "done" }), match: "value" }),
    later({ name: "milestone with a status that does not exist", method: "PATCH", path: () => `/api/plan/milestones/${kept.milestone}`, body: () => ({ status: "later" }), match: "value" }),
    later({ name: "link the card to the milestone", method: "PUT", path: () => `/api/plan/links/${kept.planned}`, body: () => ({ milestoneId: kept.milestone }), match: "value" }),
    { name: "link a card that is not there", method: "PUT", path: "/api/plan/links/nothing", body: { milestoneId: "nothing" }, match: "value" },
    later({ name: "add a source", method: "POST", path: () => "/api/plan/sources", body: () => ({ milestoneId: kept.milestone, kind: "pr", label: "Source", url: "https://example.com/" }), match: "shape", keep: keep("source", (b) => b.id) }),
    { name: "source of nothing", method: "POST", path: "/api/plan/sources", body: { kind: "pr", label: "x" }, match: "value" },
    { name: "plan with everything", method: "GET", path: "/api/plan?projectId=contract&includeDone=1", match: "shape" },
    later({ name: "remove the source", method: "DELETE", path: () => `/api/plan/sources/${kept.source}`, match: "value" }),
    later({ name: "remove a source that is gone", method: "DELETE", path: () => `/api/plan/sources/${kept.source}`, match: "value" }),
    later({ name: "unlink the card", method: "DELETE", path: () => `/api/plan/links/${kept.planned}`, match: "value" }),
    { name: "unlink a card that is not there answers ok", method: "DELETE", path: "/api/plan/links/nothing", match: "value" },
    later({ name: "remove the milestone", method: "DELETE", path: () => `/api/plan/milestones/${kept.milestone}`, match: "value" }),
    later({ name: "remove the milestone again", method: "DELETE", path: () => `/api/plan/milestones/${kept.milestone}`, match: "value" }),
    later({ name: "remove the area", method: "DELETE", path: () => `/api/plan/areas/${kept.area}`, match: "value" }),
    later({ name: "remove the area again", method: "DELETE", path: () => `/api/plan/areas/${kept.area}`, match: "value" }),
    { name: "plan after the removals", method: "GET", path: "/api/plan?projectId=contract", match: "shape" },
  ];

  const feed: Case[] = [
    card("main", "Main card"),
    { name: "feed filtered by a status that does not exist", method: "GET", path: "/api/all-boards/tasks?status=nowhere", match: "value" },
    { name: "feed of the backlog", method: "GET", path: "/api/all-boards/tasks?status=backlog", match: "value", keep: only((b) => ({ texts: b.tasks.map((t: any) => t.text).sort() })) },
    { name: "card of a topic without one", method: "GET", path: "/api/all-boards/tasks/by-topic/nothing", match: "value" },
    later({ name: "peek a card without a session", method: "GET", path: () => `/api/all-boards/tasks/${kept.main}/peek`, match: "value" }),
    { name: "peek a broken reference", method: "GET", path: "/api/all-boards/tasks/MQ_zz/peek", match: "value" },
  ];

  const boardReads: Case[] = [
    { name: "night status", method: "GET", path: "/api/boards/contract/night-status", match: "value", keep: only((b) => pick(b, "enabled", "action", "reason")) },
    { name: "workflow", method: "GET", path: "/api/boards/contract/workflow", match: "value" },
    { name: "write the workflow", method: "PUT", path: "/api/boards/contract/workflow", body: { ciPhase: "off", scheduledReviewMinutes: 30 }, match: "shape" },
    { name: "workflow after the write", method: "GET", path: "/api/boards/contract/workflow", match: "value", keep: only((b) => ({ ownRules: b.ownRules, rules: b.rules })) },
    { name: "workflow write with nothing to write", method: "PUT", path: "/api/boards/contract/workflow", body: {}, match: "value" },
    { name: "delegated sight oks", method: "GET", path: "/api/boards/contract/delegated-sight-oks", match: "value" },
    { name: "intake of an empty text", method: "POST", path: "/api/boards/contract/intake/suggest", body: { text: " " }, match: "value" },
    { name: "intake of a text like an open card", method: "POST", path: "/api/boards/contract/intake/suggest", body: { text: "Main card", description: "About main." }, match: "shape" },
  ];

  const recurring: Case[] = [
    { name: "recurring cards, none", method: "GET", path: "/api/boards/contract/scheduled-cards", match: "value" },
    { name: "create a recurring card", method: "POST", path: "/api/boards/contract/scheduled-cards", body: { text: "Yearly", status: "backlog", cron: "0 9 1 1 *", timeZone: "UTC" }, match: "shape", keep: keep("recurring", (b) => b.id) },
    { name: "recurring card without a rule", method: "POST", path: "/api/boards/contract/scheduled-cards", body: { text: "x", status: "backlog" }, match: "value" },
    later({ name: "change the recurring card", method: "PATCH", path: () => `/api/boards/contract/scheduled-cards/${kept.recurring}`, body: () => ({ text: "Yearly, changed", status: "todo", cron: "0 10 1 1 *", timeZone: "UTC" }), match: "shape" }),
    { name: "recurring cards after the change", method: "GET", path: "/api/boards/contract/scheduled-cards", match: "value", keep: only((b) => ({ schedules: b.schedules.map((s: any) => pick(s, "text", "status", "cron", "timeZone", "enabled")) })) },
    later({ name: "an agent cannot switch a recurring card on", method: "PATCH", path: () => `/api/boards/contract/scheduled-cards/${kept.recurring}`, body: () => ({ enabled: true }), match: "value" }),
    later({ name: "delete the recurring card", method: "DELETE", path: () => `/api/boards/contract/scheduled-cards/${kept.recurring}`, match: "value" }),
    later({ name: "delete the recurring card again answers ok", method: "DELETE", path: () => `/api/boards/contract/scheduled-cards/${kept.recurring}`, match: "value" }),
    { name: "recurring cards after the delete", method: "GET", path: "/api/boards/contract/scheduled-cards", match: "value" },
  ];

  /**
   * The land answers 202 before it has run: the read waits, inside the path, until
   * the ticket settles. The path getter is synchronous, hence `curl`.
   */
  const settledLand = (id: string): string => {
    const path = `/api/boards/contract/tasks/${id}/land`;
    for (let i = 0; i < 100; i++) {
      const phase = JSON.parse(execFileSync("curl", ["-s", target.base + path], { encoding: "utf8" })).landing?.phase;
      if (phase !== "queued" && phase !== "running") break;
      Bun.sleepSync(100); // allow-sleep: waiting for the land queue of another process
    }
    return path;
  };

  const item: Case[] = [
    later({ name: "read a card of the board", method: "GET", path: onCard("main")(), match: "shape" }),
    { name: "a card that is not there", method: "GET", path: "/api/boards/contract/tasks/nothing", match: "value" },
    later({ name: "change a card", method: "PATCH", path: onCard("main")(), body: () => ({ priority: 3, text: "Main card changed" }), match: "shape" }),
    later({ name: "change a field the board cannot apply", method: "PATCH", path: onCard("main")(), body: () => ({ archived: true }), match: "value", keep: stable }),
    later({ name: "label a card", method: "PUT", path: onCard("main")("/labels"), body: () => ({ labels: ["bugfix"] }), match: "shape" }),
    later({ name: "label outside the vocabulary", method: "PUT", path: onCard("main")("/labels"), body: () => ({ labels: ["urgent"] }), match: "value" }),
    later({ name: "card after change and label", method: "GET", path: onCard("main")(), match: "value", keep: only(threadOf) }),
    later({ name: "attempts of a card without a fan-out", method: "GET", path: onCard("main")("/attempts"), match: "value" }),
    { name: "attempts of a card that is not there", method: "GET", path: "/api/boards/contract/tasks/nothing/attempts", match: "value" },
    later({ name: "select an attempt that is not there", method: "POST", path: onCard("main")("/attempts/nothing/select"), match: "value" }),
    later({ name: "diff of a card nobody worked on", method: "GET", path: onCard("main")("/diff"), match: "value" }),
    { name: "diff of a card that is not there", method: "GET", path: "/api/boards/contract/tasks/nothing/diff", match: "value" },
    later({ name: "land status before any land", method: "GET", path: onCard("main")("/land"), match: "value" }),
    later({ name: "deploy with nothing proposed", method: "POST", path: onCard("main")("/deploy"), match: "value" }),
    { name: "deploy a card that is not there", method: "POST", path: "/api/boards/contract/tasks/nothing/deploy", match: "value" },
    later({ name: "preview outside review", method: "POST", path: onCard("main")("/preview"), match: "value" }),
    later({ name: "retitle a short title", method: "POST", path: onCard("main")("/retitle"), match: "value" }),
    { name: "retitle a card that is not there", method: "POST", path: "/api/boards/contract/tasks/nothing/retitle", match: "value" },
    later({ name: "start anyway a card nothing holds", method: "POST", path: onCard("main")("/start-anyway"), match: "value" }),
    { name: "start anyway a card that is not there", method: "POST", path: "/api/boards/contract/tasks/nothing/start-anyway", match: "value" },
    later({ name: "stop a card without an agent", method: "POST", path: onCard("main")("/stop"), match: "value" }),
    { name: "stop a card that is not there", method: "POST", path: "/api/boards/contract/tasks/nothing/stop", match: "value" },
    later({ name: "move the card to review", method: "PATCH", path: onCard("main")(), body: () => ({ status: "review" }), match: "shape" }),
    later({ name: "preview of a card in review", method: "POST", path: onCard("main")("/preview"), match: "keys" }),
    later({ name: "review without a decision", method: "POST", path: onCard("main")("/review"), body: () => ({}), match: "value" }),
    later({ name: "approve a card in review", method: "POST", path: onCard("main")("/review"), body: () => ({ decision: "approve" }), headers: interfaceMark, match: "shape" }),
    later({ name: "card after the approval", method: "GET", path: onCard("main")(), match: "value", keep: only(threadOf) }),
    later({ name: "land a card without a branch", method: "POST", path: onCard("main")("/land"), body: () => ({}), match: "shape" }),
    { name: "land a card that is not there", method: "POST", path: "/api/boards/contract/tasks/nothing/land", body: {}, match: "value" },
    later({ name: "land status after the land", method: "GET", path: () => settledLand(kept.main), match: "value", keep: only((b) => ({ ...pick(b.landing, "phase", "outcome", "error"), pending: b.pending })) }),

    // A deploy is only proposed by an approval on a board with a command. No checkout
    // on this host matches the board, so the confirmed deploy runs nothing and fails.
    { name: "give the board a deploy command", method: "PATCH", path: "/api/boards/contract/settings", body: { deployCommand: "true" }, match: "shape" },
    card("deploying", "Card to deploy"),
    later({ name: "move the card to deploy to review", method: "PATCH", path: onCard("deploying")(), body: () => ({ status: "review" }), match: "shape" }),
    later({ name: "approve the card to deploy", method: "POST", path: onCard("deploying")("/review"), body: () => ({ decision: "approve" }), headers: interfaceMark, match: "shape" }),
    later({ name: "deploy the proposed command", method: "POST", path: onCard("deploying")("/deploy"), match: "shape" }),
    later({ name: "card after the deploy", method: "GET", path: onCard("deploying")(), match: "value", keep: only((b) => pick(b.task ?? b, "status", "deployState")) }),
    { name: "take the deploy command away", method: "PATCH", path: "/api/boards/contract/settings", body: { deployCommand: "" }, match: "shape" },
  ];

  const moves: Case[] = [
    card("twinA", "Twin card to fold"),
    card("twinB", "Twin card to fold"),
    { name: "duplicates of the board", method: "GET", path: "/api/boards/contract/duplicates", match: "value", keep: only((b) => ({ groups: b.groups.map((g: any) => ({ survivor: g.survivor.text, duplicates: g.duplicates.map((d: any) => d.text), minScore: g.minScore })), scanned: b.scanned, includeDone: b.includeDone })) },
    { name: "duplicates of an empty board", method: "GET", path: "/api/boards/nothing/duplicates?includeDone=1", match: "value" },
    later({ name: "merge without a destination", method: "POST", path: onCard("twinB")("/merge"), body: () => ({}), match: "value" }),
    later({ name: "merge two cards", method: "POST", path: onCard("twinB")("/merge"), body: () => ({ intoTaskId: kept.twinA }), match: "shape" }),
    later({ name: "cards after the merge", method: "GET", path: onCard("twinA")(), match: "value", keep: only((b) => cardFields(b.task ?? b)) }),
    later({ name: "move a card to no board", method: "POST", path: onCard("twinA")("/move"), body: () => ({}), match: "value" }),
    later({ name: "move a card to another board", method: "POST", path: onCard("twinA")("/move"), body: () => ({ toProjectId: "contract-two" }), match: "shape" }),
    later({ name: "card on its new board", method: "GET", path: onCard("twinA", "contract-two")(), match: "value", keep: only((b) => cardFields(b.task ?? b)) }),
    later({ name: "delete a card", method: "DELETE", path: onCard("twinA", "contract-two")(), match: "shape" }),
    later({ name: "card after the delete", method: "GET", path: onCard("twinA", "contract-two")(), match: "value", keep: only((b) => cardFields(b.task ?? b)) }),
    { name: "delete a card that is not there", method: "DELETE", path: "/api/boards/contract/tasks/nothing", match: "value" },
    later({ name: "restore the card", method: "POST", path: onCard("twinA", "contract-two")("/restore"), match: "shape" }),
    later({ name: "card after the restore", method: "GET", path: onCard("twinA", "contract-two")(), match: "value", keep: only((b) => cardFields(b.task ?? b)) }),
    { name: "restore a card that is not there", method: "POST", path: "/api/boards/contract/tasks/nothing/restore", match: "value" },
  ];

  /** A path under the board of the publish fixture, whose id changes on every run. */
  const onRepo = (name: string, method: string, tail: () => string, more: Partial<Case> = {}): Case => later({
    name, method, match: "value", keep: stable, ...more,
    path: () => shownAs(`/api/boards/${board()}${tail()}`, `/api/boards/<board>${tail()}`),
  } as Parameters<typeof later>[0]);
  const publishing: Case[] = [
    later({ name: "register the publish project", method: "POST", path: () => "/api/projects", body: () => ({ name: "publish", path: publishRepo }), match: "shape" }),
    onRepo("publish diff", "GET", () => "/publish-diff", { match: "shape" }),
    onRepo("publish diff of one file", "GET", () => "/publish-diff?file=notes.txt", { match: "shape" }),
    onRepo("publish diff of a path outside", "GET", () => "/publish-diff?file=../outside"),
    { name: "publish diff of an unknown project", method: "GET", path: "/api/boards/nothing/publish-diff", match: "value" },
    onRepo("publish", "POST", () => "/publish", { match: "keys" }),
    onRepo("publish diff after the publish", "GET", () => "/publish-diff", { match: "shape" }),
    // Defect of today, recorded as it is: 400 `invalid_input`, not 404. The route compares the error with
    // an Italian "project not found" message, while `publishProject` throws the English one.
    { name: "publish an unknown project", method: "POST", path: "/api/boards/nothing/publish", match: "value" },
  ];

  const sessions: Case[] = [
    later({ name: "chat on a project", method: "POST", path: () => "/api/topics", body: () => ({ name: "Agent chat", projectPath: publishRepo }), match: "shape", keep: (b) => { kept.topic = b.id; kept.session = b.sessionKey; } }),
    later({ name: "bind a card to that chat", method: "POST", path: () => "/api/test/card-session", body: () => ({ taskId: kept.planned, topicId: kept.topic }), match: "shape" }),
    later({ name: "card of the topic", method: "GET", path: () => `/api/all-boards/tasks/by-topic/${kept.topic}`, match: "shape" }),
    later({ name: "peek a card with a session", method: "GET", path: () => `/api/all-boards/tasks/${kept.planned}/peek`, match: "shape" }),
    later({ name: "diff of a card without a worktree", method: "GET", path: onCard("planned")("/diff"), match: "value" }),

    later({ name: "agent creates a card", method: "POST", path: sessionPath("/tasks"), body: () => ({ text: "Agent card", description: "By the agent." }), match: "shape", keep: (b) => { kept.agent = b.id; shortIds.add(b.id.slice(0, 8)); } }),
    later({ name: "agent creates the same card again", method: "POST", path: sessionPath("/tasks"), body: () => ({ text: "Agent card" }), match: "shape" }),
    later({ name: "agent creates a card without a title", method: "POST", path: sessionPath("/tasks"), body: () => ({}), match: "value" }),
    later({ name: "agent lists its cards", method: "GET", path: sessionPath("/tasks"), match: "value", keep: only((b) => ({ tasks: b.tasks.map(cardFields) })) }),
    { name: "cards of a session that does not exist", method: "GET", path: "/api/sessions/nobody/tasks", match: "value" },
    later({ name: "agent comments its card", method: "POST", path: () => sessionPath(`/tasks/${kept.agent}/comments`)(), body: () => ({ content: "Agent note." }), match: "shape" }),
    later({ name: "agent comment too long", method: "POST", path: () => sessionPath(`/tasks/${kept.agent}/comments`)(), body: () => ({ content: "a".repeat(601) }), match: "value" }),
    later({ name: "agent labels its card", method: "PUT", path: () => sessionPath(`/tasks/${kept.agent}/labels`)(), body: () => ({ labels: ["chore"] }), match: "shape" }),
    later({ name: "agent cannot call its work invisible", method: "PUT", path: () => sessionPath(`/tasks/${kept.agent}/labels`)(), body: () => ({ labels: ["invisibile"] }), match: "value" }),
    later({ name: "agent changes its card", method: "PATCH", path: () => sessionPath(`/tasks/${kept.agent}`)(), body: () => ({ priority: 2 }), match: "shape" }),
    later({ name: "agent cannot close its card", method: "PATCH", path: () => sessionPath(`/tasks/${kept.agent}`)(), body: () => ({ status: "done" }), match: "value", keep: stable }),
    later({ name: "agent reads its card", method: "GET", path: () => sessionPath(`/tasks/${kept.agent}`)(), match: "value", keep: only(threadOf) }),
    later({ name: "agent reads a card that is not there", method: "GET", path: sessionPath("/tasks/nothing"), match: "value" }),
    later({ name: "agent waits without a reason", method: "POST", path: () => sessionPath(`/tasks/${kept.agent}/defer`)(), body: () => ({}), match: "value" }),
    later({ name: "agent declares a wait", method: "POST", path: () => sessionPath(`/tasks/${kept.agent}/defer`)(), body: () => ({ reason: "an external event", minutes: 60 }), match: "shape" }),
    later({ name: "card after the wait", method: "GET", path: () => sessionPath(`/tasks/${kept.agent}`)(), match: "value", keep: only(threadOf) }),
  ];

  const mailboxes = () => JSON.stringify([{ name: "work", addresses: ["me@example.com"], agentsMayWait: true, adapter: { argv: [mailAdapter] } }]);
  const mail: Case[] = [
    later({ name: "declare a mailbox", method: "PUT", path: () => "/api/app-settings", body: () => ({ mailboxes: mailboxes() }), match: "shape" }),
    { name: "mail waits, none", method: "GET", path: "/api/mail-waits", match: "value" },
    { name: "mail waits with half an owner", method: "GET", path: "/api/mail-waits?owner_kind=card", match: "value" },
    later({ name: "agent waits for a mail", method: "POST", path: sessionPath("/mail-waits"), body: () => ({ mailbox: "work", from: "them@example.org", expires_in_minutes: 60 }), match: "shape", keep: keep("wait", (b) => b.waitId) }),
    later({ name: "agent waits on a mailbox that is not declared", method: "POST", path: sessionPath("/mail-waits"), body: () => ({ mailbox: "other", from: "them@example.org", expires_in_minutes: 60 }), match: "value" }),
    { name: "mail waits with one", method: "GET", path: "/api/mail-waits", match: "shape" },
    later({ name: "agent withdraws the wait", method: "DELETE", path: () => sessionPath(`/mail-waits/${kept.wait}`)(), match: "value" }),
    { name: "mail waits after the agent withdrew", method: "GET", path: "/api/mail-waits", match: "value", keep: only((b) => ({ waits: b.waits.map((w: any) => pick(w, "mailbox", "from", "status")) })) },
    later({ name: "agent withdraws a wait that is not there", method: "DELETE", path: sessionPath("/mail-waits/nothing"), match: "value" }),
    later({ name: "a second wait", method: "POST", path: sessionPath("/mail-waits"), body: () => ({ mailbox: "work", from: "them@example.org", expires_in_minutes: 60 }), match: "shape", keep: keep("wait", (b) => b.waitId) }),
    later({ name: "the screen withdraws the wait", method: "DELETE", path: () => `/api/mail-waits/${kept.wait}`, match: "value" }),
    { name: "mail waits after the screen withdrew", method: "GET", path: "/api/mail-waits", match: "value", keep: only((b) => ({ waits: b.waits.map((w: any) => pick(w, "mailbox", "from", "status")) })) },
    { name: "the screen withdraws a wait that is not there", method: "DELETE", path: "/api/mail-waits/nothing", match: "value" },
    later({ name: "agent searches mail", method: "POST", path: sessionPath("/mail/search"), body: () => ({ mailbox: "work" }), match: "value" }),
    later({ name: "agent reads a mail", method: "POST", path: sessionPath("/mail/read"), body: () => ({ mailbox: "work", id: "one" }), match: "value", keep: only((b) => ({ carriesTheBody: b.text.includes("Contract mail body.") })) }),
    later({ name: "agent reads an unknown mailbox", method: "POST", path: sessionPath("/mail/read"), body: () => ({ mailbox: "other", id: "one" }), match: "value" }),
    later({ name: "agent waits for a pull request", method: "POST", path: sessionPath("/pr-waits"), body: () => ({ repo: "example/example", number: 1, until: "merged", expires_in_minutes: 60 }), match: "shape" }),
    later({ name: "archive the waiting chat", method: "DELETE", path: () => `/api/topics/${kept.topic}`, match: "shape" }),
    later({ name: "pull request wait without a repository", method: "POST", path: sessionPath("/pr-waits"), body: () => ({ number: 1 }), match: "value" }),
  ];

  const orchestrator: Case[] = [
    { name: "the global coordinator", method: "POST", path: "/api/orchestrator-sessions/global/ensure", match: "shape", keep: (b) => { kept.orchestrator = b.topic.sessionKey; } },
    later({ name: "coordinator routes refuse another session", method: "GET", path: () => "/api/orchestrator-sessions/nobody/tasks", match: "value" }),
    later({ name: "coordinator without a token", method: "GET", path: orchestratorPath("/tasks"), match: "value" }),
    proven(later({ name: "coordinator lists every board", method: "GET", path: orchestratorPath("/tasks?status=backlog"), match: "value", keep: only((b) => ({ texts: b.tasks.map((t: any) => t.text).sort() })) })),
    proven(later({ name: "coordinator creates a card", method: "POST", path: orchestratorPath("/tasks"), body: () => ({ board_id: board(), text: "Coordinator card" }), match: "shape", keep: (b) => { kept.global = b.id; shortIds.add(b.id.slice(0, 8)); } })),
    proven(later({ name: "coordinator names no board", method: "POST", path: orchestratorPath("/tasks"), body: () => ({ text: "x" }), match: "value" })),
    proven(later({ name: "coordinator comments a card", method: "POST", path: () => orchestratorPath(`/tasks/${kept.global}/comments`)(), body: () => ({ content: "Coordinator note." }), match: "shape" })),
    proven(later({ name: "coordinator comments a card that is not there", method: "POST", path: orchestratorPath("/tasks/nothing/comments"), body: () => ({ content: "x" }), match: "value" })),
    proven(later({ name: "coordinator changes a card", method: "PATCH", path: () => orchestratorPath(`/tasks/${kept.global}`)(), body: () => ({ priority: 1 }), match: "shape" })),
    proven(later({ name: "coordinator changes a field it does not own", method: "PATCH", path: () => orchestratorPath(`/tasks/${kept.global}`)(), body: () => ({ model: "x" }), match: "value" })),
    proven(later({ name: "coordinator reads a card", method: "GET", path: () => orchestratorPath(`/tasks/${kept.global}`)(), match: "value", keep: only(threadOf) })),
    proven(later({ name: "coordinator reads a card that is not there", method: "GET", path: orchestratorPath("/tasks/nothing"), match: "value" })),
  ];

  return [
    ...(scheduler ? cron : []),
    ...scheduledJobs,
    ...cronOwned,
    ...(scheduler ? cronDown : []),
    ...dispatch,
    ...plan,
    ...feed,
    ...boardReads,
    ...recurring,
    ...item,
    ...moves,
    ...publishing,
    ...sessions,
    ...mail,
    ...orchestrator,
  ];
}

/**
 * The Rust task routes against Bun's router on the same requests: status,
 * headers, body, events, what the host was asked to do and the rows written,
 * error cases included. Both sides meet the real task service (`world.ts`).
 *
 *   cargo build --release --manifest-path native/server-tasks-api/Cargo.toml
 *   bun test ./native/server-tasks-api/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "../../server/routes/tasks";
import { projectIdForPath } from "../../server/services/tasks";
import { withOwnSessionToken } from "../../server/routes/tasks-test-support";
import { startDriver } from "./driver";
import { makeWorld, ports, type World } from "./world";
import { fakeMailWaits, fakePrWaits } from "./fakes";
import { gitEnv } from "../../tests/setup/bun-test-preload";

interface Step {
  name: string;
  method: string;
  path: string;
  body?: unknown;
  /** Exactly these headers; a session path also gets its own token unless `bare`. */
  headers?: Record<string, string>;
  bare?: boolean;
  keep?: string;
  /** Compare only the keys of the body (machine readings). */
  keys?: boolean;
  guest?: string;
  /** Puts this side back where the other one started. */
  before?: (side: "bun" | "rust") => void;
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "tasks-parity-")));
const repo = join(root, "publish");
const plain = join(root, "alpha-project");
const board = () => projectIdForPath(repo);

function writeRepo(): void {
  mkdirSync(repo, { recursive: true });
  mkdirSync(plain, { recursive: true });
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_AUTHOR_NAME: "Parity", GIT_AUTHOR_EMAIL: "parity@example.com", GIT_COMMITTER_NAME: "Parity",
    GIT_COMMITTER_EMAIL: "parity@example.com", GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, stdio: "ignore" });
  git("init", "--initial-branch=main");
  writeFileSync(join(repo, "notes.txt"), "one\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { deploy: "true" }, packageManager: "pnpm@9" }));
  git("add", "-A");
  git("commit", "-m", "initial");
  git("init", "--bare", "--initial-branch=main", join(root, "remote.git"));
  git("remote", "add", "origin", join(root, "remote.git"));
  git("push", "-u", "origin", "main");
  writeFileSync(join(repo, "notes.txt"), "one\ntwo\n");
  git("commit", "-am", "second line");
}

const interfaceMark = { "X-Topics-Action-Origin": "interface" };
/** The first commit again on the remote: one repository, two pushes. */
function unpush(): void {
  const initial = execFileSync("git", ["rev-parse", "HEAD~1"], { env: gitEnv(), cwd: repo }).toString().trim();
  execFileSync("git", ["update-ref", "refs/heads/main", initial], { env: gitEnv(), cwd: join(root, "remote.git") });
  execFileSync("git", ["update-ref", "refs/remotes/origin/main", initial], { env: gitEnv(), cwd: repo });
}

/** A grant of the card kept as `name` to the guest device. */
const share = (name: string, level: string) => (side: "bun" | "rust") => {
  worlds[side].db.run("DELETE FROM grants");
  worlds[side].db.run("INSERT INTO grants VALUES ('device', 'dev-1', 'task', ?, ?, '2026-01-01')", [kept[side][name]!, level]);
};

type Before = (side: "bun" | "rust") => void;
const both = (...all: Before[]): Before => (side) => all.forEach((f) => f(side));

/** Wires a fake service on this side. */
const wire = (door: string, make: () => unknown, asGetter = false): Before => (side) => {
  const service = make();
  worlds[side].opts[door] = asGetter ? () => service : service;
  worlds[side].doors.add(door);
};

const GATES = ["hooks", "taskStrayBranches", "taskWorkRef", "taskPublishBranch", "taskWorktreeDirtProbe", "taskHasBranchAttempt"];
/** Exactly these delivery gates are wired. */
const gate = (wired: Record<string, unknown>): Before => (side) => {
  for (const door of GATES) { delete worlds[side].opts[door]; worlds[side].doors.delete(door); }
  for (const [door, value] of Object.entries(wired)) { worlds[side].opts[door] = value; worlds[side].doors.add(door); }
};

const label = (name: string, value: string): Before => (side) => {
  worlds[side].db.run("DELETE FROM task_labels WHERE task_id = ?", [kept[side][name]!]);
  worlds[side].db.run("INSERT INTO task_labels (task_id, label, source, created_at) VALUES (?, ?, 'human', '2026-01-01T00:00:00.000Z')", [kept[side][name]!, value]);
};

/** The card is bound to a chat of its own, in this status. */
const bind = (name: string, status: string): Before => (side) => {
  const { db } = worlds[side];
  db.run("INSERT OR IGNORE INTO topics (id, name, session_key) VALUES (?, ?, ?)", [`top-${name}`, name, `key-${name}`]);
  db.run("UPDATE tasks SET assigned_topic_id = ?, status = ?, dispatch_state = ? WHERE id = ?", [`top-${name}`, status, status === "in_progress" ? "running" : null, kept[side][name]!]);
};

/** Its agent asked these without stopping. */
const asks = (name: string, ...ids: string[]): Before => (side) => {
  for (const id of ids.length ? ids : ["q1", "q2"]) {
    worlds[side].db.run(
      "INSERT INTO open_questions (id, topic_id, task_id, question, options_json, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')",
      [id, `top-${name}`, kept[side][name]!, `Question ${id}?`, JSON.stringify({ class: "visual", options: [{ label: "Warm", recommended: true }, { label: "Cool" }] })],
    );
  }
};

/** Two attempts of the card, in this state. */
const attempts = (name: string, state: string): Before => (side) => {
  const { db } = worlds[side];
  for (const i of [1, 2]) {
    db.run("INSERT OR IGNORE INTO topics (id, name, session_key) VALUES (?, ?, ?)", [`top-a${i}`, `a${i}`, `key-a${i}`]);
    db.run("INSERT OR REPLACE INTO task_attempts (id, task_id, idx, topic_id, state, created_at) VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')",
      [`${name}-a${i}`, kept[side][name]!, i, `top-a${i}`, state]);
  }
};

const register: Before = (side) => {
  worlds[side].db.run("INSERT OR IGNORE INTO projects (id, name, path) VALUES ('11111111-2222-3333-4444-555555555555', 'alpha', ?)", [plain]);
};

/** The project that holds the cure of the CI faults. */
const registerFleet: Before = (side) => {
  worlds[side].db.run("INSERT OR IGNORE INTO projects (id, name, path) VALUES ('66666666-2222-3333-4444-555555555555', 'fleet', ?)", [join(root, "fleet")]);
};

/** `swept` delivered two branches; `keeper`, still open, starts from one of them. */
const branches: Before = (side) => {
  const { db } = worlds[side];
  db.run("UPDATE tasks SET delivery_branch = 'topics/mine' WHERE id = ?", [kept[side].swept!]);
  db.run("INSERT OR REPLACE INTO task_attempts (id, task_id, idx, state, branch, created_at) VALUES ('swept-a', ?, 1, 'delivered', 'topics/shared', '2026-01-01T00:00:00.000Z')", [kept[side].swept!]);
  db.run("UPDATE tasks SET prior_branch = 'topics/shared' WHERE id = ?", [kept[side].keeper!]);
};

/** The other card is open: in todo. */
const open: Before = (side) => void worlds[side].db.run("UPDATE tasks SET status = 'todo' WHERE id = ?", [kept[side].keeper!]);

const said = (name: string): Before => (side) => {
  bind(name, "in_progress")(side);
  worlds[side].db.run("INSERT INTO messages (session_key, role, content, timestamp, sort_order) VALUES (?, 'assistant', 'Half way there.', '2026-01-01T00:00:00.000Z', 1)", [`key-${name}`]);
  worlds[side].ctx.getTopicById = (id: string) => (id === `top-${name}` ? { id, sessionKey: `key-${name}` } : null);
};

const twins: Before = (side) => {
  for (const tail of ["1", "2"]) {
    worlds[side].db.run("INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES (?, 'contract', ?, 'backlog', '2026-01-01', '2026-01-01')",
      [`deadbeef-0000-4000-8000-00000000000${tail}`, `Twin ${tail}`]);
  }
};

const s = (tail = "") => `/api/sessions/s1${tail}`;
const b = (tail = "") => `/api/boards/contract${tail}`;
const p = (tail = "") => `/api/boards/{board}${tail}`;

const card = (keep: string, text: string, extra: Record<string, unknown> = {}): Step =>
  ({ name: `create ${keep}`, method: "POST", path: b("/tasks"), body: { text, ...extra }, headers: interfaceMark, keep });

const steps: Step[] = [
  // ── Board: create, read, move ──
  card("main", "Main card", { description: "About main." }),
  card("other", "Second card about something else", { priority: 1, status: "todo" }),
  card("third", "Third thing to do entirely", { parentTaskId: "{main}" }),
  { name: "create without the interface mark, repeated title", method: "POST", path: b("/tasks"), body: { text: "Main card" } },
  { name: "create without text", method: "POST", path: b("/tasks"), body: {}, headers: interfaceMark },
  { name: "create with a bad priority", method: "POST", path: b("/tasks"), body: { text: "Bad priority card", priority: 9 }, headers: interfaceMark },
  { name: "create on an unknown machine", method: "POST", path: b("/tasks"), body: { text: "On a machine", machineId: "nope" }, headers: interfaceMark },
  { name: "create with requires that does not parse", method: "POST", path: b("/tasks"), body: { text: "Needs things", requires: 7 }, headers: interfaceMark },
  { name: "create with media", method: "POST", path: b("/tasks"), body: { text: "Card with a file attached", media: ["/allowed/a.png", "/etc/passwd", "rel"] }, headers: interfaceMark, keep: "withMedia" },
  { name: "create on auto names a project", method: "POST", path: "/api/boards/_auto/tasks", body: { text: "Fix alpha-project header" }, headers: interfaceMark },
  { name: "board list", method: "GET", path: b("/tasks") },
  { name: "board list capped", method: "GET", path: b("/tasks?doneLimit=0&status=todo") },
  { name: "board page of the open cards alone", method: "GET", path: b("/tasks?doneLimit=0&from=0") },
  { name: "board page past the open cards", method: "GET", path: b("/tasks?doneLimit=0&from=500") },
  { name: "board list with a broken cap", method: "GET", path: b("/tasks?doneLimit=abc&labels=nope,bugfix&archived=1") },
  { name: "board list of a status that does not exist", method: "GET", path: b("/tasks?status=nowhere") },
  { name: "card", method: "GET", path: b("/tasks/{main}") },
  { name: "card children only", method: "GET", path: b("/tasks/{main}?fields=children") },
  { name: "card not there", method: "GET", path: b("/tasks/nothing") },
  { name: "card of another board", method: "GET", path: "/api/boards/elsewhere/tasks/{main}" },
  { name: "move to in progress", method: "PATCH", path: b("/tasks/{other}"), body: { status: "in_progress" }, headers: interfaceMark },
  { name: "move back to todo", method: "PATCH", path: b("/tasks/{other}"), body: { status: "todo", kanbanOrder: 3 } },
  { name: "patch a field that does not exist", method: "PATCH", path: b("/tasks/{main}"), body: { archived: true, wat: 1, priority: "high" } },
  { name: "patch with no object", method: "PATCH", path: b("/tasks/{main}"), body: [1] },
  { name: "patch the delivery", method: "PATCH", path: b("/tasks/{main}"), body: { deliveryBranch: "x" } },
  { name: "patch every refusal of the readers", method: "PATCH", path: b("/tasks/{main}"), body: { status: "later", priority: 2.5, text: " ", description: 3, kanbanOrder: "1", stayLocal: "no", topicsRouting: 1, parentTaskId: 4, completedAt: "2026-02-31", scheduled: { by: " " }, autoMergeIntent: "maybe", summary: null, previewImage: 5, id: "x", "2": 1 } },
  { name: "patch a scheduled run", method: "PATCH", path: b("/tasks/{main}"), body: { scheduled: { by: "  cron  ", at: "2030-01-02T03:04:05Z" } } },
  { name: "patch a closing date in the future", method: "PATCH", path: b("/tasks/{main}"), body: { completedAt: "2999-01-01T00:00:00Z" } },
  { name: "patch a preview outside the folders", method: "PATCH", path: b("/tasks/{main}"), body: { previewImage: "/etc/x.png" } },
  { name: "patch a preview that is not one", method: "PATCH", path: b("/tasks/{main}"), body: { preview_image: "/allowed/x.pdf" } },
  { name: "patch a preview", method: "PATCH", path: b("/tasks/{main}"), body: { previewImage: "/allowed/x.png" } },
  { name: "patch an unknown machine", method: "PATCH", path: b("/tasks/{main}"), body: { machineId: "nope" } },
  { name: "patch a question with its fields", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A or B?", human_ask_class: "decision", human_ask_options: [" A (recommended) ", "B"], human_ask_short: " A o B? ", human_ask_yes: "Parte A.", human_ask_topic: "ab" } },
  { name: "patch fields with no question", method: "PATCH", path: b("/tasks/{main}"), body: { humanAskOptions: ["A", "B"] } },
  { name: "patch one answer only", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A?", human_ask_class: "decision", human_ask_short: "A?", human_ask_yes: "Parte A.", human_ask_options: ["A"] } },
  { name: "patch a sentence with a card number", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A?", human_ask_short: "Unisco la #437?" } },
  { name: "patch sentences with every forbidden form", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A?", human_ask_class: "decision", human_ask_short: "Torno a 9f86d08?", human_ask_yes: "Cancello ~/backup.", human_ask_options: ["A", "B"] } },
  { name: "patch a code file and a command", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A?", human_ask_class: "decision", human_ask_short: "Cambio permissions.ts?", human_ask_yes: "Lancio `bun test`." } },
  { name: "patch a date a version and a site", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A?", human_ask_class: "decision", human_ask_short: "Entro il 28/12, macOS 27.3.1, zenocms.io e/o Node.js?", human_ask_kind: "open" } },
  { name: "patch a kind that is not one", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A?", human_ask_class: "decision", human_ask_kind: "maybe" } },
  { name: "patch news with answers", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "A.", human_ask_class: "decision", human_ask_short: "Fatto.", human_ask_kind: "news", human_ask_options: ["A", "B"] } },
  { name: "patch answers that are not strings", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask_options: [1, 2] } },
  { name: "patch a bare question for the door", method: "PATCH", path: b("/tasks/{main}"), body: { human_ask: "Merge or wait?" } },
  { name: "fill a question that changed", method: "PUT", path: b("/tasks/{main}/ask-fields"), body: { human_ask: "What it said before?", human_ask_short: "Unisco?" } },
  { name: "fill a question with too little", method: "PUT", path: b("/tasks/{main}/ask-fields"), body: { human_ask: "Merge or wait?" } },
  { name: "fill an open question", method: "PUT", path: b("/tasks/{main}/ask-fields"), body: { human_ask: "Merge or wait?", human_ask_short: "Unisco o aspetto?", human_ask_yes: "La modifica entra.", human_ask_options: ["Unisci (consigliata)", "Aspetta"] } },
  { name: "add a topic to it", method: "PUT", path: b("/tasks/{main}/ask-fields"), body: { human_ask: "Merge or wait?", human_ask_topic: "ci" } },
  { name: "fill a card that is not there", method: "PUT", path: b("/tasks/nothing/ask-fields"), body: { human_ask: "x" } },
  { name: "patch nothing", method: "PATCH", path: b("/tasks/{main}"), body: {} },
  { name: "patch a card that is not there", method: "PATCH", path: b("/tasks/nothing"), body: { priority: 2 } },
  { name: "labels unknown", method: "PUT", path: b("/tasks/{main}/labels"), body: { labels: ["nope", "bugfix"] } },
  { name: "labels", method: "PUT", path: b("/tasks/{main}/labels"), body: { labels: ["bugfix", "visibile"] } },
  { name: "labels of a card that is not there", method: "POST", path: b("/tasks/nothing/labels"), body: { labels: [] } },
  { name: "comment from the interface", method: "POST", path: b("/tasks/{main}/comments"), body: { content: "A note", quiet: true }, headers: interfaceMark },
  { name: "comment empty", method: "POST", path: b("/tasks/{main}/comments"), body: {}, headers: interfaceMark },
  { name: "comment that is delivered to nobody", method: "POST", path: b("/tasks/{main}/comments"), body: { content: "please look" }, headers: interfaceMark },
  { name: "comment on a card not there", method: "POST", path: b("/tasks/nothing/comments"), body: { content: "x" } },
  { name: "review without a decision", method: "POST", path: b("/tasks/{main}/review"), body: {} },
  { name: "review a card that is not in review", method: "POST", path: b("/tasks/{main}/review"), body: { decision: "approve" } },
  { name: "reject a card that is not in review", method: "POST", path: b("/tasks/{main}/review"), body: { decision: "reject", comment: "no" } },
  { name: "to review by hand", method: "PATCH", path: b("/tasks/{other}"), body: { status: "review" }, headers: interfaceMark },
  { name: "agent ok refused", method: "POST", path: b("/tasks/{other}/comments"), body: { content: "ok" } },
  { name: "approve", method: "POST", path: b("/tasks/{other}/review"), body: { decision: "approve", note: "looks right" }, headers: interfaceMark },
  { name: "reopen a card closed by its owner", method: "PATCH", path: b("/tasks/{other}"), body: { status: "todo" } },
  { name: "restore a card not archived", method: "POST", path: b("/tasks/{main}/restore") },
  { name: "stop without an agent", method: "POST", path: b("/tasks/{main}/stop") },
  { name: "start anyway without the gate", method: "POST", path: b("/tasks/{main}/start-anyway") },
  { name: "start anyway a broken reference", method: "POST", path: b("/tasks/MQ_zz/start-anyway") },
  { name: "move to no board", method: "POST", path: b("/tasks/{main}/move"), body: {} },
  { name: "move to another board", method: "POST", path: b("/tasks/{withMedia}/move"), body: { toProjectId: "other-board" } },
  { name: "merge into nothing", method: "POST", path: b("/tasks/{main}/merge"), body: {} },
  { name: "merge into itself", method: "POST", path: b("/tasks/{main}/merge"), body: { intoTaskId: "{main}" } },
  card("dupe", "A duplicated request for the board"),
  { name: "duplicates", method: "GET", path: b("/duplicates") },
  { name: "duplicates of an empty board", method: "GET", path: "/api/boards/nothing/duplicates?includeDone=1" },
  { name: "merge", method: "POST", path: b("/tasks/{dupe}/merge"), body: { intoTaskId: "{main}" } },
  { name: "land status without a land", method: "GET", path: b("/tasks/{main}/land") },
  { name: "land a card not there", method: "POST", path: b("/tasks/nothing/land"), body: {} },
  { name: "deploy with nothing pending", method: "POST", path: b("/tasks/{main}/deploy") },
  { name: "deploy a card not there", method: "POST", path: b("/tasks/nothing/deploy") },
  { name: "preview of a card not in review", method: "POST", path: b("/tasks/{main}/preview") },
  { name: "retitle without a model", method: "POST", path: b("/tasks/{main}/retitle") },
  { name: "retitle not there", method: "POST", path: b("/tasks/nothing/retitle") },
  { name: "attempts", method: "GET", path: b("/tasks/{main}/attempts") },
  { name: "attempts not there", method: "GET", path: b("/tasks/nothing/attempts") },
  { name: "select an attempt that is not there", method: "POST", path: b("/tasks/{main}/attempts/nothing/select") },
  { name: "diff of a card nobody worked", method: "GET", path: b("/tasks/{main}/diff") },
  { name: "diff of a card not there", method: "GET", path: b("/tasks/nothing/diff") },
  { name: "archive", method: "DELETE", path: b("/tasks/{main}") },
  { name: "archive not there", method: "DELETE", path: b("/tasks/nothing") },
  { name: "write an archived card", method: "POST", path: b("/tasks/{main}/review"), body: { decision: "approve" } },
  { name: "restore", method: "POST", path: b("/tasks/{main}/restore") },
  // ── Settings, workflow, intake ──
  { name: "board settings", method: "GET", path: b("/settings") },
  { name: "board settings of a repo suggest a deploy", method: "GET", path: p("/settings") },
  { name: "write board settings", method: "PATCH", path: b("/settings"), body: { dispatchAutoMerge: true, dispatchEffort: "high", dispatchPlacement: "nowhere", dispatchFallbackOrder: ["nope"], dispatchTopicsRouting: "x", reviewChecks: ["bun test"] } },
  { name: "too many checks", method: "PATCH", path: b("/settings"), body: { reviewChecks: ["1", "2", "3", "4", "5", "6", "7"] } },
  { name: "a ci check without a job", method: "PATCH", path: b("/settings"), body: { reviewChecks: ["github-ci:"] } },
  { name: "a machine that is not an id", method: "PATCH", path: b("/settings"), body: { dispatchMachineId: 4 } },
  { name: "delegated sight ok by an agent", method: "PATCH", path: b("/settings"), body: { delegateSightOk: true } },
  { name: "workflow", method: "GET", path: b("/workflow") },
  { name: "write nothing to the workflow", method: "PUT", path: b("/workflow"), body: {} },
  { name: "write a bad phase", method: "PUT", path: b("/workflow"), body: { ciPhase: "sometimes" } },
  { name: "write bad minutes", method: "PUT", path: b("/workflow"), body: { scheduledReviewMinutes: 3 } },
  { name: "write bad paths", method: "PUT", path: b("/workflow"), body: { personPaths: "x" } },
  { name: "write the workflow", method: "PUT", path: b("/workflow"), body: { ciPhase: "off", scheduledReviewMinutes: 30 } },
  { name: "night status", method: "GET", path: b("/night-status") },
  { name: "delegated sight oks", method: "GET", path: b("/delegated-sight-oks") },
  { name: "intake of an empty text", method: "POST", path: b("/intake/suggest"), body: { text: " " } },
  { name: "intake", method: "POST", path: b("/intake/suggest"), body: { text: "Main card", description: "About main." } },
  // ── Machine wide ──
  { name: "global settings", method: "GET", path: "/api/all-boards/settings" },
  { name: "global settings with nothing", method: "PATCH", path: "/api/all-boards/settings", body: {} },
  { name: "write global settings", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false, maxAgents: 3, maxAgentsMode: "resources", budgetShare: 5, checksMemFloorGB: -1, agentCostCapCents: 100, agentCostLimit24h: { value: 9, unit: "currency" } } },
  { name: "capacity", method: "GET", path: "/api/system/dispatch-capacity?board=contract", keys: true },
  { name: "memory queue", method: "GET", path: "/api/dispatch/memory-queue" },
  { name: "memory queue written", method: "POST", path: "/api/dispatch/memory-queue", body: {} },
  { name: "brakes", method: "GET", path: "/api/dispatch/brakes" },
  { name: "brakes written", method: "POST", path: "/api/dispatch/brakes", body: {} },
  { name: "lift without a stop", method: "POST", path: "/api/dispatch/brakes/lift" },
  { name: "lift by GET", method: "GET", path: "/api/dispatch/brakes/lift" },
  { name: "feed", method: "GET", path: "/api/all-boards/tasks" },
  { name: "feed by status", method: "GET", path: "/api/all-boards/tasks?status=backlog" },
  { name: "feed of a status that does not exist", method: "GET", path: "/api/all-boards/tasks?status=nowhere" },
  { name: "card of a topic without one", method: "GET", path: "/api/all-boards/tasks/by-topic/nothing" },
  { name: "card by id", method: "GET", path: "/api/all-boards/tasks/{main}" },
  { name: "card by short id", method: "GET", path: "/api/all-boards/tasks/{main:8}" },
  { name: "card by id not there", method: "GET", path: "/api/all-boards/tasks/nothing" },
  { name: "card by a broken reference", method: "GET", path: "/api/all-boards/tasks/MQ_zz" },
  { name: "peek without a session", method: "GET", path: "/api/all-boards/tasks/{main}/peek" },
  { name: "projects", method: "GET", path: "/api/all-boards/projects" },
  { name: "new project without a workspace", method: "POST", path: "/api/all-boards/projects", body: { name: "x" } },
  { name: "publish status", method: "GET", path: "/api/all-boards/publish-status" },
  { name: "publish diff of an unknown project", method: "GET", path: "/api/boards/nothing/publish-diff" },
  { name: "publish diff", method: "GET", path: p("/publish-diff") },
  { name: "publish diff of one file", method: "GET", path: p("/publish-diff?file=notes.txt&context=full") },
  { name: "publish diff of a file outside", method: "GET", path: p("/publish-diff?file=../x") },
  { name: "publish diff blob", method: "GET", path: p("/publish-diff?file=notes.txt&blob=new") },
  { name: "publish an unknown project", method: "POST", path: "/api/boards/nothing/publish" },
  { name: "publish", method: "POST", path: p("/publish"), before: () => unpush() },
  { name: "publish status after the push", method: "GET", path: "/api/all-boards/publish-status" },
  { name: "mail waits without the service", method: "GET", path: "/api/sessions/s1/mail-waits/x", bare: true },
  // ── Agent surface ──
  { name: "session create", method: "POST", path: s("/tasks"), body: { text: "Agent card", priority: 2 }, keep: "agent" },
  { name: "session create repeated", method: "POST", path: s("/tasks"), body: { text: "Agent card" } },
  { name: "session create with a parent", method: "POST", path: s("/tasks"), body: { text: "Agent step", parent_task_id: "{agent:8}" } },
  { name: "session create scheduled", method: "POST", path: s("/tasks"), body: { text: "Recheck the certificate tomorrow", wait_reason: " nightly ", wait_minutes: 30 } },
  { name: "session create with auto merge yes", method: "POST", path: s("/tasks"), body: { text: "x", auto_merge_intent: "yes" } },
  { name: "session create with a reserved key", method: "POST", path: s("/tasks"), body: { text: "x", idempotency_key: "node-run:1" } },
  { name: "session create without text", method: "POST", path: s("/tasks"), body: {} },
  { name: "session create with a foreign token", method: "POST", path: s("/tasks"), body: { text: "forged" }, headers: { "X-Topics-Session-Token": "0000" }, bare: true },
  { name: "session create without a token", method: "POST", path: s("/tasks"), body: { text: "Anonymous card" }, bare: true },
  { name: "a fault with no description waits", method: "POST", path: b("/tasks"), body: { text: "CI job orphaned on runner box-1", fingerprint: "guasto-maint-ci-orfano-box-1", createdBy: "cron:maintainer" }, keep: "fault", before: registerFleet },
  { name: "its description takes it to the cure", method: "PATCH", path: b("/tasks/{fault}"), body: { description: "The fix is in fleet." } },
  { name: "the second runner joins it", method: "POST", path: b("/tasks"), body: { text: "CI job orphaned on runner box-2", description: "The fix is in fleet.", fingerprint: "guasto-maint-ci-orfano-box-2", createdBy: "cron:maintainer" } },
  { name: "one runner back leaves it open", method: "PATCH", path: b("/tasks/{fault}"), body: { status: "done" } },
  { name: "session fault with the cure declared", method: "POST", path: s("/tasks"), body: { text: "CI job orphaned on runner box-3", cure_repo: "acme/fleet" } },
  { name: "session of no project", method: "GET", path: "/api/sessions/nobody/tasks" },
  { name: "session list", method: "GET", path: s("/tasks") },
  { name: "session list of every board", method: "GET", path: s("/tasks?scope=all&status=backlog") },
  { name: "session card", method: "GET", path: s("/tasks/{agent}") },
  { name: "session card of another board", method: "GET", path: s("/tasks/{main}") },
  { name: "session card of another board by short id", method: "GET", path: s("/tasks/{main:8}") },
  { name: "session comment", method: "POST", path: s("/tasks/{agent}/comments"), body: { content: "Done half.", options: ["a", 2, "b"] } },
  { name: "session comment too long", method: "POST", path: s("/tasks/{agent}/comments"), body: { content: "x".repeat(601) } },
  { name: "session comment with a refused file", method: "POST", path: s("/tasks/{agent}/comments"), body: { content: "see", media: ["/etc/x"] } },
  { name: "session comment on nothing", method: "POST", path: s("/tasks/nothing/comments"), body: { content: "x" } },
  { name: "session labels unknown", method: "PUT", path: s("/tasks/{agent}/labels"), body: { labels: ["nope"] } },
  { name: "session labels forbidden", method: "PUT", path: s("/tasks/{agent}/labels"), body: { labels: ["invisibile"] } },
  { name: "session labels", method: "PUT", path: s("/tasks/{agent}/labels"), body: { labels: ["decisione"] } },
  { name: "session patch refused fields", method: "PATCH", path: s("/tasks/{agent}"), body: { kanbanOrder: 1, legMs: 5 } },
  { name: "session patch the delivery", method: "PATCH", path: s("/tasks/{agent}"), body: { delivery_commit: "x" } },
  { name: "session patch", method: "PATCH", path: s("/tasks/{agent}"), body: { status: "in_progress", priority: 3 } },
  { name: "session patch done", method: "PATCH", path: s("/tasks/{agent}"), body: { status: "done" } },
  { name: "session review without a summary", method: "PATCH", path: s("/tasks/{agent}"), body: { status: "review" } },
  { name: "session review", method: "PATCH", path: s("/tasks/{agent}"), body: { status: "review", summary: "All done, one file changed." } },
  { name: "session defer without a reason", method: "POST", path: s("/tasks/{agent}/defer"), body: {} },
  { name: "session defer nothing", method: "POST", path: s("/tasks/nothing/defer"), body: { reason: "x" } },
  { name: "session defer", method: "POST", path: s("/tasks/{agent}/defer"), body: { reason: "waiting for the build", minutes: 10 } },
  { name: "session mail wait without the service", method: "POST", path: s("/mail-waits"), body: {} },
  { name: "session pr wait without the service", method: "POST", path: s("/pr-waits"), body: {} },
  // ── Coordinator ──
  { name: "coordinator refuses another session", method: "GET", path: "/api/orchestrator-sessions/s1/tasks" },
  { name: "coordinator without a token", method: "GET", path: "/api/orchestrator-sessions/coord/tasks", bare: true },
  { name: "coordinator list", method: "GET", path: "/api/orchestrator-sessions/coord/tasks?status=backlog" },
  { name: "coordinator create", method: "POST", path: "/api/orchestrator-sessions/coord/tasks", body: { board_id: "{board}", text: "Coordinator card" }, keep: "global" },
  { name: "coordinator names no board", method: "POST", path: "/api/orchestrator-sessions/coord/tasks", body: { text: "x" } },
  { name: "coordinator names an unknown board", method: "POST", path: "/api/orchestrator-sessions/coord/tasks", body: { text: "x", board_id: "_auto" } },
  { name: "coordinator sends an unknown field", method: "POST", path: "/api/orchestrator-sessions/coord/tasks", body: { text: "x", projectId: "y" } },
  { name: "coordinator comment", method: "POST", path: "/api/orchestrator-sessions/coord/tasks/{global}/comments", body: { content: "Coordinator note." } },
  { name: "coordinator comment nothing", method: "POST", path: "/api/orchestrator-sessions/coord/tasks/nothing/comments", body: { content: "x" } },
  { name: "coordinator card", method: "GET", path: "/api/orchestrator-sessions/coord/tasks/{global}" },
  { name: "coordinator patch", method: "PATCH", path: "/api/orchestrator-sessions/coord/tasks/{global}", body: { priority: 1 } },
  { name: "coordinator patch refused", method: "PATCH", path: "/api/orchestrator-sessions/coord/tasks/{global}", body: { model: "x" } },
  { name: "coordinator patch nothing", method: "PATCH", path: "/api/orchestrator-sessions/coord/tasks/nothing", body: {} },
  // ── Recurring cards ──
  { name: "recurring cards, none", method: "GET", path: b("/scheduled-cards") },
  { name: "create a recurring card as an agent", method: "POST", path: b("/scheduled-cards"), body: { text: "Yearly", status: "backlog", cron: "0 9 1 1 *", timeZone: "UTC", enabled: true } },
  { name: "recurring card without a rule", method: "POST", path: b("/scheduled-cards"), body: { text: "x", status: "backlog" } },
  { name: "change the recurring card", method: "PATCH", path: b("/scheduled-cards/sched-1"), body: { text: "Changed", cron: "0 10 1 1 *" } },
  { name: "switch it on as an agent", method: "PATCH", path: b("/scheduled-cards/sched-1"), body: { enabled: true } },
  { name: "switch it off", method: "PATCH", path: b("/scheduled-cards/sched-1"), body: { enabled: false } },
  { name: "change one that is not there", method: "PATCH", path: b("/scheduled-cards/nothing"), body: { text: "x" } },
  { name: "delete the recurring card", method: "DELETE", path: b("/scheduled-cards/sched-1") },
  // ── Waits ──
  { name: "mail waits screen without the service", method: "GET", path: "/api/mail-waits" },
  { name: "agent waits for a mail", method: "POST", path: s("/mail-waits"), body: { mailbox: "work", from: "them@example.org", expires_in_minutes: 60 }, before: both(wire("mailWaits", fakeMailWaits, true), wire("prWaits", fakePrWaits, true)) },
  { name: "a mail already there", method: "POST", path: s("/mail-waits"), body: { mailbox: "work", from: "them@example.org", subject_contains: "x" } },
  { name: "a mailbox not declared", method: "POST", path: s("/mail-waits"), body: { mailbox: "other" } },
  { name: "a card waits for a mail", method: "POST", path: s("/mail-waits"), body: { task_id: "{agent}", mailbox: "work", from: "them@example.org" } },
  { name: "a card not there waits", method: "POST", path: s("/mail-waits"), body: { task_id: "nothing", mailbox: "work" } },
  { name: "mail waits listed", method: "GET", path: "/api/mail-waits" },
  { name: "mail waits with half an owner", method: "GET", path: "/api/mail-waits?owner_kind=card" },
  { name: "agent withdraws the wait", method: "DELETE", path: s("/mail-waits/wait-1") },
  { name: "agent withdraws a wait not there", method: "DELETE", path: s("/mail-waits/nothing") },
  { name: "the screen withdraws a wait", method: "DELETE", path: "/api/mail-waits/wait-3" },
  { name: "create closed", method: "POST", path: s("/tasks"), body: { text: "A card closed before its wait is written" }, keep: "closed" },
  { name: "a card that ends up not waiting withdraws its mail wait", method: "POST", path: s("/mail-waits"), body: { task_id: "{closed}", mailbox: "work", from: "them@example.org" }, before: (side) => void worlds[side].db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [kept[side].closed!]) },
  { name: "mail waits listed without the withdrawn one", method: "GET", path: "/api/mail-waits" },
  { name: "pr wait", method: "POST", path: s("/pr-waits"), body: { repo: "a/b", number: "12", until: "merged", expires_at: "2030-01-01" } },
  { name: "pr wait refused", method: "POST", path: s("/pr-waits"), body: {} },
  // ── The delivery gates ──
  card("gated", "A card delivered through every gate"),
  { name: "hook refuses", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ hooks: { run: async () => ({ ok: false, reason: "the hook says no" }) } }) },
  { name: "stray branch", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskStrayBranches: async () => "commits on another branch" }) },
  { name: "no work ref", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskWorkRef: async () => "declare a requirement" }) },
  { name: "push refused", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskPublishBranch: async () => "push rejected" }) },
  { name: "push throws", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskPublishBranch: async () => { throw new Error("offline"); } }) },
  { name: "dirty worktree", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskWorktreeDirtProbe: async () => ({ ok: true, paths: ["a", "b", "c", "d"] }) }) },
  { name: "unreadable worktree", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskWorktreeDirtProbe: async () => ({ ok: false, paths: [] }) }) },
  { name: "worktree gone with a branch", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: gate({ taskWorktreeDirtProbe: async () => null, taskHasBranchAttempt: () => true }) },
  { name: "visible without a preview", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done." }, before: both(gate({}), label("gated", "visibile")) },
  { name: "review through", method: "PATCH", path: s("/tasks/{gated}"), body: { status: "review", summary: "Done.", previewImage: "/allowed/x.png" }, before: label("gated", "bugfix") },
  { name: "a person comments the delivery: back to the queue", method: "POST", path: b("/tasks/{gated}/comments"), body: { content: "not yet" }, headers: interfaceMark },
  // ── A card with a live agent ──
  card("live", "A card an agent is working on"),
  { name: "resume on comment", method: "POST", path: b("/tasks/{live}/comments"), body: { content: "also this", media: ["/allowed/b.png"] }, headers: interfaceMark, before: bind("live", "in_progress") },
  { name: "resume on reject", method: "POST", path: b("/tasks/{live}/review"), body: { decision: "reject", comment: "again" }, headers: interfaceMark, before: bind("live", "review") },
  { name: "comment on a review: resume", method: "POST", path: b("/tasks/{live}/comments"), body: { content: "one more" }, headers: interfaceMark, before: bind("live", "review") },
  { name: "answer what a card asks while it works", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q1", answer: " Cool " }, { id: "q2", answer: "Big" }] }, headers: interfaceMark, before: both(bind("live", "in_progress"), asks("live")) },
  { name: "answer a question that is gone", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q1", answer: "Warm" }] }, headers: interfaceMark },
  { name: "change an answer already given", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q1", answer: "Night", change: true }] }, headers: interfaceMark },
  { name: "change it to the same words", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q1", answer: " Night ", change: true }] }, headers: interfaceMark },
  { name: "a delivery that does not reply to the answers", method: "PATCH", path: s("/tasks/{live}"), body: { status: "review", summary: "Done." }, before: bind("live", "in_progress") },
  { name: "answers that are not answers", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q1" }] }, headers: interfaceMark },
  { name: "an agent answers for a person", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q1", answer: "Warm" }] } },
  { name: "answer on a card that is not there", method: "POST", path: b("/tasks/nope/answers"), body: { answers: [{ id: "q1", answer: "Warm" }] }, headers: interfaceMark },
  { name: "answer on a delivered card: back to work", method: "POST", path: b("/tasks/{live}/answers"), body: { answers: [{ id: "q3", answer: "Cool" }] }, headers: interfaceMark, before: both(bind("live", "review"), asks("live", "q3")) },
  { name: "the board after the answers", method: "GET", path: b("/tasks") },
  { name: "add a step under a review", method: "POST", path: b("/tasks"), body: { text: "One more step to take", parentTaskId: "{live}" }, headers: interfaceMark, before: bind("live", "review") },
  { name: "peek a card with a session", method: "GET", path: "/api/all-boards/tasks/{live}/peek" },
  { name: "card of the topic", method: "GET", path: "/api/all-boards/tasks/by-topic/top-live" },
  { name: "stop a running card", method: "POST", path: b("/tasks/{live}/stop"), before: bind("live", "in_progress") },
  { name: "archive a running card", method: "DELETE", path: b("/tasks/{live}?keepRemote=1"), before: bind("live", "in_progress") },
  // ── Fan-out ──
  card("fan", "A card tried twice in parallel"),
  { name: "session comment during a fan-out", method: "POST", path: "/api/sessions/s1/tasks/{fan}/comments", body: { content: "x" }, before: attempts("fan", "running") },
  { name: "session defer during a fan-out", method: "POST", path: "/api/sessions/s1/tasks/{fan}/defer", body: { reason: "x" } },
  { name: "select while running", method: "POST", path: b("/tasks/{fan}/attempts/fan-a1/select") },
  { name: "list the attempts", method: "GET", path: b("/tasks/{fan}/attempts"), before: attempts("fan", "delivered") },
  { name: "diff of an attempt", method: "GET", path: b("/tasks/{fan}/diff?attempt=fan-a1") },
  { name: "select", method: "POST", path: b("/tasks/{fan}/attempts/fan-a2/select") },
  { name: "select another one", method: "POST", path: b("/tasks/{fan}/attempts/fan-a1/select") },
  // ── The board follows the project named in the title ──
  { name: "title of an unregistered project stays", method: "POST", path: b("/tasks"), body: { text: "Alpha-project: header spacing", source: "task-sync", kind: "product" } },
  { name: "title prefix of a registered project", method: "POST", path: b("/tasks"), body: { text: "Alpha: standard page", source: "task-sync", kind: "product" }, before: register },
  { name: "title naming a project by its whole name", method: "POST", path: b("/tasks"), body: { text: "Connect the feed @alpha-project to the site", source: "task-sync", kind: "product" } },
  { name: "a reminder naming no project", method: "POST", path: b("/tasks"), body: { text: "Call the dentist soon", source: "task-sync", kind: "product" } },
  { name: "a chat card goes where its title says", method: "POST", path: s("/tasks"), body: { text: "Alpha-project: forms for the cards section" } },
  { name: "board of a project row id", method: "POST", path: "/api/boards/11111111-2222-3333-4444-555555555555/tasks", body: { text: "Posted on a row id" }, headers: interfaceMark },
  // ── A machine's stop ──
  card("remote", "A card another machine revokes"),
  { name: "archive by a machine", method: "DELETE", path: b("/tasks/{remote}?withChildren=1"), headers: { "x-topics-stop-cause": "delegation_revoked" } },
  // ── The remote side of a closed card ──
  { name: "create swept", method: "POST", path: p("/tasks"), body: { text: "A card with a delivery branch" }, headers: interfaceMark, keep: "swept" },
  { name: "create keeper", method: "POST", path: p("/tasks"), body: { text: "Another one starting from that branch" }, headers: interfaceMark, keep: "keeper" },
  { name: "archive keeps a branch another open card uses", method: "DELETE", path: p("/tasks/{swept}"), before: both(branches, open) },
  { name: "the receipt of the sweep", method: "GET", path: p("/tasks/{swept}") },
  // ── Deploy ──
  { name: "set the deploy command", method: "PATCH", path: p("/settings"), body: { deployCommand: "echo shipped" } },
  { name: "create on the repo board", method: "POST", path: p("/tasks"), body: { text: "Ship the new header" }, headers: interfaceMark, keep: "ship" },
  { name: "ship to review", method: "PATCH", path: p("/tasks/{ship}"), body: { status: "review" }, headers: interfaceMark },
  { name: "approve proposes a deploy", method: "POST", path: p("/tasks/{ship}/review"), body: { decision: "approve" }, headers: interfaceMark },
  { name: "deploy", method: "POST", path: p("/tasks/{ship}/deploy") },
  { name: "after the deploy", method: "GET", path: p("/tasks/{ship}") },
  // ── What a person reads of a live session ──
  card("seen", "A card whose session said something"),
  { name: "peek a session with a message", method: "GET", path: "/api/all-boards/tasks/{seen}/peek", before: said("seen") },
  // ── A short id of two cards ──
  { name: "ambiguous short id", method: "GET", path: "/api/all-boards/tasks/deadbeef", before: twins },
  // ── Guests ──
  { name: "guest feed", method: "GET", path: "/api/all-boards/tasks", guest: "dev-1" },
  { name: "guest writes the feed", method: "POST", path: "/api/all-boards/tasks", guest: "dev-1" },
  { name: "guest reads a card not shared", method: "GET", path: "/api/tasks/{agent}", guest: "dev-1" },
  { name: "guest asks the brakes", method: "GET", path: "/api/dispatch/brakes", guest: "dev-1" },
  { name: "guest on a board", method: "GET", path: b("/tasks"), guest: "dev-1" },
  { name: "guest reads a shared card", method: "GET", path: "/api/tasks/{agent}", guest: "dev-1", before: share("agent", "read") },
  { name: "guest feed with a shared card", method: "GET", path: "/api/all-boards/tasks", guest: "dev-1" },
  { name: "guest may not comment with read", method: "POST", path: "/api/tasks/{agent}/comments", body: { content: "hi" }, guest: "dev-1" },
  { name: "guest comments", method: "POST", path: "/api/tasks/{agent}/comments", body: { content: " hi " }, guest: "dev-1", before: share("agent", "comment") },
  { name: "guest comments nothing", method: "POST", path: "/api/tasks/{agent}/comments", body: {}, guest: "dev-1" },
  { name: "guest may not edit", method: "PATCH", path: "/api/tasks/{agent}", body: { text: "New title" }, guest: "dev-1" },
  { name: "guest edits", method: "PATCH", path: "/api/tasks/{agent}", body: { text: "New title" }, guest: "dev-1", before: share("agent", "edit") },
  { name: "guest edits to nothing", method: "PATCH", path: "/api/tasks/{agent}", body: { text: " " }, guest: "dev-1" },
  { name: "guest run with a body", method: "POST", path: "/api/tasks/{agent}/run", body: { x: 1 }, guest: "dev-1" },
  { name: "guest run without the capability", method: "POST", path: "/api/tasks/{agent}/run", guest: "dev-1" },
  { name: "guest stops", method: "POST", path: "/api/tasks/{agent}/stop", guest: "dev-1" },
  { name: "guest without a device", method: "GET", path: b("/tasks"), guest: "" },
];

let worlds: { bun: World; rust: World };
let bunRouter: (req: Request, url: URL, pathname: string, method: string) => Promise<Response | null>;
let driver: ReturnType<typeof startDriver>;
const kept: Record<"bun" | "rust", Record<string, string>> = { bun: {}, rust: {} };
/** Ids by order of first appearance, per side. */
const seen: Record<"bun" | "rust", Map<string, string>> = { bun: new Map(), rust: new Map() };

beforeAll(() => {
  writeRepo();
  const make = (name: string) => {
    const world = makeWorld(root, name, [repo, plain]);
    // The registered coordinator and its topic, as the server creates them.
    world.db.run("INSERT INTO topics (id, name, session_key) VALUES ('top-coord', 'Coordinator', 'coord')");
    world.db.run("INSERT INTO topics (id, name, session_key, project_path) VALUES ('top-s1', 'topic-one', 's1', '/proj/one')");
    world.db.run("INSERT INTO global_orchestrator_sessions VALUES ('global', 'top-coord', '2026-01-01', '2026-01-01')");
    world.db.run("UPDATE topics SET provider = 'codex' WHERE id = 'top-coord'");
    return world;
  };
  worlds = { bun: make("bun"), rust: make("rust") };
  bunRouter = createTasksRouter(worlds.bun.ctx, worlds.bun.dispatcher, worlds.bun.opts);
  driver = startDriver(worlds.rust.dbPath, ports(worlds.rust));
});

afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

function normalize(side: "bun" | "rust", value: unknown): unknown {
  const ids = seen[side];
  const id = (found: string) => ids.get(found) ?? (ids.set(found, `id${ids.size}`), ids.get(found)!);
  const text = (t: string) => t
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, id)
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?/g, "<time>")
    .replace(/\b[0-9a-f]{8}\b/g, (short) => {
      const full = [...ids.keys()].find((k) => k.startsWith(short));
      return full ? `${ids.get(full)}:8` : short;
    });
  const walk = (v: unknown): unknown =>
    typeof v === "string" ? text(v)
    : Array.isArray(v) ? v.map(walk)
    : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [text(k), walk(x)]))
    : v;
  return walk(value);
}

function fill(side: "bun" | "rust", text: string): string {
  return text.replaceAll("{board}", board()).replace(/\{(\w+)(:8)?\}/g, (_, name, short) => {
    const found = kept[side][name];
    if (!found) throw new Error(`nothing kept as ${name}`);
    return short ? found.slice(0, 8) : found;
  });
}

function request(side: "bun" | "rust", step: Step) {
  const path = fill(side, step.path);
  const headers = step.bare ? step.headers : (withOwnSessionToken(path, step.headers) as Headers | Record<string, string> | undefined);
  const body = step.body === undefined ? undefined : fill(side, JSON.stringify(step.body));
  return { url: new URL(`http://x${path}`), headers: Object.fromEntries(new Headers(headers ?? {})), body };
}

const settle = () => new Promise((done) => setTimeout(done, 20));

async function askBun(step: Step) {
  const { url, headers, body } = request("bun", step);
  worlds.bun.ctx.requestIdentity = () => (step.guest === undefined ? null : { role: "guest", deviceId: step.guest || null });
  const req = new Request(url, { method: step.method, headers, body });
  const res = await bunRouter(req, url, url.pathname, step.method);
  await settle();
  return res && { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
}

async function askRust(step: Step) {
  const { url, headers, body } = request("rust", step);
  const res = await driver.request({
    method: step.method, path: url.pathname, query: [...url.searchParams], headers: Object.entries(headers), body: body ?? "",
    identity: step.guest === undefined ? undefined : { role: "guest", deviceId: step.guest || null },
  });
  return res && { status: res.status, headers: Object.fromEntries(res.headers.map(([k, v]) => [k.toLowerCase(), v])), body: res.body };
}

const parse = (body: string) => { try { return JSON.parse(body); } catch { return body; } };
const keysOf = (v: any): unknown => (v && typeof v === "object" ? Object.keys(v).sort() : v);

describe("task routes, Rust against Bun", () => {
  for (const step of steps) {
    test(step.name, async () => {
      step.before?.("bun");
      const bun = await askBun(step);
      step.before?.("rust");
      const rust = await askRust(step);
      const seenBy = (side: "bun" | "rust", res: typeof bun) => {
        if (!res) return { res: null };
        const body = parse(res.body);
        if (step.keep && res.status < 300) kept[side][step.keep] = (body as { id: string }).id;
        const headers = Object.fromEntries(["content-type", "cache-control", "etag", "access-control-expose-headers"].flatMap((h) =>
          res.headers[h] === undefined || (h === "etag") ? [] : [[h, res.headers[h]!.replace("; charset=utf-8", "")]]));
        return {
          status: res.status,
          headers,
          body: normalize(side, step.keys ? keysOf(body) : body),
          events: normalize(side, worlds[side].broadcasts.splice(0)),
          asked: normalize(side, worlds[side].log.splice(0)),
        };
      };
      expect(seenBy("rust", rust)).toEqual(seenBy("bun", bun) as never);
    });
  }

  test("the rows written are the same", () => {
    const dump = (side: "bun" | "rust") => normalize(side, {
      tasks: worlds[side].db.query("SELECT * FROM tasks ORDER BY rowid").all(),
      comments: worlds[side].db.query("SELECT * FROM task_comments ORDER BY rowid").all(),
      labels: worlds[side].db.query("SELECT * FROM task_labels ORDER BY rowid").all(),
      settings: worlds[side].db.query("SELECT * FROM board_settings ORDER BY project_id").all(),
    });
    expect(dump("rust")).toEqual(dump("bun") as never);
  });

  test("the paths meant to run did run, not only agree", () => {
    const said = (worlds.rust.db.query("SELECT content FROM task_comments").all() as { content: string }[]).map((c) => c.content).join("\n");
    for (const line of ["Pulizia su GitHub", "chiusa la bozza #7", "topics/mine"]) expect(said).toContain(line);
    const shipped = worlds.rust.db.query("SELECT * FROM tasks WHERE id = ?").get(kept.rust.ship!);
    expect(JSON.stringify(shipped)).toContain("echo shipped");
    expect(said).not.toContain("cancellato il ramo `topics/shared`");
  });

  test("the ETag of the feed is Bun's", async () => {
    for (const text of ["", "a", "abcd", "x".repeat(16), "y".repeat(17), "z".repeat(48), "w".repeat(49), "v".repeat(200)]) {
      const step: Step = { name: "etag", method: "GET", path: "/api/all-boards/tasks" };
      worlds.bun.db.run("UPDATE tasks SET text = ? WHERE rowid = 1", [text || "-"]);
      worlds.rust.db.run("UPDATE tasks SET text = ? WHERE rowid = 1", [text || "-"]);
      const rust = (await askRust(step))!;
      expect(rust.headers.etag).toBe(`"${Bun.hash(rust.body).toString(36)}"`);
      const again = await askRust({ ...step, headers: { "if-none-match": rust.headers.etag! } });
      expect([again!.status, again!.body]).toEqual([304, ""]);
    }
  });
});

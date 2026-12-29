/**
 * The reads of the board service, Bun against Rust on the same database.
 *
 * @covers RUSTSRV-01, KANBAN-REVIEW-PLACE-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { projectIdForPath } from "../../../shared/board";
import { bench, card, comment, insert, PID } from "./query-bench";
import { REVIEW_ANSWERS, REVIEW_CARDS, reviewDb } from "./review-cards";

const QUESTION = "```question\nWhich one?\n- A\n- B\n```";

function seed(db: import("bun:sqlite").Database) {
  insert(db, "projects", { id: "p1", path: "/work/main", slug: "main", name: "Main" });
  insert(db, "projects", { id: "p2", path: "/work/child", slug: "child", name: "Child", parent_id: "p1", merge_mode: "accorpa" });
  insert(db, "topics", { id: "t-chan", name: "general", icon: "Discord", project_path: "/x/.topics/agents/nova/w" });
  insert(db, "topics", { id: "t-work", name: "work", model: "opus", effort: "high", project_path: "/work/main" });
  insert(db, "machines", { id: "m1", name: "node one", base_url: "http://n" });
  insert(db, "people", { id: "pe", display_name: "Reviewer" });
  insert(db, "devices", { id: "dv", name: "phone", person_id: "pe" });
  card(db, "aaaaaaaa-0000-0000-0000-000000000001", { text: "Fix the login button on the settings page", priority: 3, description: `${"intro ".repeat(20)}\n- one\n- two` });
  card(db, "aaaaaaaa-0000-0000-0000-000000000002", { text: "Fix the login button on settings page", priority: 1, kanban_order: 2, dispatch_state: "queued", dispatch_weight: "heavy", fingerprint: "cause-1", claude_task_id: "key-1" });
  card(db, "work", {
    status: "in_progress", assigned_topic_id: "t-work", dispatch_state: "working", in_progress_at: "2026-07-02T09:00:00.000Z",
    machine_id: "m1", run_initiator_person_id: "pe", run_initiator_device_id: "dv", requires: "gpu,mac",
    overflow_skip_machine: "m0,m1", overflow_skip_until: "2999-01-01T00:00:00.000Z", stay_local: 1, stay_local_until: "2000-01-01T00:00:00.000Z",
    checks_state: "running", checks_json: "{}", created_by_topic_id: "t-chan", past_delivery_branches: "a b  c", agent_cost_cents: 12,
  });
  card(db, "review", {
    status: "review", delivery_commit: "abc", delivery_branch: "topics/x", delivery_files_changed: 3, review_at: "2026-07-02T11:00:00.000Z",
    delivered_by: "agent", human_ask: "ok?", human_ask_class: "visual", channel_topic_id: "t-chan", preview_rejected: '["/a.png",3]',
    landing_state: "unlanded", scheduled_by: "x", scheduled_at: null, priority_auto: 0, topics_routing: 0, auto_merge_intent: "yes",
  });
  card(db, "done1", { status: "done", completed_at: "2026-07-03T00:00:00.000Z", agent_ms: 5000, done_actor: "agent", fingerprint: "cause-2" });
  card(db, "done2", { status: "done", completed_at: "2026-07-04T00:00:00.000Z", agent_ms: 100 });
  card(db, "parent", { status: "backlog", kanban_order: 5 });
  card(db, "mid", { status: "todo", parent_task_id: "parent" });
  card(db, "leaf", { status: "in_progress", parent_task_id: "mid" });
  card(db, "leafreview", { status: "review", parent_task_id: "mid", stage: "ci" });
  card(db, "blocked", { blocked_by_task_id: "review", text: "waits for review" });
  card(db, "child-board", { project_id: projectIdForPath("/work/child"), text: "on the child board" });
  card(db, "fenced", { status: "review", parent_task_id: "parent" });
  card(db, "asks_twice", { status: "review", parent_task_id: "parent" });
  card(db, "gone", { archived: 1, dispatch_state: "queued" });
  card(db, "nogap", { created_missing: "bar", project_id: "_none", status: "backlog" });
  comment(db, "fenced", `${"y".repeat(1180)} ${QUESTION} ${"z".repeat(100)}`, { author: "agent:q" });
  insert(db, "task_labels", { task_id: "work", label: "feature", source: "derived", created_at: "x" });
  insert(db, "task_labels", { task_id: "work", label: "visibile", source: "human", created_at: "x" });
  insert(db, "task_labels", { task_id: "review", label: "visibile", source: "agent", created_at: "x" });
  insert(db, "task_attempts", { id: "at1", task_id: "work", idx: 1, topic_id: "t-work", branch: "topics/w", created_at: "x" });
  comment(db, "work", "old words");
  comment(db, "work", `${"x".repeat(1300)} ${QUESTION}`, { author: "agent:t-work" });
  comment(db, "work", "bookkeeping", { author: "system", kind: "service" });
  comment(db, "work", "status line", { kind: "status" });
  comment(db, "review", "my last words", { author: "user" });
  // Two questions with a picture: the card needs both blocks whole, and what one chooses by.
  comment(db, "asks_twice", `\`\`\`question\n${"Q".repeat(1300)}\n- a\n\`\`\`\n\n\`\`\`question\nAnd then?\n- b\n\`\`\`\n${"tail ".repeat(200)}`, { author: "agent:t-work", media: '["/m/a.png","/m/b.png"]' });
  comment(db, "review", "D".repeat(1500), { author: "agent:t-work", kind: "delivery", message_id: "msg1", origin: "mcp", media: '["/m/a.png"]' });
  for (let i = 0; i < 5; i++) comment(db, "review", `machine note ${i} ${"n".repeat(700)}`, { author: "verifier", kind: "review-note" });
  comment(db, "review", "from a guest", { author: "guest:dv", mentions: '["x"]', quiet: 1 });
  comment(db, "aaaaaaaa-0000-0000-0000-000000000001", `ask ${QUESTION}`, { author: "agent:z", agent_note: 1 });
  insert(db, "board_settings", { project_id: PID, dispatch_model: "", dispatch_fanout: 0, review_checks: "[1]", dispatch_overflow: 0 });
  insert(db, "board_settings", { project_id: "*", dispatch_model: "sonnet", dispatch_fallback_order: " a , b ,, " });
}

let b: Awaited<ReturnType<typeof bench>>;
beforeAll(async () => { b = await bench(seed); });
afterAll(() => b?.stop());

const IDS = ["aaaaaaaa-0000-0000-0000-000000000001", "aaaaaaaa-0000-0000-0000-000000000002", "work", "review", "done1", "parent", "mid", "leaf", "leafreview", "blocked", "gone", "nogap", "missing"];

const LISTS: Array<Record<string, unknown>> = [
  { scope: "all" },
  { scope: "all", rootsOnly: true },
  { scope: "all", rootsOnly: true, includeOrphanSubtasks: true },
  { scope: "all", archived: true, rootsOnly: true },
  { scope: "all", status: "review" },
  { scope: "all", status: "nope" },
  { scope: "all", ids: [] },
  { scope: "all", ids: ["work", "work", "done1"] },
  { scope: "all", doneLimit: 1 },
  { scope: "all", doneLimit: 0, keepReadDone: true },
  { scope: "all", labels: ["feature", "visibile", "bogus"] },
  { scope: "all", withDescription: true },
  { scope: "project" },
  { scope: "project", projectId: PID },
  { scope: "project", projectId: PID, doneLimit: 1 },
  { scope: "project", projectId: PID, doneLimit: 1, keepReadDone: true, rootsOnly: true },
  { scope: "project", projectId: projectIdForPath("/work/main"), includeChildBoards: true },
  { scope: "project", projectId: projectIdForPath("/work/main"), includeChildBoards: true, doneLimit: 1, keepReadDone: true },
];

for (const [name, answers] of Object.entries({
  "quiet ports": {},
  "talking ports": {
    ownerNames: ["owner"], waitOnPerson: true, channelPlace: true, pausedProject: PID, queueReason: true,
    previewImages: { review: ["/m/a.png"], work: [] }, elsewhere: { leaf: { where: "pr", label: "#1" } }, reviewMinutes: 15,
  },
})) {
  describe(`reads with ${name}`, () => {
    test("get and cardsByIds", async () => {
      const s = b.open(answers);
      for (const taskId of IDS) await s.same("query.get", { taskId }, (v) => v.get(taskId));
      await s.same("query.get", { taskId: "work", projectId: "other" }, (v) => v.get("work", { projectId: "other" }));
      await s.same("query.cardsByIds", { ids: IDS }, (v) => v.cardsByIds(IDS));
      await s.same("query.cardsByIds", { ids: [] }, (v) => v.cardsByIds([]));
      s.close();
    });

    test("list and countDone", async () => {
      const s = b.open(answers);
      for (const input of LISTS) {
        await s.same("query.list", input, (v) => v.list(input as never));
        await s.same("query.countDone", input, (v) => v.countDone(input as never));
      }
      s.close();
    });
  });
}

describe("whose a card in review is", () => {
  const ids = Object.keys(REVIEW_CARDS);
  type Placed = { id: string; reviewPlace?: { section: string; at?: { key: string }; reason?: { key: string } } };
  const codeOf = (t: Placed) => (t.reviewPlace?.at?.key ?? t.reviewPlace?.reason?.key ?? "none").replace("board.review.", "");

  test("every way a card can wait, one by one and in the lists", async () => {
    const s = b.open(REVIEW_ANSWERS, undefined, reviewDb());
    const listed = await s.same("query.list", { scope: "all" }, (v) => v.list({ scope: "all" }));
    const got = Object.fromEntries((listed.ok as Placed[]).filter((t) => REVIEW_CARDS[t.id]).map((t) => [t.id, codeOf(t)]));
    expect(got).toEqual(Object.fromEntries(ids.map((id) => [id, REVIEW_CARDS[id]!.is])));
    for (const projectId of ["merges", "delegates"]) await s.same("query.list", { scope: "project", projectId }, (v) => v.list({ scope: "project", projectId }));
    for (const taskId of ids) await s.same("query.get", { taskId }, (v) => v.get(taskId));
    await s.same("query.cardsByIds", { ids }, (v) => v.cardsByIds(ids));
    s.close();
  });

  test("with no scheduled review and a process that knows nothing", async () => {
    const s = b.open({ realReview: true }, undefined, reviewDb());
    await s.same("query.list", { scope: "all" }, (v) => v.list({ scope: "all" }));
    for (const taskId of ids) await s.same("query.get", { taskId }, (v) => v.get(taskId));
    s.close();
  });
});

describe("lookups", () => {
  test("twins and duplicates", async () => {
    const s = b.open();
    for (const args of [
      { projectId: PID, text: "Fix the login button on the settings page" },
      { projectId: PID, text: "Fix the login button on the settings page", limit: 1, excludeTaskId: "aaaaaaaa-0000-0000-0000-000000000001" },
      { projectId: PID, text: "   " },
      { projectId: "", text: "x" },
      { projectId: PID, text: "waits for review", rootsOnly: true },
    ]) await s.same("query.findDuplicates", args, (v) => v.findDuplicates(args));
    for (const args of [
      { projectId: PID, text: "fix the LOGIN button on the settings page!" },
      { projectId: PID, fingerprint: "cause-1" },
      { projectId: PID, idempotencyKey: "key-1", fingerprint: "none" },
      { projectId: PID, idempotencyKey: "" },
      { projectId: PID, text: "no such card" },
      { projectId: PID, text: "!!!" },
    ]) await s.same("query.findOpenTwin", args, (v) => v.findOpenTwin(args));
    for (const args of [
      { projectId: PID, fingerprint: "cause-2", sinceMs: Date.parse("2026-07-01T00:00:00.000Z") },
      { projectId: PID, fingerprint: "cause-2", sinceMs: Date.parse("2026-08-01T00:00:00.000Z") },
      { projectId: PID, fingerprint: " ", sinceMs: 0 },
    ]) await s.same("query.findClosedTwin", args, (v) => v.findClosedTwin(args));
    s.close();
  });

  test("by topic, by prefix, by blocker", async () => {
    const s = b.open();
    for (const id8 of ["aaaaaaaa", " aaaa ", "zz", "", "a".repeat(33)]) await s.same("query.taskByIdPrefix", { id8 }, (v) => v.taskByIdPrefix(id8));
    for (const topicId of ["t-work", "t-chan", "none", ""]) {
      await s.same("query.boardProjectForTopic", { topicId }, (v) => v.boardProjectForTopic(topicId));
      await s.same("query.taskForTopic", { topicId }, (v) => v.taskForTopic(topicId));
      await s.same("query.taskIdOfTopic", { topicId }, (v) => v.taskIdOfTopic(topicId));
    }
    for (const taskId of ["work", "leaf", "blocked", "gone", "missing"]) {
      await s.same("query.isArchived", { taskId }, (v) => v.isArchived!(taskId));
      await s.same("query.boundRootOf", { taskId }, (v) => v.boundRootOf(taskId));
      await s.same("query.framingMark", { taskId }, (v) => v.framingMark(taskId));
      await s.same("query.listBlockedBy", { taskId }, (v) => v.listBlockedBy(taskId));
      await s.same("query.isDispatchBlocked", { taskId }, (v) => v.isDispatchBlocked(taskId));
    }
    await s.same("query.listBlockedBy", { taskId: "review" }, (v) => v.listBlockedBy("review"));
    await s.same("query.boardsWithQueuedTodos", {}, (v) => v.boardsWithQueuedTodos());
    await s.same("query.memoryWaiterIds", {}, (v) => v.memoryWaiterIds());
    s.close();
  });

  test("board settings", async () => {
    const s = b.open();
    for (const projectId of [PID, "*", "child-unknown", "", projectIdForPath("/work/child")]) await s.same("query.getBoardSettings", { projectId }, (v) => v.getBoardSettings(projectId));
    s.close();
  });
});

/**
 * Which tool calls are a board card, and which card each one means.
 * @covers CHAT-TASK-CARD-01
 */
import { describe, expect, test } from "bun:test";
import { TASK_TOOL_NAMES, findByTaskRef, taskTitleIn, taskIdOf, taskToolCall, taskToolName, taskToolStartsWait } from "./task-tool";

const ID = "214ac2a7-03c1-4a31-98d5-929d5423e083";

describe("taskToolName", () => {
  test.each(TASK_TOOL_NAMES.map((t) => [t]))("%s is recognised bare, prefixed and through the gateway", (tool) => {
    expect(taskToolName(tool)).toBe(tool);
    expect(taskToolName(`mcp__topics__${tool}`)).toBe(tool);
    expect(taskToolName(`mcp__gateway__topics_board__${tool}`)).toBe(tool);
  });

  test("other tools are not cards", () => {
    for (const n of ["list_tasks", "spawn_agent", "Bash", "board_unknown", "mcp__topics__create_task_extra", ""]) expect(taskToolName(n)).toBeNull();
  });
});

describe("taskIdOf", () => {
  test("the argument wins over the answer", () => {
    expect(taskIdOf({ task_id: ID }, "created task other [todo]: x")).toBe(ID);
    expect(taskIdOf({ taskId: ID }, undefined)).toBe(ID);
    expect(taskIdOf({ id: ID }, undefined)).toBe(ID);
  });

  test("create_task answer", () => {
    expect(taskIdOf({ text: "x" }, `created task ${ID} [backlog]: x`)).toBe(ID);
  });

  test("get_task answer", () => {
    expect(taskIdOf({}, `[todo] Title (id=${ID} @agent)`)).toBe(ID);
  });

  test("a JSON answer, and a bare uuid", () => {
    expect(taskIdOf({}, `{"ok":true,"id":"${ID}"}`)).toBe(ID);
    expect(taskIdOf({}, `board card ${ID} moved`)).toBe(ID);
  });

  test("nothing to read", () => {
    expect(taskIdOf({}, undefined)).toBeUndefined();
    expect(taskIdOf({}, "no card here")).toBeUndefined();
  });
});

describe("taskToolCall", () => {
  test("create_task and board_create are created, with the id from the answer", () => {
    expect(taskToolCall("mcp__topics__create_task", { text: "x" }, `created task ${ID} [backlog]: x`)).toEqual({ tool: "create_task", action: "created", taskId: ID });
    expect(taskToolCall("board_create", { title: "x" }, `{"id":"${ID}"}`)).toEqual({ tool: "board_create", action: "created", taskId: ID });
  });

  test("update_task: the status says what happened", () => {
    expect(taskToolCall("update_task", { task_id: ID, status: "review" }, undefined)?.action).toBe("delivered");
    expect(taskToolCall("update_task", { task_id: ID, status: "done" }, undefined)?.action).toBe("closed");
    expect(taskToolCall("update_task", { task_id: ID, status: "todo" }, undefined)?.action).toBe("resent");
    expect(taskToolCall("update_task", { task_id: ID, priority: 1 }, undefined)?.action).toBe("moved");
  });

  test("board_review: a rejection is a resend and keeps its reason", () => {
    expect(taskToolCall("board_review", { task_id: ID, decision: "reject", reason: "missing test" }, undefined))
      .toEqual({ tool: "board_review", action: "resent", taskId: ID, reason: "missing test" });
    expect(taskToolCall("board_review", { task_id: ID, decision: "approve" }, undefined)?.action).toBe("reviewed");
  });

  test("comment, status, get and land", () => {
    expect(taskToolCall("comment_task", { task_id: ID, content: "hi" }, undefined)?.action).toBe("commented");
    expect(taskToolCall("board_comment", { task_id: ID }, undefined)?.action).toBe("commented");
    expect(taskToolCall("get_task", { task_id: ID }, undefined)?.action).toBe("read");
    expect(taskToolCall("board_status", { task_id: ID }, undefined)?.action).toBe("read");
    expect(taskToolCall("board_land", { task_id: ID }, undefined)?.action).toBe("landed");
  });

  test("only a card made or sent back starts a wait", () => {
    expect(taskToolStartsWait(taskToolCall("create_task", {}, `created task ${ID} [todo]: x`)!)).toBe(true);
    expect(taskToolStartsWait(taskToolCall("update_task", { task_id: ID, status: "todo" }, undefined)!)).toBe(true);
    for (const tool of ["get_task", "comment_task", "board_status", "board_land"]) {
      expect(taskToolStartsWait(taskToolCall(tool, { task_id: ID }, undefined)!)).toBe(false);
    }
  });

  test("a call that is not a card is null", () => {
    expect(taskToolCall("Bash", { command: "ls" }, undefined)).toBeNull();
  });
});

/** @covers CHAT-TASK-CARD-01 */
describe("a card named by its short id", () => {
  const ID = "0a1b2c3d-1111-4222-8333-444455556666";
  const cards = [{ id: ID }, { id: "0a1b2c3d-9999-4222-8333-444455556666" }, { id: "ffffffff-1111-4222-8333-444455556666" }];

  test("is found by the exact id or an unshared prefix of 8 characters or more", () => {
    expect(findByTaskRef(cards, "ffffffff")?.id).toBe(cards[2]!.id);
    expect(findByTaskRef(cards, ID)?.id).toBe(ID);
    expect(findByTaskRef(cards, "0a1b2c3d")).toBeUndefined();
    expect(findByTaskRef(cards, "ffff")).toBeUndefined();
  });

  test("takes its title from the tool's own answer", () => {
    expect(taskTitleIn("[review] Fix the border (id=abc @x)\ncomments:")).toBe("Fix the border");
    expect(taskTitleIn("task 0a1b2c3d → review «Fix the border»")).toBe("Fix the border");
    expect(taskTitleIn("commented on 0a1b2c3d «Fix the «old» border» (c1)")).toBe("Fix the «old» border");
    expect(taskTitleIn("reviewed 0a1b2c3d «Fix the border»: approved → done")).toBe("Fix the border");
    expect(taskTitleIn("commented on 0a1b2c3d (c1)")).toBeUndefined();
  });

  test("review_task draws a card: sent back with its reason, or reviewed", () => {
    expect(taskToolCall("mcp__topics__review_task", { task_id: ID, decision: "send_back", reason: "wrong border" }, undefined))
      .toMatchObject({ action: "resent", reason: "wrong border", taskId: ID });
    expect(taskToolCall("review_task", { task_id: ID, decision: "merge" }, undefined)?.action).toBe("reviewed");
  });
});

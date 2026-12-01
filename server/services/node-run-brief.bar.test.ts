/**
 * The bar of a card reaches the agent that works it on a NODE too (KANBAN-133).
 *
 * A node has no `get_task` for a card that lives here and never sees our
 * kickoff: all it gets is the title and the description of `createRun`.
 *
 * @covers KANBAN-133
 */
import { describe, test, expect } from "bun:test";
import { ACCEPTANCE_BAR_LABEL } from "../../shared/board";
import { nodeRunBrief } from "./node-run-brief";
import { TASK, delegatedPolicy, dispatch, harness } from "./task-dispatcher-remote-node-test-support";

const BAR = "bun test x.test.ts esce 0";
const LINE = `${ACCEPTANCE_BAR_LABEL} ${BAR}`;

describe("nodeRunBrief", () => {
  test("the bar follows the description", () => {
    expect(nodeRunBrief("con il ramo", BAR)).toBe(`con il ramo\n\n${LINE}`);
  });
  test("a card with only a bar carries only the bar", () => {
    expect(nodeRunBrief(null, BAR)).toBe(LINE);
    expect(nodeRunBrief("  ", BAR)).toBe(LINE);
  });
  for (const bar of [null, undefined, "", " \n "]) {
    test(`without a bar (${JSON.stringify(bar)}) the description passes byte for byte`, () => {
      expect(nodeRunBrief(" a description \n", bar)).toBe(" a description \n");
      expect(nodeRunBrief(null, bar)).toBe("");
    });
  }
});

describe("what createRun carries", () => {
  const sent = (h: ReturnType<typeof harness>) => (h.created[0]!.body as { description: string }).description;

  test("a card with a bar takes it to the node", async () => {
    const h = harness();
    h.seed();
    h.db.run("UPDATE tasks SET bar = ? WHERE id = ?", [BAR, TASK]);
    await dispatch(h);
    expect(sent(h)).toBe(`con il ramo\n\n${LINE}`);
  });

  test("on a rerun the bar comes before the thread, next to the description", async () => {
    const h = harness();
    h.seed();
    h.db.run("UPDATE tasks SET bar = ? WHERE id = ?", [BAR, TASK]);
    h.svc.addComment({ taskId: TASK, author: "agent", kind: "delivery", content: "first delivery" });
    h.svc.addComment({ taskId: TASK, author: "user", content: "one line is missing" });
    await dispatch(h);
    expect(sent(h).startsWith(`con il ramo\n\n${LINE}\n`)).toBe(true);
    expect(sent(h)).toContain("one line is missing");
  });

  test("a confined guest device gets the bar and not the discussion", async () => {
    const h = harness({}, { delegatedPolicyForTask: () => delegatedPolicy() });
    h.seed();
    h.db.run("UPDATE tasks SET bar = ?, delegated_start_capability_id = 'capability-confined' WHERE id = ?", [BAR, TASK]);
    h.svc.addComment({ taskId: TASK, author: "user", content: "a private note" });
    await dispatch(h);
    expect(sent(h)).toBe(`con il ramo\n\n${LINE}`);
  });

  test("a card without a bar starts with its description, identical", async () => {
    const h = harness();
    h.seed();
    await dispatch(h);
    expect(sent(h)).toBe("con il ramo");
  });
});

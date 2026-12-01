/**
 * The bar of a card reaches the agent that works it on a NODE too (KANBAN-134).
 *
 * A node has no `get_task` for a card that lives here and never sees our
 * kickoff: all it gets is the title and the description of `createRun`.
 *
 * @covers KANBAN-134
 * @covers KANBAN-136
 */
import { describe, test, expect } from "bun:test";
import { ACCEPTANCE_BAR_RULE, acceptanceBarLine } from "../../shared/board";
import { nodeRunDescription } from "./node-run-brief";
import { TASK, delegatedPolicy, dispatch, harness } from "./task-dispatcher-remote-node-test-support";

const BAR = "bun test x.test.ts esce 0";
const WITH_BAR = `${acceptanceBarLine(BAR)}\n\n${ACCEPTANCE_BAR_RULE}`;

describe("nodeRunDescription", () => {
  test("a card with only a bar carries only the bar and its rule", () => {
    expect(nodeRunDescription(null, [], BAR)).toBe(WITH_BAR);
  });
  test("without a bar the description passes byte for byte", () => {
    expect(nodeRunDescription(" a description \n", [], null)).toBe(" a description \n");
  });
});

describe("what createRun carries", () => {
  async function sent(bar: string | null, more: (h: ReturnType<typeof harness>) => void = () => {}, guest = false) {
    const h = guest ? harness({}, { delegatedPolicyForTask: () => delegatedPolicy() }) : harness();
    h.seed();
    h.db.run("UPDATE tasks SET bar = ? WHERE id = ?", [bar, TASK]);
    if (guest) h.db.run("UPDATE tasks SET delegated_start_capability_id = 'capability-confined' WHERE id = ?", [TASK]);
    more(h);
    await dispatch(h);
    return (h.created[0]!.body as { description: string }).description;
  }

  test("a card with a bar takes it to the node, with the rule about it", async () => {
    expect(await sent(BAR)).toBe(`con il ramo\n\n${WITH_BAR}`);
  });

  test("on a rerun the bar comes before the thread, next to the description", async () => {
    const description = await sent(BAR, (h) => {
      h.svc.addComment({ taskId: TASK, author: "agent", kind: "delivery", content: "first delivery" });
      h.svc.addComment({ taskId: TASK, author: "user", content: "one line is missing" });
    });
    expect(description.startsWith(`con il ramo\n\n${WITH_BAR}\n`)).toBe(true);
    expect(description).toContain("one line is missing");
  });

  test("a confined guest device gets the bar and not the discussion", async () => {
    expect(await sent(BAR, (h) => { h.svc.addComment({ taskId: TASK, author: "user", content: "a private note" }); }, true))
      .toBe(`con il ramo\n\n${WITH_BAR}`);
  });

  test("a card without a bar starts with its description, identical", async () => {
    expect(await sent(null)).toBe("con il ramo");
  });
});

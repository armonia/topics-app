/**
 * `get_task` and `get_global_task` print the acceptance bar (KANBAN-134).
 *
 * @covers KANBAN-134
 */
import { describe, test, expect } from "bun:test";
import { callGetGlobalTask, callGetTask } from "./board-tools";
import { acceptanceBarLine } from "../../shared/board";

const ARGS = { baseUrl: "http://x", sessionKey: "s" };
const BAR = "bun test x.test.ts esce 0";
const CARD = { id: "t1", status: "todo", text: "Card title" };

const answering = (body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;

for (const [name, call] of [["get_task", callGetTask], ["get_global_task", callGetGlobalTask]] as const) {
  describe(name, () => {
    const read = (body: unknown) => call(ARGS, { task_id: "t1" }, answering(body));

    test("prints the bar under the headline, before the subtasks and the thread", async () => {
      const text = await read({
        task: { ...CARD, bar: BAR },
        children: [{ id: "c1", status: "todo", text: "Step" }],
        comments: [{ author: "agent", content: "note" }],
      });
      expect(text.split("\n").slice(0, 3)).toEqual(["[todo] Card title (id=t1)", acceptanceBarLine(BAR), "subtasks:"]);
      expect(text).toContain("note");
    });

    test("without a bar the text is what it was", async () => {
      expect(await read({ task: CARD, comments: [] })).toBe("[todo] Card title (id=t1)\n(no comments)");
    });
  });
}

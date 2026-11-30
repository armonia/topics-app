/**
 * `get_task` and `get_global_task` print the acceptance bar (KANBAN-133).
 *
 * @covers KANBAN-133
 */
import { describe, test, expect } from "bun:test";
import { callGetGlobalTask, callGetTask } from "./board-tools";
import { ACCEPTANCE_BAR_LABEL } from "../../shared/board";

const ARGS = { baseUrl: "http://x", sessionKey: "s" };
const BAR = "bun test x.test.ts esce 0";

function answering(body: unknown): typeof fetch {
  return (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
}

const CARD = { id: "t1", status: "todo", text: "Card title" };

for (const [name, call] of [["get_task", callGetTask], ["get_global_task", callGetGlobalTask]] as const) {
  describe(name, () => {
    const read = (body: unknown) => call(ARGS, { task_id: "t1" }, answering(body));

    test("prints the bar under the headline", async () => {
      const text = await read({ task: { ...CARD, bar: BAR }, comments: [] });
      expect(text).toBe(`[todo] Card title (id=t1)\n${ACCEPTANCE_BAR_LABEL} ${BAR}\n(no comments)`);
    });

    test("prints the bar before the subtasks and the thread", async () => {
      const text = await read({
        task: { ...CARD, bar: BAR },
        children: [{ id: "c1", status: "todo", text: "Step" }],
        comments: [{ author: "agent", content: "note" }],
      });
      expect(text.split("\n").slice(0, 3)).toEqual(["[todo] Card title (id=t1)", `${ACCEPTANCE_BAR_LABEL} ${BAR}`, "subtasks:"]);
      expect(text).toContain("note");
    });

    for (const [what, bar] of [["no bar", undefined], ["an empty bar", ""], ["a blank bar", "  "]] as const) {
      test(`${what} leaves the text as it was`, async () => {
        const text = await read({ task: { ...CARD, bar }, comments: [] });
        expect(text).toBe("[todo] Card title (id=t1)\n(no comments)");
      });
    }
  });
}

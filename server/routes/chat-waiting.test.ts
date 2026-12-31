/** @covers CHAT-QUEUE-10 */
import { expect, test } from "bun:test";
import { storeWaiting } from "./chat-waiting";

test("the row of a waiting message keeps that a person dispatched it", () => {
  let marks: unknown;
  const ctx = {
    appendLocalMessage: (_sk: string, _role: string, _text: string, _author: unknown, blocks: unknown) => {
      marks = blocks;
      return { id: "row-1" };
    },
  };
  storeWaiting(ctx as never, { remember: () => {} } as never, () => {}, "topic:t1", null, {
    id: "w1", key: "k1", text: "from the card", author: null, sender: { byPerson: true }, body: { dispatched: true },
  });
  expect(marks).toEqual([{ kind: "dispatched-envelope", byPerson: true }]);
});

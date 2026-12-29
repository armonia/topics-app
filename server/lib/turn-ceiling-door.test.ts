/**
 * The messages held at the machine ceiling: what one sender left in line leaves as one.
 *
 * @covers TURN-CEILING-01
 */
import { expect, test } from "bun:test";
import { _forgetHeldTurns, holdAtCeiling, setHeldTurnStore, type HeldTurn } from "./turn-ceiling-door";
import type { TurnCeiling } from "../services/turn-ceiling";

test("the messages one sender left in line for a chat leave as one", async () => {
  _forgetHeldTurns();
  const disk = new Map<string, HeldTurn>();
  setHeldTurnStore({ put: (t) => { disk.set(t.id, t); }, delete: (id) => { disk.delete(id); }, all: () => [...disk.values()] });
  let open = () => {};
  const place = new Promise<void>((r) => { open = r; });
  const ceiling = { tryAdmit: () => false, admit: () => place } as unknown as TurnCeiling;
  const sent: string[] = [];
  const hold = (key: string, text: string, from: string, row: string) => holdAtCeiling({
    ceiling, sessionKey: "topic:a", req: new Request("http://localhost/api/chat"), internal: false, key,
    payload: JSON.stringify({ messages: [{ role: "user", content: text }], clientMessageId: key }),
    sender: { sessionKey: from, sourceMessageId: row },
    send: async (_sk, payload) => { sent.push(payload); },
  });
  await hold("k1", "first", "topic:x", "r1");
  await hold("k2", "second", "topic:x", "r2");
  await hold("k3", "other", "topic:y", "r3");
  open();
  await Bun.sleep(20);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain("first");
  expect(sent[0]).toContain("second");
  expect(sent[1]).toContain("other");
  expect(disk.size).toBe(0);
  setHeldTurnStore(null);
});

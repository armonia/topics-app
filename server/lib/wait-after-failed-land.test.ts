/** @covers KANBAN-WAIT-AFTER-LAND-FAIL-01 */
import { test, expect } from "bun:test";
import { isMergeWaitAfterFailedLand } from "./wait-after-failed-land";

const systemComment = (content: string, kind = "comment") => ({ author: "system", kind, content });
const agent = (content: string, kind = "comment") => ({ author: "agent", kind, content });

// Thread shape read from the real card 3f468723 (21/12): after the failed land
// the server and the dispatcher keep writing other system comments.
const realThread = [
  systemComment("Checks pre-review verdi", "service"),
  agent("**Cosa e perché** ...", "delivery"),
  agent("in_progress→review", "status"),
  systemComment("Pull request: https://example.test/pull/1", "service"),
  agent("Verdetto: unire."),
  systemComment("Land accodato: la card si chiude solo quando il merge è CONFERMATO su main.", "service"),
  systemComment("⚠️ Land NON riuscito: il ramo era indietro di 12 commit. Il branch del task NON è su main."),
  systemComment("review→in_progress · la fusione con main fa uscire rosso un cancello statico", "status"),
];
const wait = (n: number) => [
  agent("In attesa: Mac sovraccarico"),
  agent("in_progress→todo", "status"),
  systemComment("Non c'è memoria per un altro agent", "service"),
  { author: "dispatcher", kind: "status", content: "todo→in_progress" },
  systemComment("Nuovo worktree: `topics/foggy-hedge`"),
].slice(0, n);

test("every real wait of the card after the failed land is refused", () => {
  for (let n = 0; n <= 5; n++) {
    const thread = [...realThread, ...Array.from({ length: n ? 1 : 0 }, () => wait(5)).flat()];
    expect(isMergeWaitAfterFailedLand(thread, "PR pulita, in merge queue: attendo il merge")).toBe(true);
  }
  expect(isMergeWaitAfterFailedLand([...realThread, ...wait(5), ...wait(5), ...wait(5)], "attendo il merge")).toBe(true);
});

test("a new delivery or a queued land after the failure lifts the refusal", () => {
  expect(isMergeWaitAfterFailedLand([...realThread, agent("in_progress→review", "status")], "attendo il merge")).toBe(false);
  expect(isMergeWaitAfterFailedLand([...realThread, systemComment("Land accodato: ...", "service")], "attendo il merge")).toBe(false);
});

test("a wait on something else, or without a failed land, is allowed", () => {
  expect(isMergeWaitAfterFailedLand(realThread, "attendo la CI del nodo")).toBe(false);
  expect(isMergeWaitAfterFailedLand([systemComment("Land ok")], "attendo il merge")).toBe(false);
});

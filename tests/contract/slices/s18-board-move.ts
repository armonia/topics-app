/**
 * S18, a card that changes board: it leaves the versions of the old one, with
 * its steps, so no version waits for a card that will never finish there.
 *
 * @covers RUSTSRV-01 KANBAN-VERSIONS-01
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

export function cases(_target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const card = (name: string, extra: () => Record<string, unknown> = () => ({})): Case => later({
    name: `seed card ${name}`, method: "POST", path: () => "/api/boards/contract/tasks", body: () => ({ text: `Card ${name}`, allow_duplicate: true, ...extra() }), match: "shape",
    keep: keep(name, (b) => (b.task ?? b).id),
  });
  const versions = (name: string, board: string): Case => ({
    name, method: "GET", path: `/api/plan/big-cards?projectId=${board}`, match: "value",
  });

  return [
    { name: "nothing starts by itself", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false }, match: "shape" },
    card("moved"),
    card("step", () => ({ parentTaskId: kept.moved })),
    card("stays"),
    later({ name: "a version holds them", method: "PUT", path: () => "/api/plan/big-cards", body: () => ({ projectId: "contract", title: "Next", branches: [{ area: "API", cards: [kept.moved, kept.stays] }] }), match: "value" }),
    later({ name: "move the card to another board", method: "POST", path: () => `/api/boards/contract/tasks/${kept.moved}/move`, body: () => ({ toProjectId: "contract-two" }), match: "shape" }),
    versions("the old version has lost it", "contract"),
    versions("the new board has no version of it", "contract-two"),
  ];
}

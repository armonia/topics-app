/**
 * S15, the Plan's big cards and their forecast: the person's routes
 * (`/api/plan/big-cards`, `/api/plan/forecast`) and the chat's session route.
 *
 * @covers RUSTSRV-01
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

export function cases(_target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const board = "/api/boards/contract";
  const big = "/api/plan/big-cards";
  const mine = `${big}?projectId=contract`;
  const forecast = (title: string) => `/api/plan/forecast?projectId=contract&title=${encodeURIComponent(title)}`;
  const put = (name: string, body: () => object, match: Case["match"] = "value"): Case =>
    later({ name, method: "PUT", path: () => mine, body, match });
  const create = (name: string, text: string): Case => ({ name: `card ${name}`, method: "POST", path: `${board}/tasks`, body: { text, status: "backlog" }, match: "shape", keep: keep(name, (b) => b.id) });
  const session = () => `/api/sessions/${encodeURIComponent(kept.session!)}/big-cards`;

  return [
    { name: "read without a project", method: "GET", path: big, match: "value" },
    { name: "write without a project", method: "PUT", path: big, body: { title: "Launch" }, match: "value" },
    { name: "none yet", method: "GET", path: mine, match: "value" },
    put("no title", () => ({})),
    put("a new one with nothing in it", () => ({ title: "Launch" })),
    put("branches that are not a list", () => ({ title: "Launch", branches: "web" })),
    put("a branch that is not an object", () => ({ title: "Launch", branches: [1] })),
    put("an area that is not a name", () => ({ title: "Launch", branches: [{ area: 3 }] })),
    put("cards that are not ids", () => ({ title: "Launch", branches: [{ area: "Web", cards: [1] }] })),
    create("first", "Landing page"),
    create("second", "Pricing page"),
    put("a card that is not on the board", () => ({ title: "Launch", branches: [{ area: "Web", cards: ["nope-card"] }] })),
    put("open it with two branches", () => ({ title: "Launch", branches: [{ area: "Web", cards: [kept.first] }, { area: null, cards: [kept.second] }] })),
    { name: "read it", method: "GET", path: mine, match: "value" },
    { name: "read it by a title written otherwise", method: "GET", path: `${mine}&title=${encodeURIComponent("  LAUNCH ")}`, match: "value" },
    { name: "forecast without a title", method: "GET", path: "/api/plan/forecast?projectId=contract", match: "value" },
    { name: "forecast of one that is not there", method: "GET", path: forecast("Nothing"), match: "value" },
    { name: "forecast of the open one", method: "GET", path: forecast("launch"), match: "value" },
    later({ name: "close a card", method: "PATCH", path: () => `${board}/tasks/${kept.first}`, headers: { "x-topics-action-origin": "interface" }, body: () => ({ status: "done" }), match: "shape" }),
    { name: "the stored forecast stays until the next pass", method: "GET", path: forecast("Launch"), match: "value" },
    put("a second big card", () => ({ title: "Docs", branches: [{ area: "Web" }] })),
    put("rename into a taken title", () => ({ title: "Docs", newTitle: "launch" })),
    put("rename one that is not there", () => ({ title: "Ghost", newTitle: "Other", branches: [{ area: "Web" }] })),
    put("rename it", () => ({ title: "Launch", newTitle: "Release" })),
    { name: "forecast under the old title", method: "GET", path: forecast("Launch"), match: "value" },
    { name: "forecast under the new title", method: "GET", path: forecast("Release"), match: "value" },
    put("move a card to the branch with no area", () => ({ title: "Release", branches: [{ area: "Web", cards: [] }, { area: null, cards: [kept.first, kept.second] }] })),
    put("remove the branch with no area", () => ({ title: "Release", branches: [{ area: null, remove: true }] })),
    put("remove the last branch", () => ({ title: "Release", branches: [{ area: "Web", remove: true }] })),
    { name: "one left", method: "GET", path: mine, match: "value" },
    { name: "a session that is not there", method: "GET", path: "/api/sessions/topic%3Anobody/big-cards", match: "value" },
    { name: "chat on a project", method: "POST", path: "/api/topics", body: { name: "Plan chat", projectPath: repo }, match: "shape", keep: (b) => { kept.session = b.sessionKey; } },
    later({ name: "the chat reads its big cards", method: "GET", path: session, match: "value" }),
    later({ name: "the chat opens one", method: "PUT", path: session, body: () => ({ title: "From chat", branches: [{ area: "Api" }] }), match: "value" }),
    later({ name: "the chat sends no title", method: "PUT", path: session, body: () => ({}), match: "value" }),
  ];
}

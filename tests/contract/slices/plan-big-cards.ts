/**
 * The big cards of the Plan and their forecast, on the person's door and on the
 * chat's, and the plan as the goal cards of the board read it.
 *
 * The figures of a forecast that move with the clock (hours, dates) are compared
 * by type; the arithmetic is compared number by number in
 * `native/server-system-around/parity_product.test.ts`.
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

export function cases(_target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const bigCards = "/api/plan/big-cards";
  const card = (name: string, extra: Record<string, unknown> = {}): Case => later({
    name: `seed card ${name}`, method: "POST", path: () => "/api/boards/contract/tasks", body: () => ({ text: `Card ${name}`, allow_duplicate: true, ...extra }), match: "shape",
    keep: keep(name, (b) => (b.task ?? b).id),
  });
  const save = (name: string, body: () => Record<string, unknown>): Case =>
    later({ name, method: "PUT", path: () => bigCards, body: () => ({ projectId: "contract", ...body() }), match: "value" });
  const forecast = (name: string, title: string): Case => ({
    name, method: "GET", path: `/api/plan/forecast?projectId=contract&title=${encodeURIComponent(title)}`, match: "value",
    keep: (b) => { if (b.brake) b.brake.hours = typeof b.brake.hours; },
  });
  const chat = (tail = "") => () => `/api/sessions/${encodeURIComponent(kept.session!)}/big-cards${tail}`;

  return [
    { name: "nothing starts by itself", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false }, match: "shape" },
    { name: "big cards of no project", method: "GET", path: bigCards, match: "value" },
    { name: "big cards, none", method: "GET", path: `${bigCards}?projectId=contract`, match: "value" },
    { name: "save a big card of no project", method: "PUT", path: bigCards, body: { title: "Search" }, match: "value" },
    save("save a big card without a title", () => ({})),
    save("a big card needs a branch", () => ({ title: "Search" })),
    save("branches that are not a list", () => ({ title: "Search", branches: "x" })),
    save("a branch that is not an object", () => ({ title: "Search", branches: ["x"] })),
    save("an area that is not a name", () => ({ title: "Search", branches: [{ area: 3 }] })),
    save("cards that are not ids", () => ({ title: "Search", branches: [{ area: "API", cards: [1] }] })),
    save("a card of nowhere", () => ({ title: "Search", branches: [{ area: "API", cards: ["nothing-at-all"] }] })),
    { name: "nothing is left of a refused save", method: "GET", path: "/api/plan?projectId=contract&includeDone=1", match: "value" },

    card("first"),
    card("second"),
    card("third", { status: "todo" }),
    save("create a big card", () => ({ title: "  Search   everywhere ", branches: [{ area: "API", cards: [kept.first, kept.second!.slice(0, 8)] }, { area: null, cards: [kept.third] }] })),
    save("a title is matched whatever its case", () => ({ title: "SEARCH EVERYWHERE", branches: [{ area: "Client" }] })),
    save("a named branch gets exactly its cards", () => ({ title: "search everywhere", branches: [{ area: "api", cards: [kept.first] }] })),
    { name: "one big card by its title", method: "GET", path: `${bigCards}?projectId=contract&title=search%20everywhere`, match: "value" },
    { name: "a big card that is not there", method: "GET", path: `${bigCards}?projectId=contract&title=nothing`, match: "value" },
    { name: "the plan as the goal cards read it", method: "GET", path: "/api/plan?projectId=contract&includeDone=1&view=goals", match: "value" },

    { name: "forecast of nothing", method: "GET", path: "/api/plan/forecast", match: "value" },
    { name: "forecast without a title", method: "GET", path: "/api/plan/forecast?projectId=contract", match: "value" },
    forecast("forecast of a big card that is not there", "nothing"),
    forecast("forecast of a big card", "Search everywhere"),
    forecast("the same forecast, stored", "SEARCH everywhere"),
    { name: "a forecast cannot be written", method: "POST", path: "/api/plan/forecast?projectId=contract&title=x", body: {}, match: "value" },

    { name: "comments without a title", method: "GET", path: "/api/plan/comments?projectId=contract", match: "value" },
    { name: "comments of a version that is not there", method: "GET", path: "/api/plan/comments?projectId=contract&title=nothing", match: "value" },
    { name: "a comment with nothing in it", method: "POST", path: "/api/plan/comments", body: { projectId: "contract", title: "Search everywhere" }, match: "value" },
    { name: "comment on a version", method: "POST", path: "/api/plan/comments", headers: { "x-topics-action-origin": "interface" }, body: { projectId: "contract", title: "SEARCH everywhere", content: "  ship it on friday " }, match: "shape" },
    later({ name: "an unmarked caller signs as an agent", method: "POST", path: () => "/api/plan/comments", body: () => ({ projectId: "contract", title: "Search everywhere", content: "noted", media: [`${_target.dataDir}/uploads/shot.png`, "relative.png"] }), match: "shape" }),
    // Outside the allowed folders: dropped, as on a card. The answer keeps no attachment.
    { name: "an attachment outside the allowed folders", method: "POST", path: "/api/plan/comments", body: { projectId: "contract", title: "Search everywhere", content: "keys", media: ["/etc/passwd"] }, match: "value", keep: (b) => { delete b.id; delete b.createdAt; delete b.author; } },
    { name: "the conversation of the version", method: "GET", path: "/api/plan/comments?projectId=contract&title=search%20everywhere", match: "shape" },
    save("a second big card", () => ({ title: "Billing", branches: [{ area: "API" }] })),
    save("a name already in use", () => ({ title: "Billing", newTitle: "search everywhere" })),
    save("rename what is not there", () => ({ title: "Nothing", newTitle: "Something", branches: [{ area: null, cards: [] }] })),
    save("rename a big card", () => ({ title: "Search everywhere", newTitle: "Find" })),
    forecast("the forecast follows the new name", "Find"),
    forecast("the old name has none", "Search everywhere"),
    save("a card moves to the branch with no area", () => ({ title: "Find", branches: [{ area: null, cards: [kept.third, kept.first] }] })),
    save("drop a branch", () => ({ title: "Find", branches: [{ area: "API", remove: true }] })),
    save("drop every branch", () => ({ title: "Find", branches: [{ area: "Client", remove: true }, { area: null, remove: true }] })),
    { name: "the cards are still on the board", method: "GET", path: "/api/plan?projectId=contract", match: "value" },
    { name: "big cards cannot be deleted by path", method: "DELETE", path: `${bigCards}?projectId=contract`, match: "value" },

    later({ name: "chat on the project", method: "POST", path: () => "/api/topics", body: () => ({ name: "Agent chat", projectPath: repo }), match: "shape", keep: keep("session", (b) => b.sessionKey) }),
    later({ name: "agent creates a card", method: "POST", path: () => `/api/sessions/${encodeURIComponent(kept.session!)}/tasks`, body: () => ({ text: "Agent card" }), match: "shape", keep: keep("agent", (b) => b.id) }),
    later({ name: "big cards of the chat's board, none", method: "GET", path: chat(), match: "value" }),
    later({ name: "agent creates a big card", method: "PUT", path: chat(), body: () => ({ title: "Launch", branches: [{ area: "Docs", cards: [kept.agent!.slice(0, 8)] }] }), match: "value" }),
    later({ name: "agent cannot link a card of another board", method: "PUT", path: chat(), body: () => ({ title: "Launch", branches: [{ area: "Docs", cards: [kept.first] }] }), match: "value" }),
    later({ name: "agent reads one big card", method: "GET", path: chat("?title=launch"), match: "value" }),
    later({ name: "agent sends no body", method: "PUT", path: chat(), match: "value" }),
    later({ name: "agent deletes nothing", method: "DELETE", path: chat(), match: "value" }),
    { name: "big cards of a session that is not there", method: "GET", path: "/api/sessions/nobody/big-cards", match: "value" },
  ];
}

/**
 * Who does each step of a card, "I'll take it" / "give it back", the review ok,
 * the chat's door to all of it, and the pull requests no card carries.
 *
 * Out of reach here: a take that stops a running agent (it needs a live one) and a
 * request signed by the person's key. The Rust side of both is in `server-app`
 * (`wire/tasks_api/owners_tests.rs`), the Bun side in `server/routes/tasks.step-owners.test.ts`.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** The request is recorded from `split`, the fetch uses the string: a short id is not always told from a number. */
function shownAs(real: string, shown: string): string {
  return { toString: () => real, split: (separator: string) => shown.split(separator) } as unknown as string;
}

export function cases(target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  /** What no route can put there: a delivered commit, and what the reconciler found on GitHub. */
  const seed = (sql: string, ...values: string[]): void => {
    const db = new Database(join(target.dataDir, "topics.db"));
    try { db.run("PRAGMA busy_timeout = 5000"); db.run(sql, values); } finally { db.close(); }
  };
  const person = { "x-topics-action-origin": "interface" };
  const agent = { ...person, authorization: "Bearer somebody" };
  const pick = (from: any, ...fields: string[]) => Object.fromEntries(fields.map((f) => [f, from?.[f]]));
  /** Rewrites the parsed body in place: what is compared is what is left here. */
  const only = (project: (body: any) => unknown) => (body: any) => {
    const next = project(body);
    for (const key of Object.keys(body)) delete body[key];
    Object.assign(body, next);
  };
  /** The card as the gesture left it. The status line of a move carries no figure of its own. */
  const owned = only((b) => (b.error ? { ...b } : pick(b, "text", "status", "dispatchState", "autoMergeIntent", "ownership")));
  const thread = only((b) => ({ ...pick(b.task, "status", "ownership"), notes: b.comments.filter((c: any) => c.kind !== "status").map((c: any) => pick(c, "author", "kind", "content")) }));

  const board = "/api/boards/contract";
  const card = (name: string, extra: Record<string, unknown> = {}): Case => later({
    name: `seed card ${name}`, method: "POST", path: () => `${board}/tasks`, body: () => ({ text: `Card ${name}`, allow_duplicate: true, ...extra }), match: "shape",
    keep: keep(name, (b) => (b.task ?? b).id),
  });
  const on = (name: string, tail: string) => () => `${board}/tasks/${kept[name]}${tail}`;
  const step = (name: string, card: string, body: unknown, headers: Record<string, string> = person): Case =>
    later({ name, method: "PUT", path: on(card, "/step-owners"), body: () => body, headers, match: "value", keep: owned });
  const press = (name: string, card: string, door: string, headers: Record<string, string> = person): Case =>
    later({ name, method: "POST", path: on(card, `/${door}`), headers, match: "value", keep: owned });
  const read = (name: string, card: string): Case => later({ name, method: "GET", path: on(card, ""), match: "value", keep: thread });
  const chat = (tail: string) => () => `/api/sessions/${encodeURIComponent(kept.session!)}${tail}`;
  const hand = (name: string, card: string, body: unknown): Case =>
    later({ name, method: "POST", path: () => chat(`/tasks/${kept[card] ?? card}/person`)(), body: () => body, match: "value", keep: owned });

  return [
    { name: "nothing starts by itself", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false }, match: "shape" },

    { name: "board choices, none", method: "GET", path: `${board}/step-owners`, match: "value" },
    { name: "board choice by nobody", method: "PUT", path: `${board}/step-owners`, body: { step: "review", owner: "person" }, match: "value" },
    { name: "board choice by an agent", method: "PUT", path: `${board}/step-owners`, body: { step: "review", owner: "person" }, headers: agent, match: "value" },
    { name: "board choice of an unknown step", method: "PUT", path: `${board}/step-owners`, body: { step: "lunch", owner: "ai" }, headers: person, match: "value" },
    { name: "board choice without an owner", method: "PUT", path: `${board}/step-owners`, body: { step: "review" }, headers: person, match: "value" },
    { name: "board choice with no body", method: "PUT", path: `${board}/step-owners`, headers: person, match: "value" },
    { name: "the board gives the review to a person", method: "PUT", path: `${board}/step-owners`, body: { step: "review", owner: "person" }, headers: person, match: "value" },
    { name: "approval by the AI is the merge switch", method: "PUT", path: `${board}/step-owners`, body: { step: "approval", owner: "ai" }, headers: person, match: "value" },
    { name: "approval by the AI that then asks", method: "PUT", path: `${board}/step-owners`, body: { step: "approval", owner: "ai_ask" }, headers: person, match: "value" },
    { name: "the board takes its review choice away", method: "PUT", path: `${board}/step-owners`, body: { step: "review", owner: null }, headers: person, match: "value" },
    { name: "approval back to a person", method: "PUT", path: `${board}/step-owners`, body: { step: "approval", owner: "person" }, headers: person, match: "value" },
    { name: "board choices after all that", method: "GET", path: `${board}/step-owners`, match: "value" },
    { name: "board choices cannot be deleted", method: "DELETE", path: `${board}/step-owners`, match: "value" },

    card("plain"),
    step("a person takes one step", "plain", { step: "work", owner: "person" }),
    step("the same choice again changes nothing", "plain", { step: "work", owner: "person" }),
    step("a step given to the AI by an agent", "plain", { step: "work", owner: "ai" }, agent),
    step("a step given to the AI by nobody", "plain", { step: "work", owner: "ai" }, {}),
    step("a step given back to the AI", "plain", { step: "work", owner: "ai" }),
    step("a step that follows the board again", "plain", { step: "work", owner: null }),
    step("approval of a card by the AI that then asks", "plain", { step: "approval", owner: "ai_ask" }),
    step("approval of a card by a person", "plain", { step: "approval", owner: "person" }),
    step("conflicts of a card to the AI that then asks", "plain", { step: "conflict", owner: "ai_ask" }),
    step("an unknown owner of a step", "plain", { step: "work", owner: "boss" }),
    read("card after its choices", "plain"),
    { name: "a step of a card that is not there", method: "PUT", path: `${board}/tasks/nothing/step-owners`, body: { step: "work", owner: "person" }, headers: person, match: "value" },
    later({ name: "the choices of a card are read on the card", method: "GET", path: on("plain", "/step-owners"), match: "value" }),

    card("taken"),
    press("taking a card by nobody", "taken", "take", {}),
    press("taking a card by an agent", "taken", "take", agent),
    press("giving back a card nobody took", "taken", "give-back"),
    press("take a card", "taken", "take"),
    press("take it again", "taken", "take"),
    read("card after the take", "taken"),
    later({ name: "a person writes on their card", method: "POST", path: on("taken", "/comments"), body: () => ({ content: "Half of it is done." }), headers: person, match: "shape" }),
    press("giving back by an agent", "taken", "give-back", agent),
    press("give the card back", "taken", "give-back"),
    read("card after the give-back", "taken"),
    { name: "take a card that is not there", method: "POST", path: `${board}/tasks/nothing/take`, headers: person, match: "value" },
    later({ name: "take is only a POST", method: "GET", path: on("taken", "/take"), match: "value" }),

    card("closed"),
    later({ name: "close a card", method: "PATCH", path: on("closed", ""), body: () => ({ status: "done" }), headers: person, match: "shape" }),
    press("take a closed card", "closed", "take"),

    card("delivered"),
    press("clear a review that is not there", "delivered", "review-ok"),
    later({ name: "move the card to review", method: "PATCH", path: on("delivered", ""), body: () => ({ status: "review" }), headers: person, match: "shape" }),
    press("clear a review with no delivered commit", "delivered", "review-ok"),
    press("clear a review by an agent", "delivered", "review-ok", agent),
    later({
      name: "clear the review of a delivered commit", method: "POST", headers: person, match: "value", keep: owned,
      path: () => { seed("UPDATE tasks SET delivery_commit = ? WHERE id = ?", COMMIT, kept.delivered!); return on("delivered", "/review-ok")(); },
    }),

    later({ name: "chat on the project", method: "POST", path: () => "/api/topics", body: () => ({ name: "Agent chat", projectPath: repo }), match: "shape", keep: keep("session", (b) => b.sessionKey) }),
    later({ name: "agent creates a card", method: "POST", path: chat("/tasks"), body: () => ({ text: "Agent card" }), match: "shape", keep: keep("agent", (b) => b.id) }),
    hand("hand a card without the words", "agent", {}),
    hand("hand a card with empty words", "agent", { quote: "  " }),
    hand("a chat gives nothing to the AI", "agent", { quote: "you do it", owner: "ai" }),
    hand("hand an unknown step", "agent", { quote: "mine", step: "lunch" }),
    hand("hand a card that is not there", "nothing", { quote: "mine" }),
    hand("hand one step", "agent", { quote: "I will review it", step: "review" }),
    hand("hand the whole card", "agent", { quote: "this one is mine" }),
    later({ name: "hand by the short id", method: "POST", path: () => shownAs(chat(`/tasks/${kept.agent!.slice(0, 8)}/person`)(), chat("/tasks/<short>/person")()), body: () => ({ quote: "said again" }), match: "value", keep: owned }),
    later({ name: "agent reads the handed card", method: "GET", path: () => chat(`/tasks/${kept.agent}`)(), match: "value", keep: thread }),
    { name: "hand from a session that is not there", method: "POST", path: "/api/sessions/nobody/tasks/x/person", body: { quote: "mine" }, match: "value" },

    { name: "pull requests to merge, none", method: "GET", path: "/api/all-boards/to-merge", match: "value" },
    {
      name: "pull requests to merge", method: "GET", match: "value",
      get path() {
        seed("INSERT OR REPLACE INTO reconciler_pulls (project_id, number, title, url, owner, next_step, since) VALUES ('contract', 7, 'Second', 'https://example.com/7', 'somebody', 'review', 2000), ('other', 9, 'First', 'https://example.com/9', '?', 'merge', 1000)");
        return "/api/all-boards/to-merge";
      },
    } as Case,
    { name: "pull requests to merge cannot be written", method: "POST", path: "/api/all-boards/to-merge", body: {}, match: "value" },

    // KANBAN-OWNER-ARCHIVE-01: an agent's archive of a card the owner asked for must quote their words, or 409 before any effect.
    {
      name: "seed the card the owner asked for", method: "GET", match: "value",
      get path() {
        seed("INSERT OR IGNORE INTO tasks (id, project_id, text, status, created_by, created_at, updated_at) VALUES ('owner-asked', 'contract', 'Attiva il banner di benvenuto sulla pagina home', 'todo', 'human', '2026-12-20T10:00:00.000Z', '2026-12-20T10:00:00.000Z')");
        return `${board}/tasks/owner-asked`;
      },
    } as Case,
    later({ name: "an agent archives it with a note quoting nothing of the owner: 409", method: "DELETE", path: () => `${board}/tasks/owner-asked`, body: () => ({ note: "tab superata" }), match: "value" }),
  ];
}

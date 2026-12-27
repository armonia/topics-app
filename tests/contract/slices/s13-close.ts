/**
 * Can a chat be closed, and what does it wait for (CHAT-CLOSE-02):
 * closeStateRouter. The verdicts themselves are held by
 * `server/close-state/service.test.ts` and, in Rust, by
 * `native/server-app/src/wire/chat_around/close_state_tests.rs`.
 *
 * @covers RUSTSRV-01, CHAT-CLOSE-02
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const NOBODY = "00000000-0000-4000-8000-000000000000";

export function cases(_target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const at = (name: string, method: string, path: string | (() => string), body?: unknown, spec: Partial<Pick<Case, "match" | "keep">> = {}): Case =>
    later({
      name, method, match: spec.match ?? "value", keep: spec.keep,
      path: typeof path === "string" ? () => path : path,
      body: () => (typeof body === "function" ? (body as () => unknown)() : body),
    });
  const id = (name: string) => kept[name]!;
  const topic = (name: string): Case =>
    at(`a chat: ${name}`, "POST", "/api/topics", { name: `Close ${name}` }, {
      match: "keys", keep: (b) => { keep(name, (t) => t.id)(b); keep(`${name}Key`, (t) => t.sessionKey)(b); },
    });
  const says = (name: string, content: string): Case => at(`${name} says: ${content}`, "POST", () => `/api/topics/${id(name)}/system-message`, { content }, { match: "keys" });
  const declare = (name: string, label: string, body: unknown): Case => at(`${name} declares ${label}`, "PUT", () => `/api/sessions/${encodeURIComponent(id(`${name}Key`))}/close-state`, body);
  const waiting = (...waits: unknown[]) => ({ state: "waiting", reason: "the merge", waits });
  const handoff = (from: string, rest = "") => () => `/api/topics/${id(from)}/close-handoff${rest}`;
  const card = { kind: "card", task_id: "" };
  const pull = { kind: "pr", repo: "Acme/widgets", number: 12 };

  return [
    at("no chat, no state", "GET", "/api/close-states"),
    topic("one"),
    at("a chat with no words has no state", "GET", "/api/close-states"),
    says("one", "It listens on 3001."),
    at("a chat that said nothing about closing", "GET", "/api/close-states"),

    declare("one", "that it can be closed", { state: "closable", reason: "All done." }),
    declare("one", "a pull request", waiting({ ...pull, note: "  the  second one " })),
    declare("one", "a person and a moment", waiting({ kind: "person", who: "the client", note: "approves" }, { kind: "time", at: "2099-03-01T18:00:00+02:00" })),
    at("the states after the declaration", "GET", "/api/close-states"),
    declare("one", "a number written as text", waiting({ ...pull, number: "7" })),

    declare("one", "nothing", {}),
    declare("one", "a body that is not one", "not json"),
    declare("one", "another state", { state: "done" }),
    declare("one", "closable with waits", { state: "closable", waits: [pull] }),
    declare("one", "waiting for nothing", { state: "waiting", waits: [] }),
    declare("one", "too many waits", waiting(...Array.from({ length: 11 }, () => pull))),
    declare("one", "a wait with no kind", waiting({})),
    declare("one", "a wait that is null", waiting(null)),
    declare("one", "a kind the server reads by itself", waiting({ kind: "goal" })),
    declare("one", "a repository with three parts", waiting({ ...pull, repo: "a/b/c" })),
    declare("one", "a pull request number that is not whole", waiting({ ...pull, number: 1.5 })),
    declare("one", "a card nobody has", waiting({ kind: "card", task_id: NOBODY })),
    declare("one", "nobody in particular", waiting({ kind: "person", who: "  " })),
    declare("one", "a moment already past", waiting({ kind: "time", at: "2020-01-01T00:00:00Z" })),
    declare("one", "a moment that is not one", waiting({ kind: "time", at: "soon" })),
    at("a declaration for no chat", "PUT", "/api/sessions/topic%3Anobody/close-state", { state: "closable" }),
    at("a declaration read with GET", "GET", "/api/sessions/topic%3Anobody/close-state"),

    // Two chats that wait for the same card: the one that opened nothing can hand it over.
    topic("two"),
    says("two", "Opened."),
    at("a card", "POST", "/api/boards/contract/tasks", { text: "Contract card" }, { match: "keys", keep: keep("card", (b) => (b.task ?? b).id) }),
    at("one waits for the card", "PUT", () => `/api/sessions/${encodeURIComponent(id("oneKey"))}/close-state`, () => waiting({ ...card, task_id: id("card") }, pull)),
    at("two waits for the card, by its short id", "PUT", () => `/api/sessions/${encodeURIComponent(id("twoKey"))}/close-state`, () => waiting({ ...card, task_id: id("card").slice(0, 8) }, pull)),
    at("hand over with no receiver", "POST", handoff("one"), {}),
    at("hand over to a chat that is not there", "POST", handoff("one"), { toTopicId: NOBODY }),
    at("hand over to itself", "POST", handoff("one"), () => ({ toTopicId: id("one") })),
    at("hand over", "POST", handoff("one"), () => ({ toTopicId: id("two") }), { keep: keep("handoff", (b) => b.handoffId) }),
    at("the card after the hand-over", "GET", () => `/api/boards/contract/tasks/${id("card")}`, undefined, { match: "shape" }),
    at("undo from the other chat", "DELETE", () => handoff("two", `/${id("handoff")}`)()),
    at("undo", "DELETE", () => handoff("one", `/${id("handoff")}`)()),
    at("undo it again", "DELETE", () => handoff("one", `/${id("handoff")}`)()),
    at("undo nothing", "DELETE", handoff("one", `/${NOBODY}`)),
    at("undo of no chat", "DELETE", `/api/topics/${NOBODY}/close-handoff/${NOBODY}`),

    at("archive one", "DELETE", () => `/api/topics/${id("one")}`, { archived: true }, { match: "keys" }),
    declare("one", "after its archive", { state: "closable" }),
    at("hand over from an archived chat", "POST", handoff("one"), () => ({ toTopicId: id("two") })),
  ];
}

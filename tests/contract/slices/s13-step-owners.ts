/**
 * S13, who does each step of a card: the board's step-owner routes, "I'll take
 * it", "give it back", the review ok, and the chat's hand-over.
 *
 * Not covered: the good answer of `review-ok`, which needs a delivered commit of
 * a dispatched card.
 *
 * @covers KANBAN-RECON-03, KANBAN-RECON-04, RUSTSRV-01
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

export function cases(_target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const board = "/api/boards/contract";
  const person = { "x-topics-action-origin": "interface" };
  const onCard = (rest = "") => () => `${board}/tasks/${kept.card}${rest}`;
  /** Who does what on the card, without the clock. */
  const ownership = (b: any) => {
    const o = (b.task ?? b.card ?? b).ownership ?? null;
    const card = b.task ?? b.card ?? b;
    b.seen = {
      status: card.status,
      ownership: o && { ...o, hold: o.hold && { by: o.hold.by, quote: o.hold.quote }, changed: Object.keys(o.changed ?? {}).sort() },
    };
    for (const key of Object.keys(b)) if (key !== "seen") delete b[key];
  };
  const card = (name: string): Case => later({ name, method: "GET", path: onCard(), match: "value", keep: ownership });
  const sessionPath = (rest: string) => () => `/api/sessions/${encodeURIComponent(kept.session!)}${rest}`;
  const hand = (name: string, body: object): Case => later({ name, method: "POST", path: () => sessionPath(`/tasks/${kept.agent}/person`)(), body: () => body, match: "shape" });

  return [
    { name: "create a card", method: "POST", path: `${board}/tasks`, body: { text: "Owners", status: "backlog" }, match: "shape", keep: keep("card", (b) => b.id) },
    { name: "board choices, none", method: "GET", path: `${board}/step-owners`, match: "value" },
    { name: "board choice without the interface", method: "PUT", path: `${board}/step-owners`, body: { step: "review", owner: "person" }, match: "value" },
    { name: "board choice with a bad step", method: "PUT", path: `${board}/step-owners`, headers: person, body: { step: "nope", owner: "person" }, match: "value" },
    { name: "board choice without an owner", method: "PUT", path: `${board}/step-owners`, headers: person, body: { step: "review" }, match: "value" },
    { name: "review to the person on the board", method: "PUT", path: `${board}/step-owners`, headers: person, body: { step: "review", owner: "person" }, match: "value" },
    { name: "approval to the AI is the merge switch", method: "PUT", path: `${board}/step-owners`, headers: person, body: { step: "approval", owner: "ai" }, match: "value" },
    { name: "approval to ask", method: "PUT", path: `${board}/step-owners`, headers: person, body: { step: "approval", owner: "ai_ask" }, match: "value" },
    { name: "board choices after", method: "GET", path: `${board}/step-owners`, match: "value" },
    { name: "review back to nobody", method: "PUT", path: `${board}/step-owners`, headers: person, body: { step: "review", owner: null }, match: "value" },
    card("card that follows the board"),
    later({ name: "a step of the card without the interface", method: "PUT", path: onCard("/step-owners"), body: () => ({ step: "work", owner: "ai" }), match: "value" }),
    later({ name: "a step of the card with a bad owner", method: "PUT", path: onCard("/step-owners"), headers: person, body: () => ({ step: "work", owner: "robot" }), match: "value" }),
    later({ name: "conflict of the card to ask", method: "PUT", path: onCard("/step-owners"), headers: person, body: () => ({ step: "conflict", owner: "ai_ask" }), match: "shape" }),
    card("card with its own choice"),
    { name: "a step of a card that is not there", method: "PUT", path: `${board}/tasks/nope/step-owners`, headers: person, body: { step: "work", owner: "person" }, match: "value" },
    later({ name: "take without the interface", method: "POST", path: onCard("/take"), match: "value" }),
    later({ name: "give back a card nobody took", method: "POST", path: onCard("/give-back"), headers: person, match: "value" }),
    later({ name: "take the card", method: "POST", path: onCard("/take"), headers: person, match: "shape" }),
    card("card taken"),
    later({ name: "give it back", method: "POST", path: onCard("/give-back"), headers: person, match: "shape" }),
    card("card given back"),
    later({ name: "review ok with nothing delivered", method: "POST", path: onCard("/review-ok"), headers: person, match: "value" }),
    { name: "a chat that is not a session", method: "POST", path: "/api/sessions/topic%3Anobody/tasks/nope/person", body: { quote: "mine" }, match: "value" },
    { name: "chat on a project", method: "POST", path: "/api/topics", body: { name: "Owners chat", projectPath: repo }, match: "shape", keep: (b) => { kept.session = b.sessionKey; } },
    later({ name: "agent creates a card", method: "POST", path: sessionPath("/tasks"), body: () => ({ text: "Agent card" }), match: "shape", keep: keep("agent", (b) => b.id) }),
    hand("hand over without the sentence", {}),
    hand("hand back to the AI from the chat", { quote: "you do it", owner: "ai" }),
    hand("hand over a step that is not one", { quote: "mine", step: "nope" }),
    hand("hand over one step", { quote: "I review it myself", step: "review" }),
    later({ name: "card with the step handed over", method: "GET", path: () => `${sessionPath(`/tasks/${kept.agent}`)()}`, match: "value", keep: ownership }),
    hand("hand over the whole card", { quote: "  this one is mine  " }),
    later({ name: "card handed over", method: "GET", path: () => `${sessionPath(`/tasks/${kept.agent}`)()}`, match: "value", keep: ownership }),
    later({ name: "close the card", method: "PATCH", path: onCard(), headers: person, body: () => ({ status: "done" }), match: "shape" }),
    later({ name: "take a closed card", method: "POST", path: onCard("/take"), headers: person, match: "value" }),
  ];
}

/**
 * S14, the close verdict of a chat: what the list says of chats that wrote, asked
 * or declared something, every refusal of a declaration, and the hand-over of a
 * chat's waits to the chat that already follows them.
 *
 * @covers CHAT-CLOSE-02, RUSTSRV-01
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

const WHEN = "2026-01-01T10:00:00.000Z";
/** Last words that look like an end, one per rule of the reading. */
const SAYINGS: Record<string, string> = {
  bold: "Delivered. **You can close this**!",
  wrapped: "All done, you can\n  close this.",
  quoted: 'The rule says "you can close this".',
  fenced: "```\nyou can close this\n```",
  conditional: "If the build passes, you can close this.",
  denied: "Do not close. You can close this.",
  questioned: "You can close this. Anything else?",
  choosing: "Da decidere: the colour. Puoi chiuderla.",
  linked: "see [x](https://y/?q) you can close this\nmore",
  trailing: "you can close this, then",
};
const CHATS = ["done", "asks", "quiet", "waits", "follows", ...Object.keys(SAYINGS)];

export function cases(_target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const name = (chat: string) => `Close ${chat}`;
  /** The ids of this run, put back as the names they were kept under. */
  const named = (value: unknown) => {
    let text = JSON.stringify(value ?? null);
    for (const [key, id] of Object.entries(kept)) if (id) text = text.split(String(id)).join(`<${key}>`);
    return JSON.parse(text);
  };
  const only = (b: any) => {
    b.seen = named(Object.fromEntries(CHATS.map((chat) => [chat, b.states?.[kept[chat]!] ?? null])));
    delete b.states;
  };
  const answered = (b: any) => {
    b.seen = named({ ...b });
    for (const key of Object.keys(b)) if (key !== "seen") delete b[key];
  };
  const list = (label: string): Case => ({ name: label, method: "GET", path: "/api/close-states", match: "value", keep: only });
  const declare = (label: string, chat: string, body: () => object): Case =>
    later({ name: label, method: "PUT", path: () => `/api/sessions/${encodeURIComponent(kept[`${chat}Key`]!)}/close-state`, body, match: "value", keep: answered });
  const chat = (which: string): Case => ({
    name: `chat that ${which}`, method: "POST", path: "/api/topics", body: { name: name(which), projectPath: repo }, match: "shape",
    keep: (b) => { kept[which] = b.id; kept[`${which}Key`] = b.sessionKey; },
  });
  const say = (which: string, order: number, role: string, content: string): Case =>
    later({ name: `seed ${which} ${order}`, method: "POST", path: () => "/api/test/seed-message", body: () => ({ id: `close-${which}-${order}`, sessionKey: kept[`${which}Key`], role, content, sortOrder: order, timestamp: WHEN }), match: "shape" });
  const pr = { kind: "pr", repo: "acme/widgets", number: 12, note: "the fix" };
  const handTo = (label: string, from: string, to: () => unknown): Case =>
    later({ name: label, method: "POST", path: () => `/api/topics/${kept[from]}/close-handoff`, body: () => ({ toTopicId: to() }), match: "value", keep: (b) => { if (b.handoffId) { kept.handoff = b.handoffId; b.handoffId = "<handoff>"; } } });
  const undo = (label: string, id: () => unknown): Case =>
    later({ name: label, method: "DELETE", path: () => `/api/topics/${kept.waits}/close-handoff/${id()}`, match: "value" });

  return [
    ...CHATS.map(chat),
    say("done", 0, "user", "Please finish."),
    say("done", 1, "assistant", "All merged. You can close this."),
    say("asks", 0, "user", "Which one?"),
    say("asks", 1, "assistant", "Do you want the first or the second?"),
    say("quiet", 0, "user", "Look into it."),
    say("waits", 0, "user", "Ship it."),
    say("waits", 1, "assistant", "Do not close: acme/widgets#12"),
    say("follows", 0, "user", "Watch the pull request."),
    say("follows", 1, "assistant", "Do not close: acme/widgets#12"),
    ...Object.entries(SAYINGS).map(([which, words]) => say(which, 1, "assistant", words)),
    list("what each chat says"),

    declare("a state that is not one", "quiet", () => ({ state: "open" })),
    declare("closable with waits", "quiet", () => ({ state: "closable", waits: [pr] })),
    declare("waiting for nothing", "quiet", () => ({ state: "waiting" })),
    declare("too many waits", "quiet", () => ({ state: "waiting", waits: Array(11).fill(pr) })),
    declare("a pull request without a number", "quiet", () => ({ state: "waiting", waits: [{ kind: "pr", repo: "acme/widgets" }] })),
    declare("a card that is not there", "quiet", () => ({ state: "waiting", waits: [{ kind: "card", task_id: "nope" }] })),
    declare("a person without a name", "quiet", () => ({ state: "waiting", waits: [{ kind: "person" }] })),
    declare("a time in the past", "quiet", () => ({ state: "waiting", waits: [{ kind: "time", at: WHEN }] })),
    declare("a kind that is not one", "quiet", () => ({ state: "waiting", waits: [{ kind: "weather" }] })),
    { name: "a session that is not there", method: "PUT", path: "/api/sessions/topic%3Anobody/close-state", body: { state: "closable" }, match: "value" },

    { name: "create a card", method: "POST", path: "/api/boards/contract/tasks", body: { text: "  The   card waited for  ", status: "backlog" }, match: "shape", keep: keep("card", (b) => b.id) },
    declare("waiting for a card, a person and a time", "quiet", () => ({
      state: "waiting", reason: "  three   things ",
      waits: [{ kind: "card", task_id: kept.card }, { kind: "person", who: "The reviewer", note: "a look" }, { kind: "time", at: "2099-01-02T03:04:05Z" }],
    })),
    list("with what was declared"),
    declare("closable after all", "quiet", () => ({ state: "closable", reason: "nothing left" })),
    declare("closable with a question still open", "asks", () => ({ state: "closable" })),
    list("after closable"),

    handTo("hand over without a chat", "waits", () => ""),
    handTo("hand over to a chat that is not there", "waits", () => "nope"),
    handTo("hand over to a chat that does not follow it", "waits", () => kept.done),
    handTo("hand over to a chat that only said it", "waits", () => kept.follows),
    declare("the pull request, declared", "waits", () => ({ state: "waiting", waits: [pr] })),
    declare("the same pull request, followed", "follows", () => ({ state: "waiting", waits: [pr] })),
    list("with a chat that follows the same pull request"),
    handTo("hand over to the chat that follows it", "waits", () => kept.follows),
    list("handed over"),
    undo("undo a hand-over that is not there", () => "nope"),
    undo("undo the hand-over", () => kept.handoff),
    undo("undo it again", () => kept.handoff),
    list("after the hand-over came back"),
  ];
}

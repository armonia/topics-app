/**
 * An agent's question on its card: the chat of a card asks, the question shows
 * in the card's thread with its buttons, and the answer given there (or in the
 * chat) reaches the agent. No agent runs: the legs of the ask are posted as the
 * MCP bridge posts them.
 *
 * One line is not Bun's: an answer given in the chat closes the question on the
 * card too, and the thread says so (OUTBOUND-03). It was added to the recorded
 * answers by hand, where the chat answers and nowhere else.
 *
 * @covers RUSTSRV-01 ASK-03
 */
import { memory, type Case } from "../cases";
import type { Target } from "../target";

type Body = any;

const only = (pick: (body: Body) => Record<string, unknown>) => (body: Body): void => {
  const picked = pick(body);
  for (const key of Object.keys(body)) delete body[key];
  Object.assign(body, picked);
};
const fields = (row: Body, names: string[]) => Object.fromEntries(names.map((name) => [name, row?.[name]]));
/** The app's mark on what the person does by hand. */
const PERSON = { "x-topics-action-origin": "interface" };

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const post = (name: string, path: () => string, body: () => unknown, extra: Pick<Partial<Case>, "keep" | "headers" | "match"> = {}): Case =>
    later({ name, method: "POST", path, body, match: "value", ...extra });

  const session = () => `/api/sessions/${encodeURIComponent(kept.session!)}`;
  const question = (text: string, extra: Record<string, unknown> = {}) =>
    ({ question: text, class: "decision", options: [{ label: "Yes" }, { label: "No" }], ...extra });
  const ask = (name: string, q: () => Record<string, unknown>, legMs = 100): Case =>
    post(name, () => `${session()}/ask-user`, () => ({ questions: [q()], legMs }));
  /** A comment written on the card; `answerTo` is the question whose button was pressed. */
  const reply = (name: string, content: string, answerTo?: string): Case =>
    post(name, () => `/api/boards/contract/tasks/${kept.card}/comments`, () => ({ content, ...(answerTo ? { answerTo: kept[answerTo] } : {}) }), {
      headers: PERSON,
      keep: only((b) => fields(b, ["delivery", "author", "content"])),
    });
  /** The card and its thread as the board reads them; `as` keeps the last question's id. */
  const card = (name: string, as?: string): Case =>
    later({
      name, method: "GET", path: () => `/api/boards/contract/tasks/${kept.card}`, match: "value",
      keep: (body: Body) => {
        const comments: Body[] = body.comments ?? body.task?.comments ?? [];
        const asked = comments.filter((c) => c.author === "agent" && c.content.includes("```question")).at(-1);
        if (as && asked) kept[as] = asked.id;
        only((b) => ({
          task: fields(b.task ?? b, ["status", "dispatchState"]),
          comments: comments.map((c) => ({ ...fields(c, ["author", "content", "questionOptions", "quiet"]), media: c.media?.length ?? 0 })),
        }))(body);
      },
    });
  const status = (to: string): Case =>
    later({
      name: `the card goes to ${to}`, method: "PATCH", path: () => `/api/boards/contract/tasks/${kept.card}`, body: () => ({ status: to }),
      headers: PERSON, match: "value", keep: only((b) => fields(b.task ?? b, ["status"])),
    });
  /** The person answers in the chat while the next leg is waiting. */
  const answerInChatSoon = (text: string) => {
    const body = { sessionKey: kept.session, toolCallId: "contract-card-ask", response: { kind: "questions", answers: { [text]: "from the chat" } } };
    const script = `await Bun.sleep(1500); await fetch(process.argv[1] + "/api/chat/tool-response", { method: "POST", headers: { "content-type": "application/json" }, body: process.argv[2] });`;
    Bun.spawn([process.execPath, "-e", script, target.base, JSON.stringify(body)], { stdout: "ignore", stderr: "ignore" }).unref();
  };

  return [
    post("hold the dispatch reconcile", () => "/api/test/dispatch-hold", () => ({ ms: 600_000 })),
    later({ name: "board without auto dispatch", method: "PATCH", path: () => "/api/boards/contract/settings", body: () => ({ autoDispatch: false, maxAgents: 1 }), match: "keys" }),
    post("a chat for the card", () => "/api/topics", () => ({ name: "Contract asker" }), { match: "keys", keep: keep("topic", (b) => b.id) }),
    later({ name: "session of the chat", method: "GET", path: () => `/api/topics/${kept.topic}`, match: "keys", keep: keep("session", (b) => b.topic.sessionKey) }),
    post("the card", () => "/api/boards/contract/tasks", () => ({ text: "Contract card that asks", description: "Described." }), { match: "keys", keep: keep("card", (b) => (b.task ?? b).id) }),
    post("the chat works on the card", () => `/api/test/tasks/${kept.card}/bind-topic`, () => ({ topicId: kept.topic, dispatchState: "working" }), { match: "keys" }),

    ask("the agent asks, first leg", () => question("Which one do you want now?")),
    card("the question is in the thread", "first"),
    ask("the second leg writes nothing", () => question("Which one do you want now?")),
    ask("another question of the same chat waits its turn", () => question("And which one comes after that?")),
    card("still one question"),
    reply("the person presses a button on the card", "Yes", "first"),
    ask("the next leg has the answer of the card", () => question("Which one do you want now?")),
    card("after the answer"),
    reply("the same button pressed again", "No", "first"),
    card("after the second press"),

    later({
      name: "upload a picture", method: "POST", path: () => "/api/upload", match: "keys",
      form: () => {
        const data = new FormData();
        const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==", "base64");
        data.append("file", new File([png], "shot.png", { type: "image/png" }));
        return data;
      },
      keep: keep("picture", (b) => b.path),
    }),
    // Attachments: a picture the media route serves is attached, another path is not.
    ask("a question with pictures", () => question("Which picture do you like more?", { images: [kept.picture, "/etc/hostname"] })),
    card("the question with its picture", "pictured"),
    reply("a written answer, no button", "The first"),
    ask("the next leg has the written answer", () => question("Which picture do you like more?")),

    post("a row with the question in the chat", () => `/api/test/topics/${kept.topic}/session-row`, () => ({
      role: "assistant", content: "",
      toolCalls: [{ id: "contract-card-ask", name: "mcp__topics__ask_user_question", args: { questions: [question("From where do I start it?")] }, status: "waiting_for_input" }],
    }), { match: "keys" }),
    later({
      name: "the leg that gets the chat's answer", method: "POST", path: () => `${session()}/ask-user`,
      body: () => { answerInChatSoon("From where do I start it?"); return { questions: [question("From where do I start it?")], legMs: 20_000 }; },
      match: "value",
    }),
    card("the question answered in the chat", "chatted"),
    reply("the button of a question answered in the chat", "No", "chatted"),
    card("after the dead button"),

    status("review"),
    ask("a question from a card in review", () => question("Do I ship the page this evening?")),
    card("the question on the card in review", "reviewed"),
    reply("answered on the card in review", "Yes", "reviewed"),
    ask("the next leg has the answer given in review", () => question("Do I ship the page this evening?")),
    card("the card in review after the answer"),

    status("done"),
    ask("a question from a closed card", () => question("Do you want one more now?")),
    card("the closed card after the question", "closed"),
    reply("answered on the closed card", "Yes", "closed"),
    ask("the next leg of the closed card", () => question("Do you want one more now?")),
    card("the closed card after the answer"),
  ];
}

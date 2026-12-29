/**
 * S18, «delete forever» of a chat: what the confirmation says, the files it lists,
 * every refusal, the removal, and what a deleted chat answers afterwards.
 *
 * NOT covered here: the signature of a registered person key and a piece that will
 * not go (`server/routes/delete-chat.test.ts` and the tests of the Rust routes), and
 * the frame every window gets (`../delete-chat-frame.test.ts`).
 *
 * @covers CHAT-DELETE-01, RUSTSRV-01
 */
import type { Target } from "../target";
import { memory, type Case } from "../cases";

type Headers = Record<string, string>;

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const person: Headers = { origin: target.base, "x-topics-action-origin": "interface" };
  const deletion = () => `/api/topics/${kept.gone}/deletion`;

  const chat = (key: string): Case => ({
    name: `create ${key}`, method: "POST", path: "/api/topics", body: { name: `Chat ${key}` }, match: "shape",
    keep: (b) => { keep(key, () => b.id)(b); keep(`${key}Session`, () => b.sessionKey)(b); },
  });
  const attach = (key: string, file: string): Case => ({
    name: `upload ${file}`, method: "POST", path: "/api/upload", match: "value", keep: keep(key, (b) => b.path),
    form: () => {
      const form = new FormData();
      form.append("file", new File(["contract"], file, { type: "text/plain" }));
      return form;
    },
  });
  const says = (name: string, key: string, body: () => unknown): Case =>
    later({ name, method: "POST", path: () => `/api/test/topics/${kept[key]}/session-row`, body, match: "shape" });
  const survey = (name: string, headers = person): Case => later({
    name, method: "GET", path: deletion, headers, match: "value",
    // A refusal has no token to keep.
    keep: (b) => { if (b.token) kept.token = b.token; },
  });
  const files = (name: string, token: () => string | undefined): Case =>
    later({ name, method: "GET", path: () => `${deletion()}/files?token=${token()}`, headers: person, match: "value", unordered: true });
  const remove = (name: string, body: () => unknown, headers = person): Case =>
    later({ name, method: "POST", path: deletion, headers, body, match: "value" });
  const token = () => ({ token: kept.token });

  return [
    chat("gone"),
    chat("other"),
    attach("mine", "only-of-this-chat.txt"),
    attach("shared", "of-both-the-chats.txt"),
    says("the chat names both files", "gone", () => ({
      role: "user", content: `[Attached file: ${kept.mine}]\n[Attached file: ${kept.shared}]\nneedle-of-the-deleted-chat`,
      claudeSessionId: "33333333-3333-3333-3333-333333333333",
    })),
    says("the other names one", "other", () => ({ role: "user", content: `also ${kept.shared}` })),

    survey("asked by an agent", { ...person, "x-topics-agent": "nightly" }),
    survey("asked with a session token", { ...person, "x-topics-session-token": "a".repeat(64) }),
    survey("asked in the name of a session", { ...person, "x-topics-session-key": "topic%3Ax" }),
    { name: "a chat that is not there", method: "GET", path: "/api/topics/nobody/deletion", headers: person, match: "value" },
    survey("what would go"),
    remove("confirmed before the files were listed", token),
    files("the files without a confirmation", () => "nope"),
    files("the files that go and the one that stays", () => kept.token),
    remove("removed with no browser", token, {}),
    remove("removed by an agent", token, { ...person, "x-topics-agent": "nightly" }),
    remove("removed with a token nobody gave", () => ({ token: "nope" })),
    remove("removed with no body", () => undefined),
    remove("removed", () => ({ token: kept.token, cards: [{ storeId: "project:none", file: "none.md" }, 3] })),

    survey("asked again after"),
    remove("removed again", token),
    { name: "what the search finds of it", method: "POST", path: "/api/search", body: { query: "needle-of-the-deleted-chat" }, match: "value" },
    later({
      name: "a message sent late", method: "POST", path: () => "/api/chat", match: "value",
      body: () => ({ sessionKey: kept.goneSession, messages: [{ role: "user", content: "late" }] }),
    }),
    later({ name: "the other chat is whole", method: "GET", path: () => `/api/topics/${kept.other}/messages`, match: "shape" }),
  ];
}

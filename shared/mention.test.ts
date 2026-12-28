/** @covers MENTION-02 */
import { describe, expect, test } from "bun:test";
import {
  decodeMentions, encodeMentions, mentionHref, mentionNote, parseMentionHref, plainMentions, withMentionNote, type MentionFacts, type MentionRef,
} from "./mention";
import cases from "./mention-cases.json";

const chat: MentionRef = { kind: "chat", id: "c1", name: "pulizia dello spazio" };
const short: MentionRef = { kind: "chat", id: "c2", name: "pulizia" };

describe("mentions", () => {
  // The same cases run in `native/server-shared/src/shared/mention.rs`.
  test.each(cases)("$name", (one) => {
    const { text, plain, note, facts } = one as { text: string; plain: string; note: string | null; facts?: MentionFacts };
    expect(plainMentions(text)).toBe(plain);
    expect(mentionNote(text, facts)).toBe(note);
  });

  test("the longest name is written first, and only as a whole token", () => {
    const sent = encodeMentions("di @pulizia dello spazio e @pulizia, non di x@pulizia o @puliziaX", [short, chat]);
    expect(sent).toBe("di [@pulizia dello spazio](/tab/chat/c1) e [@pulizia](/tab/chat/c2), non di x@pulizia o @puliziaX");
    expect(decodeMentions(sent).text).toBe("di @pulizia dello spazio e @pulizia, non di x@pulizia o @puliziaX");
    expect(decodeMentions(sent).refs).toEqual([chat, short]);
  });

  test("an href reads back the reference it was written from", () => {
    const refs: MentionRef[] = [
      { kind: "file", id: "/a b/(x)/è.ts", name: "è.ts", projectPath: "/a b" },
      { kind: "channel", id: "telegram:-100/7", name: "gruppo" },
    ];
    for (const ref of refs) expect(parseMentionHref(mentionHref(ref), ref.name)).toEqual(ref);
  });

  test("a message that cites nothing reaches the engine as written", () => {
    expect(withMentionNote("ciao @nessuno")).toBe("ciao @nessuno");
  });
});

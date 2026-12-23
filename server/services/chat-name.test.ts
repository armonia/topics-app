/** @covers CHAT-NAME-01 */
import { describe, expect, test } from "bun:test";
import { chatNameDue, SECOND_LOOK_AT } from "../../shared/chat-name";
import { chatNamePrompt, readChatName } from "./chat-name";

const say = (role: string, content = "x") => ({ role, content });
const long = Array.from({ length: SECOND_LOOK_AT }, () => [say("user"), say("assistant")]).flat();

describe("chatNameDue", () => {
  test("a name the person wrote is never due, however the chat goes", () => {
    expect(chatNameDue({ nameSource: "user" }, long)).toBe(false);
    expect(chatNameDue({}, long)).toBe(false);
  });
  test("after the first answer, once more when the talk has gone on, then never", () => {
    expect(chatNameDue({ nameSource: "auto" }, [say("user")])).toBe(false);
    expect(chatNameDue({ nameSource: "auto" }, [say("user"), say("assistant", " ")])).toBe(false);
    expect(chatNameDue({ nameSource: "auto" }, [say("user"), say("assistant")])).toBe(true);
    expect(chatNameDue({ nameSource: "auto", nameRounds: 1 }, [say("user"), say("assistant")])).toBe(false);
    expect(chatNameDue({ nameSource: "auto", nameRounds: 1 }, long)).toBe(true);
    expect(chatNameDue({ nameSource: "auto", nameRounds: 2 }, long)).toBe(false);
  });
});

describe("readChatName", () => {
  test("a name comes out clean", () => {
    expect(readChatName("🚀 Rimborsi clienti di dicembre.")).toBe("Rimborsi clienti di dicembre");
    expect(readChatName('Title: "Fix the login page"')).toBe("Fix the login page");
  });
  test("what is not a name is refused", () => {
    expect(readChatName("SAME")).toBeNull();
    expect(readChatName("")).toBeNull();
    expect(readChatName("Error: CLI exited with code 1")).toBeNull();
    expect(readChatName("Ecco una proposta di nome che spiega molto bene tutto il contenuto della chat")).toBeNull();
  });
});

describe("chatNamePrompt", () => {
  test("attachments and pasted files are not the subject", () => {
    const prompt = chatNamePrompt([say("user", "[Attached file: /x/y.png]\n[Context files]\n<file>secret</file>\n[/Context files]\n\nCorreggi la fattura"), say("assistant", "Fatto")]);
    expect(prompt).toContain("Correggi la fattura");
    expect(prompt).not.toContain("secret");
    expect(prompt).not.toContain("y.png");
  });
  test("the second look carries the name and where the talk got to", () => {
    const prompt = chatNamePrompt([say("user", "primo"), ...["b", "c", "d", "e", "ultimo"].map((t) => say("user", t))], "Nome di prima");
    expect(prompt).toContain("«Nome di prima»");
    expect(prompt).toContain("SAME");
    expect(prompt).toContain("ultimo");
  });
});

/** @covers CHAT-NAME-01 */
import { describe, expect, test } from "bun:test";
import { chatNameDue, isProvisionalName, SECOND_LOOK_AT } from "../../shared/chat-name";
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
  test("a first try that gave no name leaves one more", () => {
    expect(chatNameDue({ nameSource: "auto", nameRounds: -1 }, [say("user"), say("assistant")])).toBe(true);
  });
});

describe("readChatName", () => {
  test("a name comes out clean", () => {
    expect(readChatName("<chat-name>🚀 Rimborsi clienti di dicembre.</chat-name>")).toBe("Rimborsi clienti di dicembre");
    expect(readChatName('Here it is:\n<chat-name>\nTitle: "Fix the login page"\n</chat-name>\nAnything else?')).toBe("Fix the login page");
  });
  test("what is not a name is refused", () => {
    expect(readChatName("<chat-name>SAME</chat-name>")).toBeNull();
    expect(readChatName("")).toBeNull();
    expect(readChatName("<chat-name></chat-name>")).toBeNull();
    expect(readChatName("<chat-name>Error: CLI exited with code 1</chat-name>")).toBeNull();
    expect(readChatName("<chat-name>Ecco una proposta di nome che spiega molto bene tutto il contenuto della chat</chat-name>")).toBeNull();
  });
  test("without both signs there is no name, however short and clean the text is", () => {
    for (const said of ["service error HTTP 500", "Rimborsi clienti di dicembre", "SAME", "<chat-name>Rimborsi clienti", "Rimborsi clienti</chat-name>"]) expect(readChatName(said)).toBeNull();
  });
  test("an error that quotes the request back is not a name either", () => {
    const asked = [say("user", "Correggi la fattura"), say("assistant", "Fatto")];
    expect(readChatName(`Bad request: ${chatNamePrompt(asked)}`)).toBeNull();
    expect(readChatName(`Bad request: ${chatNamePrompt(asked, "Fattura da correggere")}`)).toBeNull();
  });
});

describe("chatNamePrompt", () => {
  test("an answer to an open question is read as question and answer, without its lead", () => {
    const prompt = chatNamePrompt([{ role: "user", content: "Answer to open question 60b8b805 «Which database?»: Postgres" }]);
    expect(prompt).toContain("Which database? → Postgres");
    expect(prompt).not.toContain("60b8b805");
  });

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

describe("isProvisionalName: an old name that is certainly the start of the first message", () => {
  const said = "potresti sistemare la   pagina dei contatti?\nSi vede male dal telefono";
  test("the first five words, give or take spaces, case, dots and the cut at 40 letters", () => {
    for (const name of ["Potresti sistemare la pagina dei", "potresti  sistemare la pagina dei…", "Potresti sistemare la pagina dei..."]) expect(isProvisionalName(name, said), name).toBe(true);
    const long = "Assicuriamoci immediatamente dell'aggiornamento automatico settimanale del listino";
    expect(isProvisionalName("Assicuriamoci immediatamente dell'aggior…", long)).toBe(true);
    expect(isProvisionalName("Come procede?", "come procede?")).toBe(true);
    expect(isProvisionalName("L'avevo già segnalato varie volte:", "l’avevo già segnalato varie volte: anche i lavori")).toBe(true);
  });
  test("links, attachments and the quote of a reply were never part of it", () => {
    expect(isProvisionalName("Ha senso questo standard? ce", "https://example.com/reel/x ha senso questo standard? ce l'abbiamo")).toBe(true);
    expect(isProvisionalName("Guarda la mia ultima foto", "[Attached file: /tmp/a b.png]\nguarda la mia ultima foto e dimmi")).toBe(true);
    expect(isProvisionalName("Vedo che spesso scrive cose", "> una riga citata\n\nVedo che spesso scrive cose inutili")).toBe(true);
  });
  test("anything else is the person's", () => {
    for (const name of ["Pagina contatti", "Potresti sistemare la", "Potresti sistemare la pagina dei contatti", "Sistemare la pagina dei contatti", "New Chat", ""]) expect(isProvisionalName(name, said), name).toBe(false);
    expect(isProvisionalName("Rimborsi", "")).toBe(false);
  });
  test("in doubt it is the person's: one word, or a first line that reads as a title", () => {
    expect(isProvisionalName("Ciao", "ciao")).toBe(false);
    expect(isProvisionalName("Discord", "Discord\ncontrolla i canali")).toBe(false);
    expect(isProvisionalName("Revisione della pagina dei prezzi", "Revisione della pagina dei prezzi\n\nControlla i testi e le tabelle.")).toBe(false);
  });
});

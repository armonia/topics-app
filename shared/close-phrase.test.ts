/**
 * The one reader of the closing words.
 *
 * @covers CHAT-CLOSE-02, TOPIC-DONE-01
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { closeClaimConflicts, DEFAULT_CLOSE_PHRASES, parsePhrases, readClosePhrase } from "./close-phrase";

const P = parsePhrases("you can close it");
const closable = (text: string, phrases: readonly string[]) => readClosePhrase(text, phrases).verdict === "closable";

describe("a closing statement", () => {
  test("matches a phrase, case-insensitive", () => { expect(closable("All done. You can close it.", P)).toBe(true); });
  test("a phrase in the middle of a sentence does not count", () => {
    expect(closable("Do not you can close it yet", P)).toBe(false);
  });
});

describe("a closing statement, the verifiers' cases (card 5bf179ea)", () => {
  const IT = parsePhrases("puoi chiuderla");
  const yes = (t: string) => expect(closable(t, IT)).toBe(true);
  const no = (t: string) => expect(closable(t, IT)).toBe(false);
  test("the phrase ending its sentence counts, whatever stands before it", () => {
    yes("Fatto: PR verde, test 12/12.\n\nPuoi chiuderla.");
    yes("Tutto consegnato: puoi chiuderla.");
    yes("Sessione: puoi chiuderla.");
    yes("**Puoi chiuderla**");
  });
  test("a phrase wrapped across a line counts", () => { yes("Puoi\nchiuderla."); });
  test("anything but a period, an exclamation mark or the line end after it does not count", () => {
    no("Puoi chiuderla solo a CI verde.");
    no("Puoi chiuderla: manca la CI.");
    no("Puoi chiuderla, ma prima la CI.");
    no("Puoi chiuderla dopodomani.");
    no("Non ancora: puoi chiuderla quando la CI è verde");
  });
  test("a phrase inside a code block does not count", () => { no("```\npuoi chiuderla\n```"); });
  test("a phrase inside inline code does not count", () => { no("Il controllo cerca `puoi chiuderla.` nel testo"); });
  test("a condition before it in the same sentence does not count", () => {
    no("Se l'obiettivo è la v2, puoi chiuderla.");
    expect(closable("Once CI is green, you can close it.", P)).toBe(false);
  });
  test("a quoted phrase does not count", () => { no("Scrivo sempre: «puoi chiuderla.»"); });
  test("a question does not count", () => { no("Tutto fatto. Puoi chiuderla?"); });
  test("a question after the phrase vetoes it", () => { no("Fatto, puoi chiuderla. È chiaro?"); });
  test("a question anywhere in the message vetoes it (topic ca8f98b1, anonymised)", () => {
    no("Ho chiuso l'obiettivo: il difetto è corretto e provato.\n\n**Ti chiedo una conferma:** l'utente parlava anche del mouse. Ho inteso che fosse la chiusura col bottone: giusto?\n\nCommit e push restano a chi mi ha lanciato. Puoi chiuderla.");
  });
  test("a question mark inside a bare URL does not veto", () => { yes("Pubblicato: https://ex.com/p?a=b\n\nPuoi chiuderla."); });
  test("a question mark inside a markdown link does not veto", () => { yes("Pubblicato: [la pagina](https://ex.com/p?a=b).\n\nPuoi chiuderla."); });
  test("a question mark inside code does not veto", () => { yes("Ho tolto `DELETE /api/queue?id=x` dalla coda.\n\nPuoi chiuderla."); });
  test("a choice still open vetoes it", () => {
    no("Puoi chiuderla.\n\n**Da decidere**\n1. Tenere le emoji.");
    no("Consiglio la 1.\n\nok / ok ma 2 no\n\nPuoi chiuderla.");
  });
  test("«non chiuderla» or «non puoi chiuderla» anywhere vetoes the message", () => {
    no("non chiuderla: aspetta X");
    no("Non chiuderla: aspetta la CI.\nPuoi chiuderla.");
    no("Non puoi chiuderla.");
  });
  test("no phrases = never", () => { expect(closable("you can close it", [])).toBe(false); });
});

describe("a closing statement on 100 real closing messages, hand labelled and anonymised", () => {
  const corpus = JSON.parse(readFileSync(join(import.meta.dir, "../server/services/finished-session-archive.corpus.fixture.json"), "utf8")) as Array<{ text: string; done: boolean }>;
  const phrases = [...DEFAULT_CLOSE_PHRASES];
  test("no false positive, false negatives under 5%", () => {
    const fp = corpus.filter((c) => !c.done && closable(c.text, phrases)).map((c) => c.text);
    const fn = corpus.filter((c) => c.done && !closable(c.text, phrases)).length;
    expect(corpus.length).toBe(100);
    expect(fp).toEqual([]);
    expect(fn).toBeLessThan(5);
  });
});

describe("what a keep-open message waits for", () => {
  const read = (t: string) => { const { verdict, reason, refs, onlyRefs } = readClosePhrase(t); return { verdict, reason, refs, onlyRefs }; };
  test("a pull request by URL, alone, is a certain reference", () => {
    expect(read("Tutto pronto.\n\n**Non chiuderla**: aspetta l'unione della [PR #12](https://github.com/acme/widgets/pull/12).")) // allow-italian: quoted agent phrase
      .toEqual({ verdict: "keep-open", reason: "l'unione della PR #12", refs: [{ kind: "pr", repo: "acme/widgets", prNumber: 12 }], onlyRefs: true }); // allow-italian: quoted agent phrase
  });
  test("a number alone names no repository", () => {
    expect(read("Don't close this: waiting for PR #12 to merge.").refs).toEqual([{ kind: "pr", repo: null, prNumber: 12 }]);
  });
  test("a card by its id", () => {
    const r = read("Non chiuderla: aspetta la card 0a1b2c3d."); // allow-italian: quoted agent phrase
    expect(r.refs).toEqual([{ kind: "card", id: "0a1b2c3d" }]);
    expect(r.onlyRefs).toBe(true);
  });
  test("a reference beside something else is not enough to settle the sentence", () => {
    expect(read("Non chiuderla: aspetta la card 0a1b2c3d e il tuo ok.").onlyRefs).toBe(false); // allow-italian: quoted agent phrase
    expect(read("Non chiuderla: aspetta il tuo ok.")).toEqual({ verdict: "keep-open", reason: "il tuo ok", refs: [], onlyRefs: false }); // allow-italian: quoted agent phrase
  });
  test("«it stays open:» keeps it open too, and only with what it waits for after it", () => {
    expect(read("Resta aperto: aspetto la conferma del cliente.")).toEqual({ verdict: "keep-open", reason: "la conferma del cliente", refs: [], onlyRefs: false }); // allow-italian: quoted agent phrase
    expect(read("This stays open: waiting for the client.").reason).toBe("the client");
    expect(read("The old ticket stays open and is not ours.").verdict).toBeNull();
  });
  test("a quoted keep-open is cited, not said", () => {
    expect(readClosePhrase("Ho cercato «non chiuderla» nei messaggi: 24.").verdict).toBeNull(); // allow-italian: quoted agent phrase
  });
});

describe("does the message end by asking", () => {
  const asks = (t: string) => readClosePhrase(t).asks;
  test("a question in the last paragraph or an open choice asks", () => {
    expect(asks("Fatto.\n\nVuoi che proceda? Altrimenti resto fermo.")).toBe(true); // allow-italian: quoted agent phrase
    expect(asks("## Da decidere\n1. Tenere la cache, consigliata")).toBe(true); // allow-italian: quoted agent phrase
  });
  test("a question earlier, quoted, in code or in a URL does not", () => {
    expect(asks("Perché cadeva? Un indice mancante.\n\nTutto verde.")).toBe(false); // allow-italian: quoted agent phrase
    expect(asks("Da decidere: niente.")).toBe(false); // allow-italian: quoted agent phrase
    expect(asks("Risposto a «lo unisco?».")).toBe(false); // allow-italian: quoted agent phrase
    expect(asks("Vedi `a ? b : c` e https://example.com/?q=1")).toBe(false);
  });
});

test("a claim beside open work is a contradiction, a clean one is not", () => {
  expect(closeClaimConflicts("PR non atterrata. Puoi chiuderla.")).toEqual(["non atterrata"]); // allow-italian: quoted agent phrase
  expect(closeClaimConflicts("Niente in sospeso. Puoi chiudere la sessione.")).toEqual([]); // allow-italian: quoted agent phrase
  expect(closeClaimConflicts("PR non atterrata. Non chiuderla.")).toEqual([]); // allow-italian: quoted agent phrase
});

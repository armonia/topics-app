/**
 * Il runtime nativo teneva la conversazione in una Map di processo e diceva alla
 * rotta «la storia me la ricordo io». Su una macchina dove il server si riavvia
 * a ogni salvataggio in `server/`, quella promessa dura fino al salvataggio
 * dopo: il 2026-08-18 una chat con dentro un'analisi da 2.396 caratteri si è
 * sentita rispondere «Non ho trovato messaggi nel topic "New Chat"».
 *
 * Qui si prova la funzione che ricostruisce la storia dal DB. Ogni test è una
 * delle quattro regole, e ognuna è un modo in cui la trascrizione di Topics NON
 * coincide con quello che l'API accetta.
  * @covers RT-04
 */
import { test, expect, describe } from "bun:test";
import {
  configureNativeHistorySource, historyFromPersistedThread, rehydrateHistory, REHYDRATE_WINDOW_TOKENS, type PersistedTurn,
} from "./history-rehydrate";
import { COMPACT_TO, estimateChars, estimateTokens } from "./compaction";
import type { ToolCall } from "../../../shared/types";
import type { Block } from "./agent-loop";

const u = (content: string, partial?: number): PersistedTurn => ({ role: "user", content, partial });
const a = (content: string, partial?: number): PersistedTurn => ({ role: "assistant", content, partial });

describe("historyFromPersistedThread — ricostruire la storia dopo un riavvio", () => {
  test("thread vuoto ⇒ storia vuota", () => {
    expect(historyFromPersistedThread([])).toEqual([]);
  });

  test("il caso vero: domanda, risposta, nuova domanda ⇒ resta lo scambio, non la domanda in corso", () => {
    const out = historyFromPersistedThread([
      u("Giovanni ha lavorato bene ieri?"),
      a("Ho misurato: tre commit, 1h42 di finestra."),
      u("fammi un report di fine giornata"),
    ]);
    // La domanda in coda è quella del turno che sta per partire: `sendChat` la
    // rimette lui in fondo. Se restasse qui il modello la vedrebbe due volte.
    expect(out).toEqual([
      { role: "user", content: "Giovanni ha lavorato bene ieri?" },
      { role: "assistant", content: "Ho misurato: tre commit, 1h42 di finestra." },
    ]);
  });

  test("un turno tagliato a metà non è una risposta: si butta", () => {
    const out = historyFromPersistedThread([u("domanda"), a("meta' risposta", 1), u("altra domanda")]);
    expect(out).toEqual([{ role: "user", content: "domanda" }]);
  });

  test("le righe senza testo non entrano", () => {
    const out = historyFromPersistedThread([u("domanda"), a("   "), a("risposta vera"), u("nuova")]);
    expect(out).toEqual([
      { role: "user", content: "domanda" },
      { role: "assistant", content: "risposta vera" },
    ]);
  });

  /** Un messaggio di sistema iniettato è una riga assistant senza domanda davanti. */
  test("una storia che apre con l'assistente viene tagliata fino al primo user", () => {
    const out = historyFromPersistedThread([a("nota di sistema"), u("domanda"), a("risposta"), u("nuova")]);
    expect(out).toEqual([
      { role: "user", content: "domanda" },
      { role: "assistant", content: "risposta" },
    ]);
  });

  test("senza nessun user la storia è vuota, non è mezza storia", () => {
    expect(historyFromPersistedThread([a("nota"), a("altra nota")])).toEqual([]);
  });

  test("due assistant di fila si fondono: qui sono normali, per l'API sono un errore", () => {
    const out = historyFromPersistedThread([u("domanda"), a("prima parte"), a("seconda parte"), u("nuova")]);
    expect(out).toEqual([
      { role: "user", content: "domanda" },
      { role: "assistant", content: "prima parte\n\nseconda parte" },
    ]);
  });

  /**
   * ...BUT NOT WHEN ONE OF THE TWO IS THE OTHER, and that distinction is what
   * kept a conversation unusable for two days.
   *
   * When a turn's row is closed from OUTSIDE while the turn is still alive in
   * memory (the stale-stream sweeper, an external finalization) the row stops
   * being `partial`: nobody can reuse it any more, so the turn's next write
   * opens a NEW row and replays itself into it from the beginning. What is left
   * in the database is a short row followed by a longer one starting with the
   * same characters — 65 such pairs across 54 conversations on the live DB.
   *
   * Joining them sends the API a message that repeats its own opening, and the
   * API reads it for what it looks like: `stop_reason: "refusal"`, category
   * `reasoning_extraction`, zero output tokens. Isolated by bisection against
   * the real API on 2026-09-08, topic:06519a5d — either row alone answers, the
   * two of them fused do not.
   */
  test("la seconda ripete la prima dall'inizio: è lo stesso turno riscritto, vince il più lungo", () => {
    const partial = "Scelgo di non fare l'overwrite CSV: azzererebbe la formattazione.";
    const whole = `${partial} Procedo dalla colonna C e ti lascio il foglio pronto.`;
    const out = historyFromPersistedThread([u("fai tu"), a(partial), a(whole), u("e i costi?")]);
    expect(out).toEqual([
      { role: "user", content: "fai tu" },
      { role: "assistant", content: whole },
    ]);
  });

  test("tre righe della stessa scrittura collassano in una: il replay può ripartire più volte", () => {
    const out = historyFromPersistedThread([u("d"), a("Procedo."), a("Procedo. Serve un passaggio."), a("Procedo. Serve un passaggio. Fatto."), u("n")]);
    expect(out).toEqual([
      { role: "user", content: "d" },
      { role: "assistant", content: "Procedo. Serve un passaggio. Fatto." },
    ]);
  });

  test("due frasi diverse che iniziano uguali NON sono un replay: si fondono come prima", () => {
    const out = historyFromPersistedThread([u("d"), a("Ho letto il file A"), a("Ho letto il file B"), u("n")]);
    expect(out).toEqual([
      { role: "user", content: "d" },
      { role: "assistant", content: "Ho letto il file A\n\nHo letto il file B" },
    ]);
  });

  /**
   * L'ORDINE FRA «togli l'ultima» E «fondi» È IL PUNTO, e al primo giro l'avevo
   * sbagliato: fondendo prima, `seconda` e `terza` diventano una riga sola e
   * toglierla butta via anche `seconda` — cioè proprio la domanda rimasta senza
   * risposta, quella che il modello deve vedere. Si toglie UNA riga, poi si
   * fonde: `seconda` resta in coda, e chi chiama la fonde col messaggio nuovo.
   */
  test("due user di fila: esce solo l'ultimo, la domanda rimasta senza risposta resta", () => {
    const out = historyFromPersistedThread([u("prima"), a("risposta"), u("seconda"), u("terza")]);
    expect(out).toEqual([
      { role: "user", content: "prima" },
      { role: "assistant", content: "risposta" },
      { role: "user", content: "seconda" },
    ]);
  });

  test("a message that spans rows (owed answers carried in front of it) leaves all of them out, and nothing before them", () => {
    const out = historyFromPersistedThread([u("prima"), a("risposta"), u("answer A"), u("answer B"), u("the person's words")], 3);
    expect(out).toEqual([
      { role: "user", content: "prima" },
      { role: "assistant", content: "risposta" },
    ]);
    // Never past the user rows: an assistant row is not part of the message.
    expect(historyFromPersistedThread([u("prima"), a("risposta"), u("nuova")], 3)).toEqual([
      { role: "user", content: "prima" },
      { role: "assistant", content: "risposta" },
    ]);
  });

  test("un assistant in coda resta: la domanda nuova arriva dopo di lui", () => {
    const out = historyFromPersistedThread([u("domanda"), a("risposta")]);
    expect(out).toEqual([
      { role: "user", content: "domanda" },
      { role: "assistant", content: "risposta" },
    ]);
  });

  test("i ruoli sconosciuti cadono su user invece di far saltare il turno", () => {
    const out = historyFromPersistedThread([{ role: "system", content: "boh" }, a("risposta"), u("nuova")]);
    expect(out).toEqual([
      { role: "user", content: "boh" },
      { role: "assistant", content: "risposta" },
    ]);
  });
});

/**
 * TOOL CALLS SURVIVE THE RESTART, not only the prose.
 *
 * Before this, `PersistedTurn` did not even have the field: an agent resumed
 * after a restart (or after eviction, or by the boot resume) saw its own
 * sentences and none of the files read or edited, none of the commands run.
 * Measured on topic:92c8ef85 on 2026-09-03: the agent had announced its delivery,
 * turn interrupted, a resume that explored from scratch.
 */
describe("historyFromPersistedThread — le coppie tool_use/tool_result", () => {
  const tc = (over: Partial<ToolCall> & { id: string }): ToolCall => ({
    name: "read_file", args: { path: "a.ts" }, status: "success", ...over,
  });
  const blocks = (m: { content: string | Block[] }): Block[] => m.content as Block[];

  test("una riga assistant con chiamate diventa assistant[testo, tool_use] → user[tool_result] → assistant[testo finale]", () => {
    const out = historyFromPersistedThread([
      u("leggi a.ts"),
      { role: "assistant", content: "Leggo il file.Fatto: 12 righe.", toolCalls: [
        tc({ id: "t1", result: "1\tconst x = 1", contentOffset: 14 }),
      ] },
      u("e ora?"),
    ]);
    expect(out).toEqual([
      { role: "user", content: "leggi a.ts" },
      { role: "assistant", content: [
        { type: "text", text: "Leggo il file." },
        { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.ts" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "1\tconst x = 1" }] },
      { role: "assistant", content: "Fatto: 12 righe." },
    ]);
  });

  test("il risultato si legge da detail quando result e' stato tolto dal disco (leanToolCall)", () => {
    const out = historyFromPersistedThread([
      u("ls"),
      { role: "assistant", content: "", toolCalls: [
        tc({ id: "t1", name: "bash", args: { command: "ls" }, detail: { type: "shell", command: "ls", output: "a.ts\nb.ts" } }),
      ] },
      u("ok"),
    ]);
    const results = blocks(out[2]!);
    expect(results[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "a.ts\nb.ts" });
  });

  test("una chiamata senza esito riceve un tool_result sintetico marcato errore, subito dopo il suo tool_use", () => {
    const out = historyFromPersistedThread([
      u("fai"),
      { role: "assistant", content: "Vado.", toolCalls: [tc({ id: "t1", status: "running", contentOffset: 5 })] },
      u("dopo"),
    ]);
    const r = blocks(out[2]!)[0]!;
    expect(r.type).toBe("tool_result");
    expect(r.tool_use_id).toBe("t1");
    expect(r.is_error).toBe(true);
    expect(String(r.content)).toContain("no result recorded");
  });

  test("un errore registrato e' un tool_result con is_error, non un buco", () => {
    const out = historyFromPersistedThread([
      u("fai"),
      { role: "assistant", content: "", toolCalls: [tc({ id: "t1", status: "error", error: "file non trovato" })] },
      u("dopo"),
    ]);
    expect(blocks(out[2]!)[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "file non trovato", is_error: true });
  });

  test("chiamate allo stesso offset sono un giro: un assistant, un user con tutti i risultati", () => {
    const out = historyFromPersistedThread([
      u("leggi due file"),
      { role: "assistant", content: "Li leggo insieme.", toolCalls: [
        tc({ id: "t1", args: { path: "a" }, result: "A", contentOffset: 17 }),
        tc({ id: "t2", args: { path: "b" }, result: "B", contentOffset: 17 }),
      ] },
      u("grazie"),
    ]);
    expect(out.length).toBe(3);
    expect(blocks(out[1]!).map((b) => b.type)).toEqual(["text", "tool_use", "tool_use"]);
    expect(blocks(out[2]!).map((b) => b.tool_use_id)).toEqual(["t1", "t2"]);
  });

  test("due giri in una riga: il testo si spezza sugli offset, ogni giro ha la sua coppia", () => {
    const out = historyFromPersistedThread([
      u("sistema"),
      { role: "assistant", content: "Leggo.Modifico.Fatto.", toolCalls: [
        tc({ id: "t1", result: "src", contentOffset: 6 }),
        tc({ id: "t2", name: "edit_file", args: { path: "a", old: "x", new: "y" }, result: "ok", contentOffset: 15 }),
      ] },
      u("bene"),
    ]);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user", "assistant"]);
    expect(blocks(out[1]!)[0]).toEqual({ type: "text", text: "Leggo." });
    expect(blocks(out[3]!)[0]).toEqual({ type: "text", text: "Modifico." });
    expect(out[5]).toEqual({ role: "assistant", content: "Fatto." });
  });

  /** The measured case: the turn was cut, but the calls it made are facts. */
  test("un moncone CON chiamate tiene le coppie e butta solo il testo tagliato", () => {
    const out = historyFromPersistedThread([
      u("consegna"),
      { role: "assistant", content: "Committo.Tutto committato... Conse", partial: 1, toolCalls: [
        tc({ id: "t1", name: "bash", args: { command: "git commit" }, result: "[main abc] ok", contentOffset: 8 }),
      ] },
      u("hai consegnato?"),
    ]);
    expect(out).toEqual([
      { role: "user", content: "consegna" },
      { role: "assistant", content: [
        { type: "text", text: "Committo" },
        { type: "tool_use", id: "t1", name: "bash", input: { command: "git commit" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "[main abc] ok" }] },
    ]);
  });

  test("una coda di tool_result NON e' la domanda del turno che parte: non si toglie", () => {
    const out = historyFromPersistedThread([
      u("fai"),
      { role: "assistant", content: "", toolCalls: [tc({ id: "t1", result: "x" })] },
    ]);
    expect(out.length).toBe(3);
    expect(out[2]!.role).toBe("user");
    expect(blocks(out[2]!)[0]!.type).toBe("tool_result");
  });

  test("una domanda di prosa dopo una coda di risultati si fonde DOPO i risultati", () => {
    const out = historyFromPersistedThread([
      u("fai"),
      { role: "assistant", content: "", toolCalls: [tc({ id: "t1", result: "x" })] },
      u("rimasta senza risposta"),
      u("nuova"),
    ]);
    expect(blocks(out[2]!).map((b) => b.type)).toEqual(["tool_result", "text"]);
  });

  test("un risultato enorme salvato su disco entra tagliato, non intero", () => {
    const out = historyFromPersistedThread([
      u("leggi"),
      { role: "assistant", content: "", toolCalls: [tc({ id: "t1", result: "x".repeat(400_000) })] },
      u("ok"),
    ]);
    const r = blocks(out[2]!)[0]!;
    expect(String(r.content).length).toBeLessThan(60_000);
    expect(String(r.content)).toContain("chars omitted");
  });
});

/**
 * A session with hundreds of tool calls must not rebuild a history that
 * blows the model's window before the resumed turn even starts. Measured on
 * the four heaviest native sessions in the live database: full expansion with
 * no cap reached 414k-1,631k tokens, past the 1M hard limit on two of them.
 */
describe("historyFromPersistedThread — il tetto sulla storia ricostruita", () => {
  test("centinaia di chiamate con risultati pesanti tornano a COMPACT_TO della finestra", () => {
    const rounds = 300;
    const thread: PersistedTurn[] = [{ role: "user", content: "lavora sul repo" }];
    for (let i = 0; i < rounds; i++) {
      thread.push({
        role: "assistant",
        content: `Giro ${i}: leggo un file.`,
        toolCalls: [{
          id: `t${i}`, name: "read_file", args: { path: `file${i}.ts` }, status: "success",
          result: "x".repeat(4_000), contentOffset: 0,
        }],
      });
    }
    thread.push({ role: "user", content: "nuova domanda" });

    const out = historyFromPersistedThread(thread);
    // The target, not the window: a light recent tail, so nothing keeps the
    // history above what compaction brings it back to.
    expect(estimateTokens(out)).toBeLessThanOrEqual(REHYDRATE_WINDOW_TOKENS * COMPACT_TO);
    // The opening request survives: an agent that no longer knows why it is
    // working is worse than one with a shorter memory of how it got there.
    expect(out[0]).toEqual({ role: "user", content: "lavora sul repo" });
  });

  test("a native session rebuilt from the store gets the same window by default", () => {
    // `rehydrateHistory` is what `sessionFor` calls, with no window: only the
    // CLI handoff passes `null`. Without a window by default the native
    // session would rebuild the full thread.
    const thread: PersistedTurn[] = [{ role: "user", content: "lavora sul repo" }];
    for (let i = 0; i < 300; i++) {
      thread.push({
        role: "assistant",
        content: `Giro ${i}: leggo un file.`,
        toolCalls: [{
          id: `t${i}`, name: "read_file", args: { path: `file${i}.ts` }, status: "success",
          result: "x".repeat(4_000), contentOffset: 0,
        }],
      });
    }
    thread.push({ role: "user", content: "nuova domanda" });
    configureNativeHistorySource(() => thread);
    try {
      expect(estimateTokens(rehydrateHistory("topic:x"))).toBeLessThanOrEqual(REHYDRATE_WINDOW_TOKENS * COMPACT_TO);
    } finally {
      configureNativeHistorySource(null);
    }
  });
});

/**
 * The rebuilt history at the worst density measured: what its cold write to
 * the cache costs. This is arithmetic on characters, not a token count (no
 * tokenizer here): it pins the window, on a thread with a light recent tail.
 *
 * The cap works on an estimate of 4 characters per token, and tool-heavy
 * histories tokenize far denser. Measured on 24/10 on a copy of the live
 * database: topic:5a02dfd5 rebuilt to 319,672 characters, estimated 79,918
 * tokens, counted 194,874 by the API (1.64 characters per token); ae217a6b
 * 1.66, f55fc83a 1.95. With the 200k window a rebuilt session wrote about
 * 250k tokens cold to the cache on its first round, and the history alone
 * sat past 0.85 of a 200k window: the first round after a rebuild would
 * compact again what had just been rebuilt.
 */
describe("historyFromPersistedThread: the rebuilt history at the worst measured density", () => {
  const WORST_MEASURED_CHARS_PER_TOKEN = 1.64;

  test("a tool-heavy thread rebuilds within 120k tokens at 1.64 characters per token", () => {
    const thread: PersistedTurn[] = [{ role: "user", content: "lavora sul repo" }];
    // Prose around every call, as in a real chat: compaction empties old tool
    // results first, so a thread of bare calls rebuilds small and proves nothing.
    for (let i = 0; i < 400; i++) {
      thread.push({
        role: "assistant",
        content: `Round ${i}: ${"the change touches the parser and its tests. ".repeat(18)}`,
        toolCalls: [{
          id: `t${i}`, name: "read_file", args: { path: `src/file${i}.ts` }, status: "success",
          result: `export const value${i} = ${i};\n`.repeat(120), contentOffset: 0,
        }],
      });
      thread.push({ role: "user", content: `ok, next step ${i}` });
    }
    thread.push({ role: "user", content: "nuova domanda" });

    const out = historyFromPersistedThread(thread);
    const atWorstDensity = estimateChars(out, 0) / WORST_MEASURED_CHARS_PER_TOKEN;
    // Every rebuild writes this history cold to the cache: within 120k tokens
    // at the worst density (about 195k at the 200k window).
    expect(atWorstDensity).toBeLessThanOrEqual(120_000);
    expect(out[0]).toMatchObject({ role: "user" });
  });
});

/**
 * A REHYDRATED IMAGE ALWAYS COMES BACK AS TEXT, NEVER AS BASE64.
 *
 * `read_file` on an image only ever saves the caption to disk
 * (`onToolResult` receives `out.content`, which is always text: the base64
 * lives only in `ToolResult.images`, never in what lands in the DB). So
 * `ToolCall.result` never holds image bytes, but if something someday wrote
 * them anyway, this function has no branch that produces a `type: "image"`
 * block: it always reads back text only. This test locks in that guarantee,
 * not a behavior that already cannot happen today.
 */
describe("historyFromPersistedThread — an image never comes back as base64", () => {
  test("il risultato persistito di un read_file su un'immagine è la didascalia, non i byte", () => {
    const out = historyFromPersistedThread([
      u("leggi lo screenshot"),
      { role: "assistant", content: "Leggo l'immagine.", toolCalls: [
        { id: "t1", name: "read_file", args: { path: "shot.png" }, status: "success",
          result: "shot.png (1024x768, image attached)", contentOffset: 17 },
      ] },
      u("cosa vedi?"),
    ]);
    const resultBlock = (out[2]!.content as Block[])[0]!;
    expect(resultBlock).toEqual({
      type: "tool_result", tool_use_id: "t1",
      content: "[image already viewed, no longer in context: shot.png. What you concluded about it above still holds]",
    });
    // No `image` block: the function has no branch that produces one.
    expect((resultBlock as any).content).not.toContain("data:image");
    for (const m of out) {
      if (typeof m.content === "string") continue;
      for (const b of m.content) expect(b.type).not.toBe("image");
    }
  });
});

describe("historyFromPersistedThread: an image caption whose path has spaces", () => {
  // Real Darkroom names: every macOS screenshot and every ChatGPT export has
  // spaces, and a caption matched on `\S+` left
  // "image attached" in the rebuilt history for exactly those files.
  test.each([
    "Schermata 2026-09-26 alle 10.11.12.png",
    "RAW/ChatGPT Image Aug 15, 2026, 11_25_32 AM.png",
  ])("the caption of %s becomes the placeholder with the whole path", (path) => {
    const out = historyFromPersistedThread([
      u("guarda"),
      { role: "assistant", content: "Leggo.", toolCalls: [
        { id: "t1", name: "read_file", args: { path }, status: "success",
          result: `${path} (2880x1800, image attached)`, contentOffset: 6 },
      ] },
      u("e allora?"),
    ]);
    expect((out[2]!.content as Block[])[0]).toEqual({
      type: "tool_result", tool_use_id: "t1",
      content: `[image already viewed, no longer in context: ${path}. What you concluded about it above still holds]`,
    });
  });
});

/**
 * A NAME RECORDED BY ANOTHER ENGINE IS NOT AN API NAME. An ACP turn stores the
 * row's title as the name; rebuilt as `tool_use.name` it made every later turn
 * a 400 (topic:64095902, 11/10).
 */
describe("historyFromPersistedThread — nomi e id dei tool come li vuole l'API", () => {
  const LONG = `"product-hunter": Find best prices and deals for products, transport, and services. ${"x".repeat(200)}`;
  test("un nome-titolo diventa uno slug valido, e la coppia tool_use/tool_result resta abbinata", () => {
    const out = historyFromPersistedThread([
      { role: "user", content: "cerca voli" },
      { role: "assistant", content: "", toolCalls: [
        { id: "call 1:web", name: LONG, args: {}, status: "success", result: "ok" } as ToolCall,
      ] },
      { role: "user", content: "e quindi?" },
    ]);
    const use = (out[1]!.content as Block[]).find((b) => b.type === "tool_use")!;
    const result = (out[2]!.content as Block[])[0]!;
    expect(use.name).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    expect(use.name!.startsWith("product-hunter_Find_best_prices")).toBe(true);
    expect(use.id).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(result.tool_use_id).toBe(use.id);
  });
  test("un nome gia' valido resta com'e'", () => {
    const out = historyFromPersistedThread([
      { role: "user", content: "leggi" },
      { role: "assistant", content: "", toolCalls: [{ id: "toolu_01", name: "read_file", args: {}, status: "success", result: "x" } as ToolCall] },
      { role: "user", content: "ok" },
    ]);
    const use = (out[1]!.content as Block[]).find((b) => b.type === "tool_use")!;
    expect(use.name).toBe("read_file");
    expect(use.id).toBe("toolu_01");
  });
});

import { isBlankForApi } from "./blank-text";
describe("isBlankForApi", () => {
  test("control characters and spaces count as blank, text does not", () => {
    for (const t of ["", " ", "\u001d", "\u001c\u001f \n", "\u200b"]) expect(isBlankForApi(t)).toBe(true);
    expect(isBlankForApi("ciao")).toBe(false);
  });
});

test("a user row of only U+001D yields no blank text block", () => {
  const out = historyFromPersistedThread([u("domanda"), a("risposta", 1), u("\u001d"), u("dopo")]);
  const blank = JSON.stringify(out).includes("\\u001d");
  expect(blank).toBe(false);
});

test("a resume on the person's own row does not read it twice: the cut answers behind it are not history", () => {
  const thread = [
    { role: "user", content: "first" },
    { role: "assistant", content: "done" },
    { role: "user", content: "do it" },
    { role: "assistant", content: "" },
    { role: "assistant", content: "Try sending it again.", blocks: [{ kind: "error" }, { kind: "ripreso", attempt: 1 }] },
  ];
  expect(historyFromPersistedThread(thread, 1).map((m) => m.content)).toEqual(["first", "done"]);
});

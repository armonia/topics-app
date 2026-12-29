/**
 * IL TURNO CHE LA CLI APRE DA SOLA — e che fino a ieri si perdeva intero.
 *
 * ── Il fatto, misurato ─────────────────────────────────────────────────────
 * Un `Monitor` (il tool di Claude Code che sorveglia un comando lungo e avvisa
 * quando succede qualcosa) NON consegna il suo evento dentro il turno che l'ha
 * armato: quel turno è finito da un pezzo. Lo consegna aprendo un TURNO NUOVO.
 * Registrato il 20/08/2026 con la CLI 2.1.237 lanciata con la stessa argv che
 * usa Topics (`--print --input-format stream-json --include-partial-messages`),
 * Monitor su `sleep 12; echo BUILD-FALLITO-XYZ`:
 *
 *     [16.1s] assistant tool_use:Monitor
 *     [21.5s] result/success  "Armato."          ← il turno finisce QUI
 *     [28.8s] system/task_notification            ← l'evento del Monitor
 *     [29.3s] system/init                         ← la CLI riapre DA SOLA
 *     [32.5s] assistant text:"Event ricevuto: `BUILD-FALLITO-XYZ`"
 *     [35.6s] result/success "Event ricevuto: `BUILD-FALLITO-XYZ`"
 *
 * ── Perché si perdeva ──────────────────────────────────────────────────────
 * `onDone` azzera `pp.streamHandler`: dopo un `result` nessuno ascolta più
 * quella sessione. Gli eventi del turno risvegliato trovavano `handler === null`
 * e cadevano uno per uno, in silenzio — né in chat né nel DB. Il tool
 * funzionava; spariva la RISPOSTA, che è la sola cosa per cui lo si arma. Ecco
 * perché il Monitor si presentava come «forse c'era e si è perso».
 *
 * ── Cosa pinna questo file ─────────────────────────────────────────────────
 * Il contratto del provider, ai suoi due estremi:
 *  · un turno che nasce senza handler SVEGLIA qualcuno invece di cadere;
 *  · gli eventi arrivati mentre la sveglia lavora NON si perdono: si consegnano
 *    dopo, nell'ordine giusto.
 * E le tre esclusioni che tengono la sveglia onesta: durante una riadozione
 * (che rilegge di proposito turni già finiti), quando un handler c'è già, e per
 * gli eventi che non sono contenuto.
 * @covers MONITOR-02
 */

import { describe, expect, test, afterEach } from "bun:test";
import { ClaudeCodeProvider } from "./claude-code";
import { SidechainTracker } from "./claude/sidechain-tracker";
import type { StreamHandler } from "./types";
import { readParentToolUseId } from "./claude/events";
import { recordedBackgroundSession } from "./claude/background-work.fixture";

function makeProviderWithStubProcess(sessionKey: string) {
  const provider = new ClaudeCodeProvider({ type: "claude-code" });
  const pp: any = {
    proc: { stdin: { write() { return true; }, end() {} }, kill() {}, on() {}, stdout: { on() {} }, stderr: { on() {} } },
    readline: { on() {}, close() {} },
    io: { writeStdin: () => {}, signal: () => {}, kill: () => {} },
    ready: Promise.resolve(),
    sessionKey,
    consumedOffset: 0,
    stderrBuf: "",
    spawnMeta: { claudeSessionId: "test-session", isNewSession: false },
    createdAt: Date.now(),
    lastActivity: Date.now(),
    alive: true,
    streamHandler: null,
    pendingResolve: null,
    pendingReject: null,
    fullText: "",
    activeToolCalls: new Set(),
    inactivityTimer: null,
    lifetimeTimer: null,
    heartbeatInterval: null,
    subAgentEmit: new Map(),
    lastEventAt: Date.now(),
    needsHistoryReplay: false,
    sidechain: new SidechainTracker(),
    pendingInputs: new Map(),
  };
  (provider as any).processes.set(sessionKey, pp);
  return { provider, pp };
}

/** Un handler che registra solo ciò che serve a queste asserzioni. */
function makeHandler() {
  const texts: string[] = [];
  const tools: string[] = [];
  let done: string | null = null;
  const handler: StreamHandler = {
    onTextDelta: (t: string) => { texts.push(t); },
    onToolStart: (_id: string, name: string) => { tools.push(name); },
    onToolResult: () => {},
    onDone: (r) => { done = r?.result ?? ""; },
    onError: () => {},
  };
  return { handler, texts, tools, get done() { return done; } };
}

const emit = (provider: unknown, pp: unknown, event: unknown) =>
  (provider as any).handleStreamEvent(pp, event);

/** Un evento `assistant` con un solo blocco di testo, come li manda la CLI. */
const testo = (text: string) => ({
  type: "assistant",
  message: { id: `msg_${text.length}`, role: "assistant", content: [{ type: "text", text }] },
});

describe("claude-code · il turno che nasce da solo", () => {
  // L'osservatore è STATICO (deve sopravvivere alla registrazione tardiva del
  // provider e alla sua sostituzione: vedi `observeWokenTurns`), quindi è
  // condiviso fra i test di questo file. Si disarma dopo ognuno, o il caso
  // «nessuno in ascolto» erediterebbe la sveglia di quello prima e passerebbe
  // per il motivo sbagliato.
  afterEach(() => { ClaudeCodeProvider.observeWokenTurns(() => false); });

  // L'osservatore è STATICO (deve sopravvivere alla registrazione tardiva del
  // provider e alla sua sostituzione: vedi `observeWokenTurns`), quindi è stato
  // condiviso fra i test di questo file. Si disarma dopo ognuno, o il caso
  // «nessuno in ascolto» erediterebbe la sveglia di quello prima e passerebbe
  // per il motivo sbagliato.
  afterEach(() => { ClaudeCodeProvider.observeWokenTurns(() => false); });
  test("senza handler, un evento di contenuto SVEGLIA invece di cadere", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken1");
    const sveglie: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { sveglie.push(sk); });

    // Il turno precedente è finito: nessun handler. È lo stato esatto in cui
    // arrivava la risposta del Monitor.
    expect(pp.streamHandler).toBeNull();
    emit(provider, pp, testo("Event ricevuto: BUILD-FALLITO-XYZ"));

    expect(sveglie).toEqual(["topic:woken1"]);
  });

  test("la sveglia si chiama UNA volta, non a ogni evento del risveglio", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken2");
    const sveglie: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { sveglie.push(sk); });

    // La CLI manda un `assistant` per BLOCCO di contenuto: se ogni evento
    // svegliasse, un turno risvegliato aprirebbe dieci righe in chat.
    emit(provider, pp, testo("prima"));
    emit(provider, pp, testo("seconda"));
    emit(provider, pp, testo("terza"));

    expect(sveglie).toEqual(["topic:woken2"]);
  });

  test("gli eventi arrivati durante l'adozione si consegnano DOPO, in ordine", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken3");
    ClaudeCodeProvider.observeWokenTurns(() => { /* adozione asincrona: qui non fa nulla */ });

    // Fra la sveglia e l'handler passa una INSERT sul DB: in quel buco la CLI
    // continua a parlare. Questi tre eventi sono ciò che si perdeva.
    // Un `assistant` porta un BLOCCO, e il blocco è già il pezzo nuovo: il
    // provider lo appende a `fullText` così com'è (vedi `onTextDelta` in
    // claude-code.ts). Quindi il testo atteso è la concatenazione, ed è anche
    // il modo in cui questo test dimostra l'ORDINE: invertirli darebbe
    // "due parti" invece di "prima parte, seconda".
    emit(provider, pp, testo("prima parte, "));
    emit(provider, pp, { type: "assistant", message: { id: "m2", role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] } });
    emit(provider, pp, testo("seconda"));

    const h = makeHandler();
    expect(provider.adoptWokenTurn("topic:woken3", h.handler)).toBe(true);

    // Consegnati tutti e tre, nell'ordine di arrivo.
    expect(h.texts.join("")).toBe("prima parte, seconda");
    expect(h.tools).toEqual(["Bash"]);
  });

  test("il turno adottato si chiude normalmente: il `result` arriva a onDone", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken4");
    ClaudeCodeProvider.observeWokenTurns(() => {});
    emit(provider, pp, testo("Event ricevuto"));

    const h = makeHandler();
    provider.adoptWokenTurn("topic:woken4", h.handler);
    emit(provider, pp, { type: "result", subtype: "success", is_error: false, result: "Event ricevuto", duration_ms: 900 });

    expect(h.done).toBe("Event ricevuto");
    // Turno chiuso: l'handler è stato mollato, come per ogni altro turno.
    expect(pp.streamHandler).toBeNull();
  });

  test("una RIADOZIONE non sveglia niente: sta rileggendo turni già finiti", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken5");
    const sveglie: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { sveglie.push(sk); });

    // È la guardia che conta davvero. `reattach` ripercorre di proposito uno
    // store che contiene turni VECCHI: senza questa esclusione ogni riavvio del
    // server «sveglierebbe» un turno di ieri e ne scriverebbe la risposta in
    // chat una seconda volta.
    pp.replayMute = true;
    emit(provider, pp, testo("risposta di un turno di ieri"));
    pp.replayMute = false;

    pp.replaySilent = true;
    emit(provider, pp, testo("un altro turno di ieri"));
    pp.replaySilent = false;

    expect(sveglie).toEqual([]);
  });

  test("con un handler vivo non si sveglia nessuno: è un turno normale", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken6");
    const sveglie: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { sveglie.push(sk); });

    const h = makeHandler();
    pp.streamHandler = h.handler;
    emit(provider, pp, testo("una risposta chiesta da qualcuno"));

    expect(sveglie).toEqual([]);
    expect(h.texts.join("")).toBe("una risposta chiesta da qualcuno");
  });

  /**
   * «OCCUPATA DA SÉ STESSA» NON È OCCUPATA.
   *
   * La route registra l'handler PRIMA di guidare il turno — lo fa apposta, per
   * non perdere gli eventi che arrivano durante l'attesa — quindi quando arriva
   * ad adottare lo trova già installato. Con un confronto `!== null`, ogni
   * risveglio veniva rifiutato «l'ha preso qualcun altro» e la risposta del
   * Monitor si perdeva di nuovo: dieci sveglie e zero risposte, misurato dal
   * vivo il 20/08. Si guarda CHI c'è, non SE.
   */
  test("adottare col PROPRIO handler già registrato riesce", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken-mio");
    ClaudeCodeProvider.observeWokenTurns(() => {});
    emit(provider, pp, testo("evento del monitor"));

    const h = makeHandler();
    // È esattamente ciò che fa la route un attimo prima di adottare.
    provider.registerStreamHandler("topic:woken-mio", undefined, h.handler);
    expect(provider.adoptWokenTurn("topic:woken-mio", h.handler)).toBe(true);
    // E gli eventi tenuti da parte gli arrivano comunque una volta sola.
    expect(h.texts.join("")).toBe("evento del monitor");
  });

  test("adopting with nothing held is a NO: a yes left an empty row open", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken-empty");
    expect(provider.adoptWokenTurn("topic:woken-empty", makeHandler().handler)).toBe(false);
    expect(pp.streamHandler).toBeFalsy();
  });

  test("adottare quando qualcun altro guida già è un NO, non un doppione", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken7");
    ClaudeCodeProvider.observeWokenTurns(() => {});
    emit(provider, pp, testo("evento del monitor"));

    // La corsa vera: l'utente scrive un messaggio proprio mentre il Monitor
    // consegna. Il turno umano ha già preso la sessione; il risveglio non deve
    // installarsi sopra di lui e sdoppiare la riga.
    const umano = makeHandler();
    pp.streamHandler = umano.handler;

    const risveglio = makeHandler();
    expect(provider.adoptWokenTurn("topic:woken7", risveglio.handler)).toBe(false);
    expect(pp.streamHandler).toBe(umano.handler);
    expect(risveglio.texts).toEqual([]);
  });

  test("adottare una sessione morta è un NO", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:woken8");
    ClaudeCodeProvider.observeWokenTurns(() => {});
    emit(provider, pp, testo("evento"));
    pp.alive = false;

    expect(provider.adoptWokenTurn("topic:woken8", makeHandler().handler)).toBe(false);
  });

  /**
   * A DECLINED WAKE IS NOBODY'S TURN, and it must not become the next one.
   *
   * Measured in production (topic 2d0c1101, 23/09 15:58): the server refused a
   * wake (archived topic), the held events stayed in the buffer, and the next
   * turn somebody else asked for received them on registration: its assistant
   * row opened with the spontaneous turn's text.
   */
  const result = (text: string) => ({ type: "result", subtype: "success", is_error: false, result: text, duration_ms: 10 });

  test("a declined wake never leaks into the next turn, which gets its own result", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:declined1");
    const wakes: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { wakes.push(sk); return false; });

    emit(provider, pp, testo("OLD woken answer"));
    emit(provider, pp, testo(" and more of it"));
    emit(provider, pp, result("OLD woken answer"));
    // One wake for the whole declined turn: its later lines do not reopen it.
    expect(wakes).toEqual(["topic:declined1"]);

    const h = makeHandler();
    provider.registerStreamHandler("topic:declined1", undefined, h.handler);
    emit(provider, pp, testo("NEW answer"));
    emit(provider, pp, result("NEW answer"));

    expect(h.texts.join("")).toBe("NEW answer");
    expect(h.done).toBe("NEW answer");
  });

  test("after a declined turn ends, the next spontaneous turn wakes again", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:declined2");
    const answers = [false, true];
    const wakes: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { wakes.push(sk); return answers.shift(); });

    emit(provider, pp, testo("declined turn"));
    emit(provider, pp, result("declined turn"));
    emit(provider, pp, testo("a later Monitor delivering"));

    expect(wakes).toEqual(["topic:declined2", "topic:declined2"]);
    const h = makeHandler();
    expect(provider.adoptWokenTurn("topic:declined2", h.handler)).toBe(true);
    expect(h.texts.join("")).toBe("a later Monitor delivering");
  });

  test("a message sent while the declined turn still runs waits for its end, and takes nothing of it", () => {
    // CLI 2.1.280, measured 24/09: a user message written during a spontaneous
    // turn joins it, and ONE result answers both. That merge is what put a
    // message in the middle of a turn nobody had asked for (CHAT-QUEUE-07):
    // the handler of a message not written yet no longer takes over the
    // running turn, and the send writes after that turn's result.
    const { provider, pp } = makeProviderWithStubProcess("topic:declined3");
    ClaudeCodeProvider.observeWokenTurns(() => false);

    emit(provider, pp, testo("OLD spontaneous text"));
    const h = makeHandler();
    provider.registerStreamHandler("topic:declined3", undefined, h.handler);
    expect(pp.streamHandler).toBeNull();
    emit(provider, pp, testo("BETA"));
    emit(provider, pp, result("BETA"));

    expect(h.texts.join("")).toBe("");
    expect(h.done).toBeNull();
    // The declined turn is over: the session is free for the message.
    provider.registerStreamHandler("topic:declined3", undefined, h.handler);
    expect(pp.streamHandler).toBe(h.handler);
  });

  test("a wake the server accepted but could not adopt is dropped, not inherited", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:abandoned1");
    let abandon: () => void = () => {};
    ClaudeCodeProvider.observeWokenTurns((_sk, _label, giveUp) => { abandon = giveUp; return true; });

    emit(provider, pp, testo("held for an adoption that failed"));
    // The route refused or threw: the server gives the held turn up.
    abandon();
    emit(provider, pp, testo(" still the abandoned turn"));
    emit(provider, pp, result("abandoned"));

    const h = makeHandler();
    provider.registerStreamHandler("topic:abandoned1", undefined, h.handler);
    emit(provider, pp, testo("NEW"));
    emit(provider, pp, result("NEW"));
    expect(h.texts.join("")).toBe("NEW");
    expect(h.done).toBe("NEW");
  });

  test("a spontaneous turn that ends before adoption still closes the adopted row", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:fast1");
    ClaudeCodeProvider.observeWokenTurns(() => true);

    emit(provider, pp, testo("quick"));
    emit(provider, pp, result("quick"));
    const h = makeHandler();
    expect(provider.adoptWokenTurn("topic:fast1", h.handler)).toBe(true);

    expect(h.texts.join("")).toBe("quick");
    expect(h.done).toBe("quick");
    expect(pp.streamHandler).toBeNull();
  });

  // Two notifications back to back (review of PR #151): the first wake ends
  // and the second one's lines join the same held buffer before the route
  // adopts. The drain replays them without the store reader, so the second
  // wake opened there used to take the reader's offset (its LAST line) as its
  // start: a reattach then replayed it from that line and lost the first ones.
  test("a wake opened while the previous wake's buffer drains is marked where its first line starts", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:wakes2");
    const marks: unknown[] = [];
    pp.io.writeStdin = (_data: string, mark?: string) => { marks.push(mark); };
    const wakes: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { wakes.push(sk); return true; });
    const line = (at: number, event: unknown) => { pp.lineStartOffset = at; emit(provider, pp, event); };
    const said = (id: string, text: string) => ({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text }] } });

    line(100, said("w1", "W1"));
    line(200, result("W1"));
    line(300, said("w2a", "L2a "));
    line(400, said("w2b", "L2b "));
    line(500, said("w2c", "L2c"));

    const first = makeHandler();
    expect(provider.adoptWokenTurn("topic:wakes2", first.handler, "row1")).toBe(true);
    expect(first.done).toBe("W1");
    expect(wakes).toEqual(["topic:wakes2", "topic:wakes2"]);
    const second = makeHandler();
    expect(provider.adoptWokenTurn("topic:wakes2", second.handler, "row2")).toBe(true);

    expect(second.texts.join("")).toBe("L2a L2b L2c");
    expect(marks).toEqual(["row1@100", "row2@300"]);
  });

  test("senza nessuno in ascolto il comportamento resta quello di prima", () => {
    // Sveglia esplicitamente SPENTA: l'osservatore è statico, quindi «non
    // averlo mai armato» non si ottiene non facendo niente — lo si dichiara.
    // Il provider non deve rompersi né trattenere per sempre gli eventi di una
    // sessione che nessuno adotterà.
    (ClaudeCodeProvider as unknown as { onWokenTurn: null }).onWokenTurn = null;
    const { provider, pp } = makeProviderWithStubProcess("topic:woken9");
    expect(() => emit(provider, pp, testo("nel vuoto"))).not.toThrow();
    expect(pp.streamHandler).toBeNull();
  });
});

/**
 * A BACKGROUND AGENT'S LINES ARE NOT A TURN (card C9, chat 3019832f, 25/09).
 *
 * The real CLI, recorded (`claude/background-work.fixture.ts`): after the
 * `result` of the turn that launched it, a background Agent keeps printing on
 * the same stdout with `parent_tool_use_id`. The first of those lines used to
 * wake a turn nobody opened: an empty row that only the agent's end could
 * close, which the stall judge later found "stuck" and recycled, killing the
 * agent. The CLI's own wakes start on a line of the MODEL, after `system/init`.
 * @covers MONITOR-02
 */
describe("claude-code · a background agent's lines open no turn", () => {
  afterEach(() => { ClaudeCodeProvider.observeWokenTurns(() => false); });

  test("replaying the recorded session: every wake starts on a line of the model, and each gets its own result", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:bgwork1");
    const events = recordedBackgroundSession();
    const wakes: Array<{ triggeredBy: string | null; h: ReturnType<typeof makeHandler> }> = [];
    let i = 0;
    ClaudeCodeProvider.observeWokenTurns((sk) => {
      const h = makeHandler();
      wakes.push({ triggeredBy: readParentToolUseId(events[i]), h });
      // Adopted on the spot, the way the route answers once its row exists.
      provider.adoptWokenTurn(sk, h.handler);
    });
    // The turn the person sent, driven as a send drives it.
    const sent = makeHandler();
    pp.streamHandler = sent.handler;
    for (i = 0; i < events.length; i++) emit(provider, pp, events[i]);

    expect(sent.done).toBe("Launched.");
    const laterResults = events.filter((e) => e.type === "result").slice(1).map((e) => String(e.result));
    expect(laterResults).toHaveLength(7);
    // No wake was opened by the agent: before the fix the first one was, at the
    // agent's first line after "Launched.".
    expect(wakes.map((w) => w.triggeredBy)).toEqual(laterResults.map(() => null));
    // And each real wake closed on its own answer, none left open.
    expect(wakes.map((w) => w.h.done)).toEqual(laterResults);
    expect(pp.streamHandler).toBeNull();
    expect(pp.wokenBuffer ?? null).toBeNull();
  });

  test("the agent's lines between two turns wake nobody and open no row", () => {
    const { provider, pp } = makeProviderWithStubProcess("topic:bgwork2");
    const events = recordedBackgroundSession();
    const sveglie: string[] = [];
    ClaudeCodeProvider.observeWokenTurns((sk) => { sveglie.push(sk); return false; });
    const firstResult = events.findIndex((e) => e.type === "result");
    const nextInit = events.findIndex((e, idx) => idx > firstResult && e.type === "system" && e.subtype === "init");
    const between = events.slice(firstResult + 1, nextInit);
    // The window really is the agent talking, with no line of the model in it.
    expect(between.some((e) => readParentToolUseId(e) !== null)).toBe(true);
    expect(between.filter((e) => e.type === "assistant" && readParentToolUseId(e) === null)).toEqual([]);

    pp.streamHandler = makeHandler().handler;
    for (const e of events.slice(0, firstResult + 1)) emit(provider, pp, e);
    for (const e of between) emit(provider, pp, e);

    expect(sveglie).toEqual([]);
    expect(pp.wokenBuffer ?? null).toBeNull();
    expect(pp.declinedTurn ?? false).toBe(false);
  });
});

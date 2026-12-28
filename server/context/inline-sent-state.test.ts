/**
 * inline-sent-state — la memoria di cosa la sessione CLI possiede già.
 *
 * I casi che contano non sono "ricorda": sono i due in cui DEVE dimenticare
 * (sessione nuova, compattazione) e quello in cui deve disfare (invio fallito).
 * Sbagliare per eccesso costa ~2k token una volta; sbagliare per difetto lascia
 * un modello che non sa in che progetto si trova.
 *
 * @covers CTX-DEDUP-02
 *
 * The sent-state is valid only for the CURRENT CLI conversation.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  __clearInlineSentStateForTests,
  getInlineSentState,
  hashSlot,
  inlineScope,
  markInlineSent,
  rekeyInlineSent,
  getPinnedContext,
} from "./inline-sent-state";

const KEY = "topic:abc";

beforeEach(() => __clearInlineSentStateForTests());

describe("hashSlot", () => {
  test("stesso contenuto → stesso hash, contenuto diverso → hash diverso", () => {
    expect(hashSlot("ciao")).toBe(hashSlot("ciao"));
    expect(hashSlot("ciao")).not.toBe(hashSlot("ciao "));
  });
});

describe("inlineScope", () => {
  test("cambia con la sessione CLI e con il numero di compattazioni", () => {
    expect(inlineScope("s1", 0)).toBe(inlineScope("s1", 0));
    expect(inlineScope("s1", 0)).not.toBe(inlineScope("s2", 0));
    expect(inlineScope("s1", 0)).not.toBe(inlineScope("s1", 1));
  });

  test("una sessione CLI ancora sconosciuta ha comunque uno scope stabile", () => {
    expect(inlineScope(null, 0)).toBe(inlineScope(undefined, 0));
  });
});

describe("getInlineSentState / markInlineSent", () => {
  test("uno slot marcato viene ritrovato con il suo hash", () => {
    const scope = inlineScope("s1", 0);
    markInlineSent(KEY, scope, [{ slot: "template", hash: "aaa" }]);
    expect(getInlineSentState(KEY, scope).get("template")).toBe("aaa");
  });

  test("una sessione mai vista è vuota", () => {
    expect(getInlineSentState("topic:mai-visto", inlineScope("s1", 0)).size).toBe(0);
  });

  test("il mark SOSTITUISCE lo stato: uno slot assente dalla lista esce", () => {
    const scope = inlineScope("s1", 0);
    markInlineSent(KEY, scope, [
      { slot: "template", hash: "aaa" },
      { slot: "plan-mode", hash: "bbb" },
    ]);
    markInlineSent(KEY, scope, [{ slot: "template", hash: "aaa" }]);
    const state = getInlineSentState(KEY, scope);
    expect(state.get("template")).toBe("aaa");
    expect(state.has("plan-mode")).toBe(false);
  });

  test("una sessione CLI nuova azzera tutto", () => {
    markInlineSent(KEY, inlineScope("s1", 0), [{ slot: "template", hash: "aaa" }]);
    expect(getInlineSentState(KEY, inlineScope("s2", 0)).size).toBe(0);
  });

  test("una compattazione azzera tutto", () => {
    markInlineSent(KEY, inlineScope("s1", 0), [{ slot: "template", hash: "aaa" }]);
    expect(getInlineSentState(KEY, inlineScope("s1", 1)).size).toBe(0);
  });
});

describe("rollback", () => {
  test("un invio fallito riporta lo stato esattamente a com'era", () => {
    const scope = inlineScope("s1", 0);
    markInlineSent(KEY, scope, [{ slot: "template", hash: "aaa" }]);

    const undo = markInlineSent(KEY, scope, [
      { slot: "template", hash: "aaa" },
      { slot: "memory", hash: "ccc" },
    ]);
    expect(getInlineSentState(KEY, scope).size).toBe(2);

    undo();
    const state = getInlineSentState(KEY, scope);
    expect(state.size).toBe(1);
    expect(state.get("template")).toBe("aaa");
  });

  test("il rollback del PRIMO turno riporta la sessione a sconosciuta", () => {
    const scope = inlineScope("s1", 0);
    const undo = markInlineSent(KEY, scope, [{ slot: "template", hash: "aaa" }]);
    undo();
    expect(getInlineSentState(KEY, scope).size).toBe(0);
  });

  /** @covers CTX-STABLE-02 */
  test("rollback restores the pinned shared context too", () => {
    const scope = inlineScope("s1", 0, 1);
    markInlineSent(KEY, scope, [{ slot: "user-memory", hash: "aaa" }], "PINNED");
    const rebuilt = inlineScope("s1", 0, 2);
    markInlineSent(KEY, rebuilt, [{ slot: "user-memory", hash: "bbb" }], "OTHER")();
    expect(getPinnedContext(KEY, scope)).toBe("PINNED");
  });

  /** @covers CTX-STABLE-02 */
  test("after a compaction a document that was never corrected is known, a corrected one is sent again", () => {
    const at = inlineScope("s1", 0, 1);
    const after = inlineScope("s1", 1, 1);
    markInlineSent(KEY, at, [{ slot: "skills", hash: "sss" }, { slot: "user-memory", hash: "aaa" }], "PINNED");
    markInlineSent(KEY, at, [{ slot: "skills", hash: "sss" }, { slot: "user-memory", hash: "bbb" }], "PINNED");
    // Back to the pinned text: the history still holds "bbb", so it goes again.
    markInlineSent(KEY, at, [{ slot: "skills", hash: "sss" }, { slot: "user-memory", hash: "aaa" }], "PINNED");
    const known = getInlineSentState(KEY, after);
    expect(known.get("skills")).toBe("sss");
    expect(known.get("user-memory")).not.toBe("aaa");
    expect(getPinnedContext(KEY, after)).toBe("PINNED");
    expect(getPinnedContext(KEY, inlineScope("s1", 1, 2))).toBeUndefined();
  });

  test("il rollback non intacca le altre sessioni", () => {
    const scope = inlineScope("s1", 0);
    markInlineSent("topic:altro", scope, [{ slot: "template", hash: "zzz" }]);
    markInlineSent(KEY, scope, [{ slot: "template", hash: "aaa" }])();
    expect(getInlineSentState("topic:altro", scope).get("template")).toBe("zzz");
  });
});

describe("rekey — il primo turno compone lo scope prima che l'id esista", () => {
  // La riga di `claude_code_sessions` nasce DENTRO la prima sendChat (la crea lo
  // spawn), quindi la route marca sotto "(none)#0". Senza rekey, al turno 2 lo
  // scope non combacia, la mappa viene buttata e il preambolo intero riparte una
  // seconda volta — restando poi nella conversazione CLI per sempre.
  test("sposta lo stato allo scope definitivo senza perderlo", () => {
    const iniziale = inlineScope(null, 0);
    const definitivo = inlineScope("uuid-1", 0);
    markInlineSent(KEY, iniziale, [{ slot: "template", hash: "aaa" }]);

    rekeyInlineSent(KEY, iniziale, definitivo);

    expect(getInlineSentState(KEY, definitivo).get("template")).toBe("aaa");
    expect(getInlineSentState(KEY, iniziale).size).toBe(0);
  });

  test("no-op se lo stato non è più sotto lo scope di partenza", () => {
    const altro = inlineScope("uuid-altro", 0);
    markInlineSent(KEY, altro, [{ slot: "template", hash: "aaa" }]);
    rekeyInlineSent(KEY, inlineScope(null, 0), inlineScope("uuid-1", 0));
    expect(getInlineSentState(KEY, altro).get("template")).toBe("aaa");
  });

  test("no-op su sessione sconosciuta e su scope identico", () => {
    rekeyInlineSent("topic:mai-visto", inlineScope(null, 0), inlineScope("uuid-1", 0));
    expect(getInlineSentState("topic:mai-visto", inlineScope("uuid-1", 0)).size).toBe(0);

    const s = inlineScope("uuid-1", 0);
    markInlineSent(KEY, s, [{ slot: "template", hash: "aaa" }]);
    rekeyInlineSent(KEY, s, s);
    expect(getInlineSentState(KEY, s).get("template")).toBe("aaa");
  });

  test("a known session replaced at the end of the turn takes nothing along", () => {
    // `/clear` right after the answer: the new session never saw the context.
    const before = inlineScope("uuid-1", 0);
    markInlineSent(KEY, before, [{ slot: "template", hash: "aaa" }]);
    for (const after of [inlineScope("uuid-2", 0), inlineScope(null, 0)]) {
      rekeyInlineSent(KEY, before, after);
      expect(getInlineSentState(KEY, after).size).toBe(0);
    }
  });

});

describe("capienza e reset", () => {
  test("oltre il cap sfratta le vecchie ma tiene quella appena scritta", () => {
    const scope = inlineScope("s1", 0);
    for (let i = 0; i < 300; i++) {
      markInlineSent(`topic:${i}`, scope, [{ slot: "template", hash: `h${i}` }]);
    }
    // L'ultima c'è sempre; la prima è uscita.
    expect(getInlineSentState("topic:299", scope).get("template")).toBe("h299");
    expect(getInlineSentState("topic:0", scope).size).toBe(0);
  });
});

describe("rekey — mai attraverso una compattazione", () => {
  // Il bug che questa guardia chiude: `sendChat` risolve a FINE turno, mentre
  // un'auto-compattazione arriva a METÀ. Ricalcolando lo scope nel `.then` si
  // otteneva `uuid#N+1`, e spostarci la mappa dichiarava "questi slot sono già in
  // conversazione" su una conversazione appena diventata un riassunto: dal turno
  // dopo il preambolo non ripartiva più.
  test("un conteggio di compattazioni diverso NON ri-chiava", () => {
    const prima = inlineScope(null, 0);
    markInlineSent(KEY, prima, [{ slot: "template", hash: "aaa" }]);

    // Durante il turno è arrivata una compattazione: lo scope target ha #1.
    rekeyInlineSent(KEY, prima, inlineScope("uuid-1", 1));

    // Lo stato NON si è spostato: al turno dopo verrà scartato e il preambolo riparte.
    expect(getInlineSentState(KEY, inlineScope("uuid-1", 1)).size).toBe(0);
    expect(getInlineSentState(KEY, prima).get("template")).toBe("aaa");
  });

  test("a pari conteggio ri-chiava, che è il caso per cui esiste", () => {
    const prima = inlineScope(null, 3);
    markInlineSent(KEY, prima, [{ slot: "template", hash: "aaa" }]);
    rekeyInlineSent(KEY, prima, inlineScope("uuid-1", 3));
    expect(getInlineSentState(KEY, inlineScope("uuid-1", 3)).get("template")).toBe("aaa");
  });

  test("il preambolo riparte davvero dopo una compattazione a metà turno", () => {
    // La catena completa, come la vive la route.
    const atSend = inlineScope(null, 0);
    markInlineSent(KEY, atSend, [{ slot: "template", hash: "aaa" }, { slot: "prompt", hash: "bbb" }]);
    rekeyInlineSent(KEY, atSend, inlineScope("uuid-1", 1)); // compattazione arrivata
    // Turno successivo: la route compone lo scope col conteggio nuovo.
    const nextTurn = getInlineSentState(KEY, inlineScope("uuid-1", 1));
    expect(nextTurn.size).toBe(0); // nessuno slot creduto "già inviato"
  });
});

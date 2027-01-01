/**
 * IL PONTE, guidato con la macchina VERA dall'altra parte.
 *
 * ── PERCHÉ NON BASTA UN FINTO PER OGNI CAPO ─────────────────────────────────
 * Perché ciò che si sta provando è che due capi scritti separatamente si
 * capiscono. Qui il capo della macchina è `creaProxyTubo` — lo stesso codice
 * che gira in produzione, riga per riga — e il capo ospite è il ponte del
 * Worker. L'unica cosa finta è il contorno: la socket fra i due, e la porta
 * locale che la macchina rigioca. Se uno dei due cominciasse a dipendere da un
 * campo che il formato non promette, l'altro smetterebbe di capirlo e questi
 * test diventerebbero rossi.
 *
 * ── LA POMPA ────────────────────────────────────────────────────────────────
 * Non c'è nessuna rete: i messaggi restano in due code e li si travasa a mano,
 * finché la richiesta non è finita. Vuol dire che l'ordine è quello vero (una
 * socket consegna in ordine) e che nessun test dipende da un tempo.
 *
 * @covers RELAY-E2E-06, RELAY-E2E-07, RELAY-E2E-09, RELAY-E2E-14, RELAY-05
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "./src/worker";
import { SessioneRelay } from "./src/relay-do";
import { creaPonte, SID_PONTE } from "./src/ponte";
import { creaProxyTubo } from "../scripts/lib/relay-client";
import {
  leggiFramePayload, scriviFrame, TUBO_LIMITE_CLOUDFLARE,
} from "../shared/relay-protocol";
import { GENERE_RISPOSTA, scriviTesta } from "../shared/relay-http";

// ───────────────────────────────────────────────────────────────────────────
// IL CONTORNO FINTO
// ───────────────────────────────────────────────────────────────────────────

/** La socket della macchina, vista dal Durable Object. */
class SocketFinta {
  inviati: string[] = [];
  chiusa = false;
  readyState: number = WebSocket.OPEN;
  /**
   * LANCIA dopo la chiusura, come fa il runtime vero.
   *
   * Non è pignoleria: `getWebSockets()` restituisce i socket REGISTRATI, e fra
   * la chiusura di un filo e la consegna di `webSocketClose` c'è una finestra
   * in cui l'oggetto è ancora nell'elenco e `send()` solleva «Can't call
   * WebSocket send() after close()». Con una finta che ingoia tutto quella
   * finestra qui dentro non esiste, e infatti 111 test erano verdi mentre in
   * produzione OGNI `GET /` rispondeva 500 (Cloudflare 1101).
   */
  send(d: string): void {
    if (this.chiusa) throw new TypeError("Can't call WebSocket send() after close().");
    this.inviati.push(d);
  }
  close(): void { this.chiusa = true; this.readyState = WebSocket.CLOSED; }
}

/** Lo stato del Durable Object, ridotto a ciò che il relay usa: i TAG sono
 *  l'unica memoria, com'è sotto ibernazione. */
class StatoFinto {
  private tag = new Map<SocketFinta, string[]>();
  private valori = new Map<string, unknown>();
  storage = {
    get: async <T>(key: string) => this.valori.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { this.valori.set(key, value); },
  };
  acceptWebSocket(ws: SocketFinta, tags: string[] = []): void { this.tag.set(ws, tags); }
  getWebSockets(tag?: string): SocketFinta[] {
    return [...this.tag.keys()].filter((w) => tag === undefined || (this.tag.get(w) ?? []).includes(tag));
  }
  getTags(ws: SocketFinta): string[] { return this.tag.get(ws) ?? []; }
  dimentica(ws: SocketFinta): void { this.tag.delete(ws); }
}

type StatoDelDO = ConstructorParameters<typeof SessioneRelay>[0];

/** Ciò che la macchina si è vista arrivare sulla sua porta locale. */
interface Arrivata {
  metodo: string;
  percorso: string;
  intestazioni: Record<string, string>;
  corpo: Uint8Array;
}

interface OpzioniScena {
  /** Cosa risponde la porta locale della macchina. */
  servi?: (a: Arrivata) => Response | Promise<Response>;
  /** La porta dedicata non è configurata: la macchina rifiuta in modo
   *  dichiarato invece di rigiocare da nessuna parte. */
  senzaPorta?: boolean;
  /** La macchina non è collegata affatto. */
  senzaMacchina?: boolean;
}

function scena(o: OpzioniScena = {}) {
  const stato = new StatoFinto();
  let oggetto = new SessioneRelay(stato as unknown as StatoDelDO);
  const host = new SocketFinta();
  if (!o.senzaMacchina) stato.acceptWebSocket(host, ["host"]);

  const arrivate: Arrivata[] = [];
  /** Ciò che la macchina manda verso il relay, in attesa di essere travasato. */
  const daMacchina: Array<{ sid: string; payload: string }> = [];
  /** Ogni busta uscita dal Durable Object verso la macchina, per misurarle. */
  const versoMacchinaViste: string[] = [];

  const proxy = creaProxyTubo({
    portaTunnel: o.senzaPorta ? null : 3334,
    invia: (sid, payload) => { daMacchina.push({ sid, payload }); },
    fetchLocale: (async (u: unknown, init: RequestInit = {}) => {
      const url = new URL(String(u));
      const intestazioni: Record<string, string> = {};
      for (const [n, v] of (init.headers as Headers) ?? new Headers()) intestazioni[n] = v;
      const b = init.body;
      const corpo = b === undefined || b === null
        ? new Uint8Array()
        : typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b as Uint8Array);
      const a: Arrivata = { metodo: init.method ?? "GET", percorso: `${url.pathname}${url.search}`, intestazioni, corpo };
      arrivate.push(a);
      return o.servi ? await o.servi(a) : new Response("ok");
    }) as unknown as typeof fetch,
  });

  /** Il Durable Object ha parlato: la macchina lo riceve, come fa il client
   *  vero (`creaRelayClient.gestisci`). */
  function versoMacchina(): void {
    while (host.inviati.length > 0) {
      const raw = host.inviati.shift()!;
      versoMacchinaViste.push(raw);
      const m = JSON.parse(raw) as { t: string; to?: string; payload?: string; sessionId?: string };
      if (m.t === "to-guest" && typeof m.to === "string" && typeof m.payload === "string") {
        const fr = leggiFramePayload(m.payload);
        if (fr) proxy.riceviFrame(m.to, fr);
        continue;
      }
      if (m.t === "guest-left" && typeof m.sessionId === "string") proxy.ospiteUscito(m.sessionId);
    }
  }

  /** …e il contrario. */
  async function versoPonte(): Promise<void> {
    while (daMacchina.length > 0) {
      const b = daMacchina.shift()!;
      await oggetto.webSocketMessage(
        host as unknown as WebSocket,
        JSON.stringify({ t: "to-guest", to: b.sid, payload: b.payload }),
      );
    }
  }

  /**
   * Aspetta una risposta travasando i messaggi.
   *
   * Se non arriva si SOLLEVA invece di restare appesi: un test che scade dopo
   * cinque secondi racconta «lento», un errore racconta «non è arrivata».
   */
  async function conPompa<T>(p: Promise<T>): Promise<T> {
    let fatto = false;
    void p.then(() => { fatto = true; }, () => { fatto = true; });
    for (let i = 0; i < 3000 && !fatto; i++) {
      versoMacchina();
      await versoPonte();
      await new Promise((r) => setTimeout(r, 0));
    }
    if (!fatto) throw new Error("nessuna risposta dal ponte: la pompa si e' fermata");
    return p;
  }

  const env = {
    SESSIONE: {
      idFromName: (nome: string) => ({ nome }),
      get: () => ({ fetch: (r: Request) => oggetto.fetch(r) }),
    },
  } as unknown as Parameters<typeof worker.fetch>[1];

  return {
    stato, host, arrivate, versoMacchinaViste, proxy, conPompa, versoMacchina, versoPonte,
    /** Una richiesta come la manda un browser. */
    chiedi: (percorso: string, init?: RequestInit) =>
      conPompa(worker.fetch(new Request(`https://relay.test${percorso}`, init), env)),
    /** La stessa cosa, ma senza aspettare: serve a guardare cosa succede
     *  MENTRE è in volo. */
    avvia: (percorso: string, init?: RequestInit) =>
      worker.fetch(new Request(`https://relay.test${percorso}`, init), env),
    /** L'istanza è stata sfrattata dalla memoria: ne nasce una nuova sullo
     *  stesso stato, che è esattamente ciò che fa l'ibernazione. */
    sfratta: () => { oggetto = new SessioneRelay(stato as unknown as StatoDelDO); },
    /** Una richiesta consegnata al Durable Object senza passare dal Worker: è
     *  il solo modo di guardare cosa fa lui quando l'instradamento non lo ha
     *  già deciso. */
    diretto: (percorso: string, init?: RequestInit) =>
      conPompa(oggetto.fetch(new Request(`https://relay.test${percorso}`, init))),
    chiudiMacchina: () => oggetto.webSocketClose(host as unknown as WebSocket),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// LA PORTA D'INGRESSO
// ───────────────────────────────────────────────────────────────────────────

describe("ponte · una richiesta del browser attraversa il tubo", () => {
  it("metodo, percorso, query e corpo arrivano alla macchina; stato, intestazioni e corpo tornano indietro", async () => {
    const s = scena({
      servi: () => new Response("ciao", {
        status: 201,
        headers: { "content-type": "text/plain; charset=utf-8", "x-prova": "uno" },
      }),
    });

    const r = await s.chiedi("/i/inst-1/api/topics?q=uno&b=due", {
      method: "POST",
      headers: { "x-mio": "abc" },
      body: "corpo della domanda",
    });

    expect(r.status).toBe(201);
    expect(await r.text()).toBe("ciao");
    expect(r.headers.get("x-prova")).toBe("uno");
    expect(r.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    expect(s.arrivate).toHaveLength(1);
    const a = s.arrivate[0]!;
    expect(a.metodo).toBe("POST");
    // Il percorso rigiocato è ciò che resta DOPO l'installazione, con la query
    // intatta: `/i/inst-1` è l'indirizzo del ponte, non un pezzo del sito.
    expect(a.percorso).toBe("/api/topics?q=uno&b=due");
    expect(new TextDecoder().decode(a.corpo)).toBe("corpo della domanda");
    expect(a.intestazioni["x-mio"]).toBe("abc");
  });

  it("un corpo più grande di un frame viaggia A PEZZI, nei due versi, e nessuna busta sfonda il tetto per messaggio", async () => {
    // 250 KiB: più di `TUBO_BYTE_PER_FRAME` (96 KiB) in tutti e due i versi,
    // quindi sia la domanda sia la risposta devono spezzarsi davvero.
    const su = "s".repeat(250 * 1024);
    const giu = new Uint8Array(250 * 1024).map((_, i) => i % 251);
    const s = scena({ servi: () => new Response(giu) });

    const r = await s.chiedi("/i/inst-1/upload", { method: "PUT", body: su });

    expect(r.status).toBe(200);
    const tornato = new Uint8Array(await r.arrayBuffer());
    expect(tornato.length).toBe(giu.length);
    expect(tornato).toEqual(giu);
    expect(new TextDecoder().decode(s.arrivate[0]!.corpo)).toBe(su);

    // Controllo POSITIVO che i pezzi ci sono davvero: un corpo così non entra
    // in un frame solo, quindi le buste verso la macchina devono essere più di
    // una — se un giorno il ponte smettesse di spezzare, questo si accorgerebbe.
    const buste = s.versoMacchinaViste.filter((b) => b.includes('"to-guest"'));
    expect(buste.length).toBeGreaterThan(2);
    // …e nessuna sfiora il tetto per messaggio del Durable Object.
    const piuGrossa = Math.max(...buste.map((b) => b.length));
    expect(piuGrossa).toBeLessThan(TUBO_LIMITE_CLOUDFLARE);
    expect(piuGrossa).toBeLessThan(400 * 1024);
  });

  it("le intestazioni della risposta che compaiono più volte non si perdono", async () => {
    // È il caso che morde: un oggetto ne terrebbe una sola, e quella persa
    // sarebbe proprio quella che fa entrare un dispositivo appaiato.
    const s = scena({
      servi: () => {
        const h = new Headers();
        h.append("set-cookie", "a=1; Path=/; HttpOnly");
        h.append("set-cookie", "b=2; Path=/; HttpOnly");
        return new Response("ok", { headers: h });
      },
    });
    const r = await s.chiedi("/i/inst-1/api/entra");
    expect(r.headers.getSetCookie?.() ?? []).toEqual([
      "a=1; Path=/; HttpOnly",
      "b=2; Path=/; HttpOnly",
    ]);
  });

  it("il cookie di una installazione non finisce addosso alle altre", async () => {
    // (vedi anche il caso «la radice CON il biscotto» più sotto: è la strada
    //  che l'app percorre davvero a ogni richiesta, e non passava di qui)
    // L'OBIETTIVO non è cambiato: il gettone di sessione di una installazione
    // non deve finire in mano a un'altra collegata allo stesso relay. È
    // cambiato il MECCANISMO, e questo test ora prova l'obiettivo invece della
    // sua vecchia implementazione.
    //
    // Prima si confinava il cookie a `Path=/i/<id>/`, ed era giusto finché
    // l'app viveva là sotto. Da `7cf2b9686` il prefisso è solo un ingresso:
    // deposita `topics_inst` e rimanda a `/`, dove l'app resta. Un cookie
    // confinato al prefisso non tornava più, quindi un telefono appena
    // approvato restava «non appaiato» per sempre — visto sul relay vero il
    // 21/08/2026.
    //
    // Ora la sessione vive su `/`, e a tenere separate le installazioni è la
    // porta d'INGRESSO: il ponte non consegna a questa macchina i cookie di
    // chi sta guardando un'altra.
    const s = scena({
      servi: () => {
        const h = new Headers();
        h.append("set-cookie", "topics_device=t0k; HttpOnly; SameSite=Lax; Path=/; Max-Age=60");
        // Il verso che si rompe in silenzio: senza `Path` il browser userebbe
        // la CARTELLA della richiesta (`/i/inst-1/api`), e il cookie non
        // tornerebbe più su `/`, dove sta l'app.
        h.append("set-cookie", "senza=1; HttpOnly");
        // Anche una strada più stretta della radice non torna dove serve.
        h.append("set-cookie", "stretto=2; Path=/api/media");
        return new Response("ok", { headers: h });
      },
    });
    const r = await s.chiedi("/i/inst-1/api/entra");
    expect(r.headers.getSetCookie?.() ?? []).toEqual([
      "topics_device=t0k; HttpOnly; SameSite=Lax; Path=/; Max-Age=60",
      "senza=1; HttpOnly; Path=/",
      "stretto=2; Path=/",
    ]);
  });

  it("i cookie di un'ALTRA installazione non arrivano a questa macchina", async () => {
    // Il difetto vero, ora chiuso dal lato giusto. Con la sessione su `/` il
    // browser la manda a ogni percorso dell'origine, quindi anche a
    // `/i/<un'altra>/…`: consegnarla vorrebbe dire mostrare a una macchina il
    // gettone di un'altra, che può rigiocarlo verso la vittima.
    const s = scena({ servi: () => new Response("ok") });

    // Il browser dichiara di star guardando inst-2, e bussa a inst-1.
    await s.chiedi("/i/inst-1/api/x", {
      headers: { cookie: "topics_inst=inst-2; topics_device=segreto-di-inst-2" },
    });
    const visto = s.arrivate[0]!.intestazioni["cookie"] ?? "";
    expect(visto).not.toContain("segreto-di-inst-2");
    // La dichiarazione di CHI sta guardando passa: non è un segreto, la scrive
    // il relay, ed è ciò che permette di sapere di chi sono gli altri.
    expect(visto).toContain("topics_inst=inst-2");

    // …e quando il browser guarda proprio questa, i suoi cookie passano interi:
    // senza questa direzione, «non passa niente» supererebbe il test qui sopra
    // e romperebbe ogni sessione.
    await s.chiedi("/i/inst-1/api/x", {
      headers: { cookie: "topics_inst=inst-1; topics_device=mio" },
    });
    expect(s.arrivate[1]!.intestazioni["cookie"] ?? "").toContain("topics_device=mio");
  });

  it("un rimando relativo resta dentro il ponte; uno assoluto non si tocca", async () => {
    const s = scena({
      servi: (a) => new Response(null, {
        status: 302,
        headers: { location: a.percorso === "/vai" ? "/login?next=/vai" : "https://altro.example/x" },
      }),
    });
    const dentro = await s.chiedi("/i/inst-1/vai");
    expect(dentro.status).toBe(302);
    expect(dentro.headers.get("location")).toBe("/i/inst-1/login?next=/vai");

    const fuori = await s.chiedi("/i/inst-1/altrove");
    expect(fuori.headers.get("location")).toBe("https://altro.example/x");
  });

  it("uno stato che non può avere un corpo non ne riceve uno, nemmeno se di là ce n'era", async () => {
    // `new Response(corpo, { status: 304 })` è un'eccezione e non una risposta:
    // uno stato «senza corpo» con dentro dei byte fa cadere il Worker, e
    // cadrebbe SOLO sulla risposta che quel corpo ce l'ha per sbaglio — cioè
    // in produzione, su un caso che nessuno aveva provato. Qui la macchina lo
    // manda apposta.
    const s = scena({ servi: () => new Response("byte che non devono passare", { status: 304 }) });
    const r = await s.chiedi("/i/inst-1/api/niente");
    expect(r.status).toBe(304);
    expect(await r.text()).toBe("");

    const vuoto = scena({ servi: () => new Response(null, { status: 204 }) });
    const v = await vuoto.chiedi("/i/inst-1/api/niente", { method: "DELETE" });
    expect(v.status).toBe(204);
    expect(await v.text()).toBe("");
  });

  it("una HEAD torna senza corpo, con le sue intestazioni", async () => {
    const s = scena({ servi: () => new Response("corpo che non deve tornare", { headers: { "x-c": "1" } }) });
    const r = await s.chiedi("/i/inst-1/api/x", { method: "HEAD" });
    expect(r.status).toBe(200);
    expect(r.headers.get("x-c")).toBe("1");
    expect(await r.text()).toBe("");
  });

  it("un metodo che non si porta si dice, invece di morire più in là", async () => {
    const s = scena();
    const r = await s.chiedi("/i/inst-1/api/x", { method: "PROPFIND" });
    expect(r.status).toBe(405);
    expect(await r.text()).toContain("method");
    // …e non è nemmeno arrivato alla macchina.
    expect(s.arrivate).toHaveLength(0);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// QUANDO NON SI PUÒ SERVIRE, LO SI DICE
// ───────────────────────────────────────────────────────────────────────────

describe("ponte · un guasto si legge, e non resta appeso", () => {
  it("macchina spenta = 503 con una frase, non un'attesa", async () => {
    const spenta = scena({ senzaMacchina: true });
    const r = await spenta.chiedi("/i/inst-1/api/topics");
    expect(r.status).toBe(503);
    expect(await r.text()).toContain("not connected");

    // Controllo POSITIVO: lo stesso indirizzo, con la macchina collegata,
    // risponde — quindi il 503 dice «spenta» e non «questa porta non esiste».
    const accesa = scena();
    expect((await accesa.chiedi("/i/inst-1/api/topics")).status).toBe(200);
  });

  it("la macchina se ne va MENTRE la richiesta è in volo: si risponde subito", async () => {
    // Senza questo, la scheda del browser girerebbe fino alla scadenza per
    // dire alla fine una cosa che si sapeva già.
    let mai: (() => void) | null = null;
    const s = scena({ servi: () => new Promise<Response>(() => { mai = () => {}; }) });
    const p = s.avvia("/i/inst-1/api/lento");
    // Si fa arrivare la domanda alla macchina, poi le si taglia il filo.
    for (let i = 0; i < 5; i++) { s.versoMacchina(); await s.versoPonte(); await new Promise((r) => setTimeout(r, 0)); }
    expect(s.arrivate).toHaveLength(1);
    expect(mai).not.toBeNull();
    await s.chiudiMacchina();
    const r = await s.conPompa(p);
    expect(r.status).toBe(502);
  });

  it("senza porta dedicata la macchina rifiuta, e il rifiuto arriva al browser così com'è", async () => {
    const s = scena({ senzaPorta: true });
    const r = await s.chiedi("/i/inst-1/api/topics");
    expect(r.status).toBe(503);
    expect(await r.json()).toEqual({ error: "remote-access-not-configured" });
  });

  it("una risposta che non arriva scade in 504, e di là si rinuncia davvero", async () => {
    // Sul ponte nudo, senza Durable Object: è il solo modo di guardare la
    // scadenza senza aspettare mezzo minuto.
    const inviati: string[] = [];
    const p = creaPonte({ invia: (x) => inviati.push(x), scadenzaMs: 5 });
    const r = await p.servi(new Request("https://x/api/y"), "/api/y", "/i/x");
    expect(r.status).toBe(504);
    expect(await r.text()).toContain("in time");
    expect(p.inAttesa()).toBe(0);

    // …e la rinuncia è stata DETTA, non solo pensata: senza l'ultimo frame la
    // macchina continuerebbe a leggere e a mandare un corpo che non ha più
    // dove andare, e la corsia resterebbe aperta su un capo che non c'è più.
    const apertura = leggiFramePayload(inviati[0]!);
    expect(apertura).not.toBeNull();
    expect(leggiFramePayload(inviati[inviati.length - 1]!)).toEqual({
      f: "reset", s: apertura!.s, motivo: "aborted",
    });
  });

  it("chi ha chiesto se ne va PRIMA della risposta: di là si smette di servirla", async () => {
    // Una pagina che cambia mentre un'immagine sta ancora arrivando è il caso
    // normale, non l'eccezione. Senza dirlo, la macchina continua a leggere un
    // corpo che non ha più dove andare, e la corsia resta occupata fino alla
    // scadenza: mezzo minuto di lavoro fatto per nessuno, moltiplicato per ogni
    // richiesta che una pagina lascia a metà.
    //
    // La scadenza è LUNGA di proposito: così ciò che sveglia la richiesta può
    // essere solo la rinuncia, e non la clessidra che si è mangiata il caso.
    //
    // COSA NON PROVA: che il segnale ARRIVI fin qui in produzione. Qui l'
    // `AbortController` lo costruiamo noi e lo consegniamo a mano, saltando il
    // salto vero — `worker.ts` che gira la richiesta al Durable Object con
    // `env.SESSIONE.get(id).fetch(req)`, dove il segnale si perde se non è
    // dichiarato `request_signal_passthrough`. Quel tratto lo presidia
    // `relay-contract.test.ts` («il segnale deve ARRIVARE al ponte»), ed è là
    // che va guardato se un giorno in produzione questa rinuncia non succede.
    const inviati: string[] = [];
    const p = creaPonte({ invia: (x) => inviati.push(x), scadenzaMs: 60_000 });

    const andato = new AbortController();
    const attesa = p.servi(
      new Request("https://x/api/lento", { signal: andato.signal }),
      "/api/lento", "/i/x",
    );
    await new Promise((res) => setTimeout(res, 0));

    // Controllo POSITIVO: la richiesta è partita davvero, e sta aspettando.
    const apertura = leggiFramePayload(inviati[0]!);
    expect(apertura).not.toBeNull();
    expect(p.inAttesa()).toBe(1);

    andato.abort();
    const r = await attesa;
    expect(r.status).toBe(499);
    expect(p.inAttesa()).toBe(0);

    // …e la rinuncia è stata DETTA, non solo pensata.
    expect(leggiFramePayload(inviati[inviati.length - 1]!)).toEqual({
      f: "reset", s: apertura!.s, motivo: "aborted",
    });
  });

  it("una richiesta già abbandonata quando arriva non parte nemmeno appesa", async () => {
    // Il runtime può consegnare una richiesta il cui segnale è GIÀ interrotto:
    // chi ha bussato se n'è andato prima che toccasse a noi. Restare in attesa
    // per mezzo minuto sarebbe la stessa perdita, solo più difficile da vedere.
    //
    // Come sopra: il segnale è costruito qui, quindi questo prova la reazione,
    // non il transito Worker→DO. Quello lo tiene `relay-contract.test.ts`.
    const inviati: string[] = [];
    const p = creaPonte({ invia: (x) => inviati.push(x), scadenzaMs: 60_000 });
    const andato = new AbortController();
    andato.abort();

    const r = await p.servi(
      new Request("https://x/api/y", { signal: andato.signal }),
      "/api/y", "/i/x",
    );
    expect(r.status).toBe(499);
    expect(p.inAttesa()).toBe(0);
    // L'ASSERZIONE che dà il titolo al test, e che mancava. Le due sopra le
    // soddisfa anche la strada in cui la richiesta PARTE e viene poi annullata:
    // misurano la pulizia, non la prevenzione. Senza questa riga togliere la
    // guardia in `ponte.ts` lasciava la suite verde mentre quattro frame
    // scendevano nel tubo per una richiesta già morta — due messaggi in più su
    // un Durable Object pagato a messaggio, più un numero di stream bruciato.
    expect(inviati, "una richiesta già abbandonata non deve mandare NIENTE").toEqual([]);
  });

  it("la macchina RIFIUTA la corsia della richiesta: 502 subito, non mezzo minuto di clessidra", async () => {
    // Non è un caso di laboratorio: la macchina resetta la corsia della
    // RICHIESTA — senza aprirne nessuna di risposta, quindi non c'è nessun
    // `re` da cui risalire — in tre punti veri di `relay-client.ts`: quando non
    // ha un posto di sessione libero, quando la testa non si legge
    // (`bad-frame`), e quando ha già troppe richieste in volo. Se qui non si
    // svegliasse nessuno, la scheda del browser girerebbe fino alla scadenza
    // per dire alla fine una cosa che si sapeva al primo frame.
    const inviati: string[] = [];
    // Scadenza LUNGA di proposito: così un 502 può arrivare solo dal risveglio,
    // e non dalla clessidra che si è mangiata il caso.
    const p = creaPonte({ invia: (x) => inviati.push(x), scadenzaMs: 60_000 });
    const attesa = p.servi(new Request("https://x/api/y"), "/api/y", "/i/x");
    await new Promise((res) => setTimeout(res, 0));

    const apertura = leggiFramePayload(inviati[0]!);
    expect(apertura).not.toBeNull();
    p.ricevi(scriviFrame({ f: "reset", s: apertura!.s, motivo: "bad-frame" }));

    const r = await attesa;
    expect(r.status).toBe(502);
    expect(await r.text()).toContain("could not serve");
    expect(p.inAttesa()).toBe(0);
  });

  it("un corpo più grande del tetto si rifiuta qui, invece di spezzarlo in buste che l'altro capo butta", async () => {
    const inviati: string[] = [];
    const p = creaPonte({ invia: (x) => inviati.push(x), maxCorpo: 16 });
    const r = await p.servi(
      new Request("https://x/api/y", { method: "POST", body: "x".repeat(64) }),
      "/api/y", "/i/x",
    );
    expect(r.status).toBe(413);
    // Controllo POSITIVO che il tetto è la ragione: nulla è partito, e un corpo
    // che ci sta invece parte.
    expect(inviati).toHaveLength(0);
    void p.servi(new Request("https://x/api/y", { method: "POST", body: "corto" }), "/api/y", "/i/x");
    await new Promise((res) => setTimeout(res, 0));
    expect(inviati.length).toBeGreaterThan(0);
  });

  it("una risposta più grande del tetto non si accumula: si dichiara", async () => {
    const inviati: string[] = [];
    const p = creaPonte({ invia: (x) => inviati.push(x), maxRisposta: 64, max: 32 });
    const attesa = p.servi(new Request("https://x/api/y"), "/api/y", "/i/x");
    // La corsia di risposta si apre e poi sfonda: la macchina non lo sa, ma
    // chi riceve sì, e non deve tenere in memoria ciò che non ha promesso.
    p.ricevi(scriviFrame({
      f: "open", s: 0, n: 0, k: GENERE_RISPOSTA,
      h: scriviTesta({ re: 1, s: 200 }), e: "u", d: "x".repeat(40),
    }));
    p.ricevi(scriviFrame({ f: "data", s: 0, n: 1, e: "u", d: "x".repeat(40), fin: true }));
    expect((await attesa).status).toBe(502);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// L'IBERNAZIONE
// ───────────────────────────────────────────────────────────────────────────

describe("ponte · una istanza nuova riparte pulita", () => {
  it("dopo lo sfratto dalla memoria le richieste continuano a essere servite", async () => {
    // È il difetto che non si vede scrivendo il codice: la numerazione degli
    // stream riparte da capo con l'istanza, mentre la macchina si ricorda fin
    // dove era arrivata — e un numero già visto lo rifiuta PER SEMPRE. Senza
    // il congedo della sessione, questa seconda richiesta è un 502, e lo sono
    // tutte quelle dopo.
    const s = scena({ servi: (a) => new Response(`servito ${a.percorso}`) });
    expect((await s.chiedi("/i/inst-1/prima")).status).toBe(200);

    s.sfratta();

    const r = await s.chiedi("/i/inst-1/seconda");
    expect(r.status).toBe(200);
    expect(await r.text()).toBe("servito /seconda");

    // …e il congedo è stato detto davvero: è quello che fa ripartire pulito.
    const congedi = s.versoMacchinaViste.filter((b) => b.includes('"guest-left"'));
    expect(congedi.length).toBe(2);
    expect(JSON.parse(congedi[0]!)).toMatchObject({ t: "guest-left", sessionId: SID_PONTE });
  });

  it("due richieste in parallelo sulla stessa istanza non si scambiano le risposte", async () => {
    const s = scena({ servi: (a) => new Response(`eco ${a.percorso}`) });
    const a = s.avvia("/i/inst-1/uno");
    const b = s.avvia("/i/inst-1/due");
    const [ra, rb] = await s.conPompa(Promise.all([a, b]));
    expect(await ra.text()).toBe("eco /uno");
    expect(await rb.text()).toBe("eco /due");
  });
});

// ───────────────────────────────────────────────────────────────────────────
// CHI DECIDE COSA SI VEDE È LA MACCHINA
// ───────────────────────────────────────────────────────────────────────────

describe("ponte · il confinamento regge anche da qui (RELAY-04)", () => {
  /** Una macchina che decide come decide la vera: guarda la richiesta, e
   *  serve solo ciò per cui quella richiesta ha una capacità. */
  const macchinaCheDecide = (a: Arrivata): Response => {
    const buono = a.intestazioni["x-topics-share"] === "buono";
    if (!buono) return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    if (a.metodo !== "GET") return new Response(JSON.stringify({ error: "read-only" }), { status: 403 });
    if (!a.percorso.startsWith("/api/topics/condiviso")) {
      return new Response(JSON.stringify({ error: "not-shared" }), { status: 404 });
    }
    return new Response(JSON.stringify({ ok: true }));
  };

  it("chi non porta la capacità non vede niente, e chi la porta vede solo quella", async () => {
    const s = scena({ servi: macchinaCheDecide });

    // Controllo POSITIVO: con la capacità, la risorsa condivisa si apre.
    const dentro = await s.chiedi("/i/inst-1/api/topics/condiviso/1", { headers: { "x-topics-share": "buono" } });
    expect(dentro.status).toBe(200);

    // Senza, non si apre niente.
    expect((await s.chiedi("/i/inst-1/api/topics/condiviso/1")).status).toBe(403);
    // Con la capacità ma su un'altra risorsa: la capacità è su UNA cosa.
    expect((await s.chiedi("/i/inst-1/api/topics/altro", { headers: { "x-topics-share": "buono" } })).status).toBe(404);
    // …e non si scrive.
    const scrivi = await s.chiedi("/i/inst-1/api/topics/condiviso/1", {
      method: "POST", headers: { "x-topics-share": "buono" }, body: "{}",
    });
    expect(scrivi.status).toBe(403);
  });

  it("il ponte non aggiunge nessuna dichiarazione di identità, e non ne toglie", async () => {
    const s = scena();
    await s.chiedi("/i/inst-1/api/x", { headers: { "x-topics-share": "buono", "x-altro": "2" } });
    const visto = s.arrivate[0]!.intestazioni;
    // Ciò che il browser ha scritto arriva com'era…
    expect(visto["x-topics-share"]).toBe("buono");
    expect(visto["x-altro"]).toBe("2");
    // …e ciò che il relay avrebbe potuto inventarsi non c'è: chi bussa non ha
    // un indirizzo che il relay conosca, e un numero inventato è un numero che
    // qualcuno un giorno legge come vero.
    for (const n of ["x-forwarded-for", "x-real-ip", "cf-connecting-ip"]) {
      expect(`${n}→${n in visto}`).toBe(`${n}→false`);
    }
  });

  it("una dichiarazione scritta da chi bussa non trasforma un'altra porta in un ponte", async () => {
    // Il ruolo nasce dal PERCORSO, che è roba del relay. Se nascesse da
    // un'intestazione o da un parametro, chi bussa a un'altra porta potrebbe
    // farsi tradurre una richiesta dichiarandolo — e la porta scelta non
    // sarebbe più quella su cui si è deciso qualcosa.
    //
    // Si guarda il Durable Object DIRETTAMENTE perché è lì che la decisione
    // vive: dal Worker un `/d/:id` senza upgrade non ci arriva nemmeno, quindi
    // di lassù questa prova non potrebbe fallire.
    const s = scena();
    for (const q of ["/x?ruolo=host", "/x?ruolo=ponte", "/d/inst-1"]) {
      const r = await s.diretto(q, { headers: { "x-relay-ruolo": "ponte", "x-relay-prefisso": "/i/altro" } });
      expect(`${q}→${r.status}`).toBe(`${q}→426`);
    }
    expect(s.arrivate).toHaveLength(0);

    // Controllo POSITIVO del criterio: sul percorso giusto la traduzione c'è.
    expect((await s.diretto("/i/inst-1/api/x")).status).toBe(200);
    expect(s.arrivate).toHaveLength(1);
  });

  it("un upgrade sulla porta del ponte passa dallo STESSO cancello della macchina", async () => {
    // Prima questo era un 501 dichiarato, perché il pezzo non c'era. Adesso
    // c'è, e la prova che conta non è che si apra: è che l'apertura sia
    // decisa DI LÀ, con le stesse regole delle richieste. Senza porta dedicata
    // la macchina rifiuta con `503`, e quel numero arriva intatto a chi ha
    // bussato invece di diventare un socket che si apre e muore.
    //
    // Qui la macchina non prova nemmeno ad aprire un socket vero — il cancello
    // scatta prima — quindi questo test non tocca nessuna porta di questa
    // macchina. Il resto del ponte-websocket sta in `ponte-ws.test.ts`, dove
    // il socket locale è finto per lo stesso motivo.
    const s = scena({ senzaPorta: true });
    const r = await s.chiedi("/i/inst-1/ws", { headers: { upgrade: "websocket" } });
    expect(r.status).toBe(503);
    const dallaMacchina = await r.text();

    // Controllo POSITIVO del criterio: quando è il RELAY a non poter fare
    // niente — la macchina non è collegata affatto — il rifiuto ha lo stesso
    // numero ma un'altra frase. Se i due coincidessero, il test di sopra non
    // saprebbe distinguere «lo ha deciso lei» da «non ci ho nemmeno provato».
    const spenta = scena({ senzaMacchina: true });
    const rs = await spenta.chiedi("/i/inst-1/ws", { headers: { upgrade: "websocket" } });
    expect(rs.status).toBe(503);
    expect(await rs.text()).not.toBe(dallaMacchina);
  });
});

// ───────────────────────────────────────────────────────────────────────────
// LE ALTRE PORTE RESTANO QUELLE DI PRIMA
// ───────────────────────────────────────────────────────────────────────────

describe("ponte · l'instradamento di prima non si muove", () => {
  it("solo `/i/:id/...` è il ponte: tutto ciò che gli somiglia resta un 404", async () => {
    const s = scena();
    for (const p of ["/i", "/i/", "/ii/x", "/x/i", "/i/con spazio"]) {
      expect(`${p}→${(await s.chiedi(p)).status}`).toBe(`${p}→404`);
    }
    // Controllo positivo del criterio: la forma buona invece passa.
    expect((await s.chiedi("/i/inst-1")).status).toBe(200);
    expect(s.arrivate[0]!.percorso).toBe("/");
  });

  it("la radice senza biscotto dà a una NAVIGAZIONE una pagina, non un 404 muto", async () => {
    // Il vicolo cieco: la PWA installata ha `start_url: "/"`, quindi ogni
    // avvio bussa alla radice, e a dire quale macchina cerchi è solo il
    // biscotto. Quando quel biscotto non c'è più — scaduto, buttato dal
    // telefono, PWA reinstallata — qui arrivava `404 not found` in testo
    // semplice: nessuna app servita, quindi nessun gesto dentro l'app in grado
    // di rimediare. Visto sul telefono il 21/08/2026.
    const s = scena();
    const r = await s.chiedi("/", { headers: { accept: "text/html" } });
    // Resta un 404 — non c'è nessuna risorsa — ma è LEGGIBILE e ha un'uscita.
    expect(r.status).toBe(404);
    expect(r.headers.get("content-type")).toContain("text/html");
    const html = await r.text();
    expect(html).toContain("<form");
    // E non nomina nessuna installazione: il relay resta cieco.
    expect(html).not.toContain("inst-1");
  });

  it("…e a chi non sta navigando resta il 404 di prima", async () => {
    // L'altra direzione, e serve: servire la pagina a tutto vorrebbe dire
    // rispondere qualcosa a chi fruga, che è ciò che il 404 secco esiste per
    // non fare. Vale anche per le chiamate dell'app: una `fetch` che riceve
    // HTML al posto di JSON è un guasto più difficile da leggere.
    const s = scena();
    for (const opts of [{}, { method: "POST" }, { headers: { accept: "application/json" } }]) {
      const r = await s.chiedi("/api/auth/session", opts as RequestInit);
      // Non HTML, ed è la parte che conta: chi non naviga non deve ricevere
      // una pagina al posto della propria risposta.
      expect(`${r.status}/${(r.headers.get("content-type") ?? "").includes("text/html")}`)
        .toBe("404/false");
      expect(await r.text()).toBe("not found");
    }
  });

  it("la radice CON il biscotto arriva alla macchina: è la strada di ogni richiesta dell'app", async () => {
    // IL BUCO CHE QUESTO FILE AVEVA. Ogni caso qui sopra chiama
    // `/i/<id>/qualcosa` a mano, cioè la porta d'ingresso. Ma l'app ci passa
    // UNA volta sola: quel primo giro deposita il biscotto e rimanda a `/`, e
    // da lì in poi TUTTO — la shell, `/boot.js`, ogni `/api/**` — arriva alla
    // radice e viene instradato dal biscotto.
    //
    // Quel ramo non era coperto da niente, ed è esattamente quello che si è
    // rotto in produzione: 111 test verdi e `GET /` che rispondeva `500`
    // (Cloudflare 1101, «Worker threw exception»), cioè l'app intera
    // irraggiungibile mentre la suite diceva che andava tutto bene.
    const s = scena();
    const conBiscotto = { headers: { cookie: "topics_inst=inst-1" } };

    // La shell.
    const shell = await s.chiedi("/", conBiscotto);
    expect(shell.status).toBe(200);
    // E la macchina l'ha vista arrivare alla RADICE, non sotto il prefisso:
    // il prefisso è roba dell'instradamento e non deve uscirne.
    expect(s.arrivate.at(-1)!.percorso).toBe("/");

    // Un asset e una chiamata all'API: le due forme che l'app usa di continuo.
    for (const p of ["/boot.js", "/api/auth/session"]) {
      const r = await s.chiedi(p, conBiscotto);
      expect(`${p}→${r.status}`).toBe(`${p}→200`);
      expect(s.arrivate.at(-1)!.percorso).toBe(p);
    }
  });

  it("un filo della macchina già morto non fa esplodere la richiesta di chi bussa", async () => {
    // IL GUASTO, per intero. `getWebSockets()` restituisce i socket
    // REGISTRATI, non quelli vivi: fra la chiusura di un filo e la consegna di
    // `webSocketClose` c'è una finestra in cui la macchina è ancora
    // nell'elenco e `send()` LANCIA. Quell'eccezione, dentro `fetch()`, non
    // uccide la frase — uccide la RICHIESTA, e Cloudflare risponde 500.
    //
    // Visto in produzione il 21/08/2026 con `wrangler tail`: ogni `GET /`
    // dava «TypeError: Can't call WebSocket send() after close()», cioè
    // l'applicazione intera irraggiungibile dal telefono. E la suite era
    // verde, perché la socket finta ingoiava i `send` dopo la chiusura.
    const s = scena();
    // Il filo muore senza che il Durable Object lo sappia ancora: è la
    // finestra vera, non un caso di laboratorio.
    s.host.close();

    const r = await s.chiedi("/i/inst-1/api/auth/session");
    // Un guasto che si LEGGE, invece di un'eccezione: la macchina non risponde
    // e lo si dice. Ciò che conta è che non sia un 500 del Worker.
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(r.status).toBeLessThan(600);
    expect(await r.text()).not.toContain("Can't call WebSocket send()");
  });

});

// ───────────────────────────────────────────────────────────────────────────
// LARGE MEDIA
// ───────────────────────────────────────────────────────────────────────────

describe("ponte · a media file above the response ceiling is served in ranges", () => {
  const SIZE = 40 * 1024 * 1024;
  const dir = mkdtempSync(join(tmpdir(), "ponte-media-"));
  const file = join(dir, "clip.mp4");
  const content = new Uint8Array(SIZE).map((_, i) => i % 251);
  const ready = Bun.write(file, content);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // The single-range answer `/api/media` gives, which is all the tunnel sees of it.
  const media = async (req: Request): Promise<Response> => {
    const body = Bun.file(file);
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
    const headers: Record<string, string> = { "content-type": "video/mp4", "accept-ranges": "bytes" };
    if (!range) return new Response(body, { headers: { ...headers, "content-length": String(body.size) } });
    // `bytes=-N` asks for the last N bytes.
    const start = range[1] ? Number(range[1]) : Math.max(0, body.size - Number(range[2]));
    const end = Math.min(range[1] && range[2] ? Number(range[2]) : body.size - 1, body.size - 1);
    headers["content-range"] = `bytes ${start}-${end}/${body.size}`;
    headers["content-length"] = String(end - start + 1);
    return new Response(body.slice(start, end + 1), { status: 206, headers });
  };
  const serveMedia = async (a: Arrivata): Promise<Response> => {
    await ready;
    const req = new Request(new URL(a.percorso, "http://127.0.0.1"), { method: a.metodo, headers: a.intestazioni });
    return media(req);
  };
  const path = `/i/inst-1/api/media?path=${encodeURIComponent(file)}`;

  /** One ranged GET: status, the bounds the answer declares, and its bytes. */
  async function ranged(s: ReturnType<typeof scena>, range: string) {
    const r = await s.chiedi(path, { headers: { range } });
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(r.headers.get("content-range") ?? "");
    const body = new Uint8Array(await r.arrayBuffer());
    return { status: r.status, start: Number(m?.[1]), end: Number(m?.[2]), total: Number(m?.[3]), body };
  }
  const sameAsFile = (body: Uint8Array, start: number) =>
    Buffer.from(body).equals(content.subarray(start, start + body.length));

  it("the player's first request (`bytes=0-`) gets a 206 slice, not a 502", async () => {
    const s = scena({ servi: serveMedia });
    const r = await ranged(s, "bytes=0-");
    expect(r.status).toBe(206);
    expect(r.start).toBe(0);
    expect(r.total).toBe(SIZE);
    expect(r.body.length).toBe(r.end + 1);
    expect(r.body.length).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(sameAsFile(r.body, 0)).toBe(true);
  }, 30_000);

  it("following the slices rebuilds the whole 40 MB", async () => {
    const s = scena({ servi: serveMedia });
    let next = 0;
    while (next < SIZE) {
      const r = await ranged(s, `bytes=${next}-`);
      expect(r.status).toBe(206);
      expect(r.start).toBe(next);
      expect(sameAsFile(r.body, next)).toBe(true);
      next = r.end + 1;
    }
    expect(next).toBe(SIZE);
  }, 60_000);

  it("seeking, an explicit end past the ceiling and a long suffix are all served", async () => {
    const s = scena({ servi: serveMedia });
    const seek = await ranged(s, `bytes=${30 * 1024 * 1024}-`);
    expect([seek.status, seek.start]).toEqual([206, 30 * 1024 * 1024]);
    expect(sameAsFile(seek.body, seek.start)).toBe(true);
    // Safari asks for the whole file by naming its last byte.
    const whole = await ranged(s, `bytes=0-${SIZE - 1}`);
    expect([whole.status, whole.start, whole.total]).toEqual([206, 0, SIZE]);
    const suffix = await ranged(s, `bytes=-${SIZE}`);
    expect(suffix.status).toBe(206);
    // A range that already fits travels as it was asked.
    const small = await ranged(s, "bytes=100-199");
    expect([small.status, small.start, small.end]).toEqual([206, 100, 199]);
    expect(s.arrivate.at(-1)!.intestazioni["range"]).toBe("bytes=100-199");
  }, 30_000);

  it("a GET without a range is left alone: whole file, still refused above the ceiling", async () => {
    const s = scena({ servi: serveMedia });
    const r = await s.chiedi(path);
    expect(r.status).toBe(502);
    expect(s.arrivate[0]!.intestazioni["range"]).toBeUndefined();
  }, 30_000);
});

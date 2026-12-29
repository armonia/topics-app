/**
 * What a node is told about a card: its description, then the thread that was said on it.
 * The lane's own case (the reviewer's feedback reaches `createRun`) is in
 * `task-dispatcher-remote-node.test.ts`; here is the builder alone.
 *
 * @covers KANBAN-76
 * @covers KANBAN-CLOUD-ROUND-01
 * @covers KANBAN-SENDBACK-OPEN-01
 */
import { describe, it, expect } from "bun:test";
import type { TaskComment } from "../../shared/board";
import { lastRoundAt, MAX_COMMENT_CHARS, MAX_REVIEW_CHARS, MAX_THREAD_CHARS, nodeRunDescription } from "./node-run-brief";
import { RED_BOUNCE_NOTE } from "./red-bounce";
import { noPicturesMessage } from "./cloud-visual-proof";
import { noBranchRequeueNote } from "../../shared/person-copy";

let n = 0;
function comment(over: Partial<TaskComment>): TaskComment {
  n += 1;
  return {
    id: `c${n}`, taskId: "t", author: "attilio", content: "x", mentions: [], media: [],
    createdAt: new Date(Date.UTC(2026, 9, 26, 10, n)).toISOString(), kind: "comment", ...over,
  };
}

describe("nodeRunDescription", () => {
  it("un allegato non viaggia, ma il nodo sa che c'è", () => {
    const out = nodeRunDescription("d", [comment({ content: "guarda lo screenshot", media: ["/Users/x/uploads/a.png", "/Users/x/uploads/b.png"] })]);
    expect(out).toContain("2 attached file(s)");
    expect(out).not.toContain("/Users/x/uploads");
  });

  it("senza parole dette la descrizione passa identica, anche vuota", () => {
    expect(nodeRunDescription("la mia descrizione", [])).toBe("la mia descrizione");
    expect(nodeRunDescription(null, [])).toBe("");
    // Bookkeeping is not speech.
    expect(nodeRunDescription("d", [
      comment({ kind: "service", content: "Task in coda" }),
      comment({ kind: "status", content: "todo→in_progress" }),
      comment({ kind: "review-note", content: "check verdi" }),
      // Written by the system as plain `comment`s (seen on ff293eda): still not anybody's voice.
      comment({ author: "system", content: "Consegnato dal nodo «PC Windows»: il ramo è stato piantato" }),
    ])).toBe("d");
  });

  it("porta il feedback e la consegna precedente, dal più vecchio, dopo la descrizione", () => {
    const out = nodeRunDescription("descrizione", [
      comment({ author: "agent", kind: "delivery", content: "PRIMA CONSEGNA" }),
      comment({ content: "FEEDBACK DEL REVIEWER" }),
    ]);
    expect(out.startsWith("descrizione")).toBe(true);
    expect(out.indexOf("PRIMA CONSEGNA")).toBeGreaterThan(out.indexOf("descrizione"));
    expect(out.indexOf("FEEDBACK DEL REVIEWER")).toBeGreaterThan(out.indexOf("PRIMA CONSEGNA"));
    // The agent is told its checkout does not hold the previous delivery.
    expect(out).toContain("NOT in it");
  });

  it("il commento di revisione più recente arriva intero fino a 20.000 caratteri", () => {
    // A reviewer's list of defects, longer than the old 2.000 cut: the middle used to be dropped.
    const list = `INIZIO-ELENCO\n${"difetto riga\n".repeat(400)}FINE-ELENCO-MEZZO-${"x".repeat(2_000)}`;
    expect(list.length).toBeGreaterThan(MAX_COMMENT_CHARS);
    expect(list.length).toBeLessThan(MAX_REVIEW_CHARS);
    const out = nodeRunDescription("", [comment({ content: list })]);
    expect(out).toContain("INIZIO-ELENCO");
    expect(out).toContain("FINE-ELENCO-MEZZO-");
    expect(out).not.toContain("[...cut");

    const over = comment({ content: `${"A".repeat(MAX_REVIEW_CHARS + 500)}\nLA CODA` });
    const capped = nodeRunDescription("", [over]);
    expect(capped).toContain("LA CODA");
    // Past the cap the node is told the middle is out of reach, and that it can ask for it.
    expect(capped).toContain("NOT reachable from this machine");
    expect(capped.length).toBeLessThan(MAX_REVIEW_CHARS + 1_500);
  });

  it("una nota di avanzamento dell'agente, scritta dopo la revisione, non prende il posto della revisione", () => {
    // 22/11: the run restarted after the agent's own «Riparto dal codice…» note, which was then taken for // allow-italian: quoted note text
    // the review, and the reviewer's list reached the node cut to 2.000 characters.
    const review = `REVISIONE-INIZIO\n${"difetto riga\n".repeat(400)}REVISIONE-FINE`;
    expect(review.length).toBeGreaterThan(MAX_COMMENT_CHARS);
    const out = nodeRunDescription("d", [
      comment({ author: "agent:a1", kind: "delivery", content: "CONSEGNA PRECEDENTE" }),
      comment({ author: "user", content: review }),
      comment({ author: "agent:b2", content: "Riparto dal codice già nel ramo" }),
    ]);
    expect(out).toContain("REVISIONE-FINE");
    expect(out).not.toContain("[...cut");
    expect(out).toContain("Riparto dal codice");
    // A thread where only agents spoke keeps the old rule: the newest comment travels whole.
    const agentsOnly = nodeRunDescription("", [comment({ author: "agent:b2", content: review })]);
    expect(agentsOnly).toContain("REVISIONE-FINE");
  });

  it("un revisore automatico, anche se parla come un agente, non è la chiacchiera dell'agente che ha consegnato (596e3d88, 26/11)", () => {
    // 10 numbered points, over 2.000 characters: all ten must arrive, even
    // with an older human aside in the thread and a delivery from an agent
    // different from the one writing the review.
    const points = Array.from({ length: 10 }, (_, i) =>
      `${i + 1}. Punto numero ${i + 1} con un bel po' di testo per allungare la frase e farla assomigliare a un vero punto di revisione dettagliato e lungo, cosi' da arrivare a piu' di duemila caratteri totali nel commento completo, superando quindi il vecchio tetto di MAX_COMMENT_CHARS.`);
    const review = points.join("\n");
    expect(review.length).toBeGreaterThan(MAX_COMMENT_CHARS);
    expect(review.length).toBeLessThan(MAX_REVIEW_CHARS);
    const out = nodeRunDescription("d", [
      comment({ author: "user", kind: "comment", content: "guarda questo per favore" }),
      comment({ author: "agent:worker1", kind: "delivery", content: "CONSEGNA PRECEDENTE" }),
      comment({ author: "agent:revisore1", kind: "comment", content: review }),
    ]);
    for (const p of points) expect(out).toContain(p);
    expect(out).not.toContain("[...cut");
  });

  it("due commenti umani consecutivi dopo una consegna arrivano entrambi interi (596e3d88, 26/11)", () => {
    // The real case: a 3.154-character, 10-point comment, then a short one written seconds later by
    // the SAME author pointing at it. Both `author: "user"`, both `kind: "comment"`: picking "the
    // newest row" and "the newest row not written by an agent" lands on the same short row twice,
    // and the long one used to stay cut in the middle.
    const points = Array.from({ length: 10 }, (_, i) =>
      `${i + 1}. Punto numero ${i + 1} con un bel po' di testo per allungare la frase e farla assomigliare a un vero punto di revisione dettagliato e lungo, cosi' da arrivare a piu' di duemila caratteri totali nel commento completo, superando quindi il vecchio tetto di MAX_COMMENT_CHARS.`);
    const review = points.join("\n");
    expect(review.length).toBeGreaterThan(MAX_COMMENT_CHARS);
    expect(review.length).toBeLessThan(MAX_REVIEW_CHARS);
    const out = nodeRunDescription("d", [
      comment({ author: "agent:worker1", kind: "delivery", content: "CONSEGNA PRECEDENTE" }),
      comment({ author: "user", kind: "comment", content: review }),
      comment({ author: "user", kind: "comment", content: "Dieci correzioni nel commento sopra, guarda tutti i punti" }),
    ]);
    for (const p of points) expect(out).toContain(p);
    expect(out).toContain("Dieci correzioni nel commento sopra");
    expect(out).not.toContain("[...cut");
  });

  it("la revisione più recente non consuma il budget: la consegna precedente resta anche con una revisione lunga", () => {
    // A 10.000-character review used to spend the thread budget and push the previous delivery out.
    const review = `REVISIONE-INIZIO\n${"difetto riga\n".repeat(700)}REVISIONE-FINE`;
    expect(review.length).toBeGreaterThan(MAX_THREAD_CHARS);
    expect(review.length).toBeLessThan(MAX_REVIEW_CHARS);
    const out = nodeRunDescription("d", [
      comment({ author: "agent", kind: "delivery", content: "CONSEGNA PRECEDENTE" }),
      comment({ content: review }),
    ]);
    expect(out).toContain("CONSEGNA PRECEDENTE");
    expect(out).toContain("REVISIONE-INIZIO");
    expect(out).toContain("REVISIONE-FINE");
  });

  it("un commento più vecchio di quello di revisione resta tagliato, e i più vecchi cadono prima dei nuovi", () => {
    const huge = comment({ content: `${"A".repeat(MAX_COMMENT_CHARS * 3)}\nLA RICHIESTA IN CODA` });
    const cut = nodeRunDescription("", [huge, comment({ content: "feedback nuovo" })]);
    expect(cut.length).toBeLessThan(MAX_COMMENT_CHARS + 2_000);
    expect(cut).toContain("NOT reachable from this machine");
    // The end of a long comment is where the reviewer asks for the thing.
    expect(cut).toContain("LA RICHIESTA IN CODA");

    const old = Array.from({ length: 20 }, (_, i) => comment({ content: `vecchio-${i} ${"b".repeat(MAX_COMMENT_CHARS - 20)}` }));
    const newest = comment({ content: "L'ULTIMO FEEDBACK" });
    const out = nodeRunDescription("d", [...old, newest]);
    expect(out).toContain("L'ULTIMO FEEDBACK");
    expect(out).not.toContain("vecchio-0 ");
    expect(out).toContain("older comment(s) left out");
    expect(out.length).toBeLessThan(MAX_THREAD_CHARS + 2_500);
  });
});

describe("nodeRunDescription after a system send-back", () => {
  const delivery = (content: string) => comment({ author: "agent:worker", kind: "delivery", content });
  const red = (content = "unit-ci") => comment({ author: "system", content: `${RED_BOUNCE_NOTE} (giro 1 di 3). ${content}` });
  /** The entry of `content` in the brief, header included. */
  const entryOf = (out: string, content: string) => out.split(/\n(?=\[)/).find((block) => block.includes(content)) ?? "";

  it("a request written before the CI red is still open, and the delivery answers it", () => {
    const out = nodeRunDescription("d", [
      delivery("FIRST DELIVERY"),
      comment({ author: "agent:coordinator", content: "PORT THE SAME RULE TO THE RUST SERVER" }),
      red(),
    ]);
    expect(out).toContain("ADDS to the requests still open");
    expect(out).toContain("done, or not done and why");
    expect(entryOf(out, "PORT THE SAME RULE")).toContain("STILL OPEN");
    expect(entryOf(out, "FIRST DELIVERY")).not.toContain("STILL OPEN");
    expect(entryOf(out, "unit-ci")).not.toContain("STILL OPEN");
    expect(out).not.toContain("The newest human comment is the review feedback");
  });

  it("a delivery the system sent back closes nothing: the request stays open on the second red", () => {
    const out = nodeRunDescription("d", [
      delivery("FIRST DELIVERY"),
      comment({ content: "PORT THE SAME RULE" }),
      red("first"),
      delivery("ONLY THE RED IS CURED"),
      red("second"),
    ]);
    expect(entryOf(out, "PORT THE SAME RULE")).toContain("STILL OPEN");
  });

  it("what a delivery that stood already answered is not reopened, and the worker's own notes are not requests", () => {
    const out = nodeRunDescription("d", [
      comment({ content: "OLD REQUEST" }),
      delivery("STOOD"),
      comment({ content: "a person sends it back" }),
      delivery("STOOD AGAIN"),
      comment({ content: "NEW REQUEST" }),
      delivery("RED ONE"),
      comment({ author: "agent:worker", content: "RESTARTING FROM THE BRANCH" }),
      red(),
    ]);
    expect(entryOf(out, "OLD REQUEST")).not.toContain("STILL OPEN");
    expect(entryOf(out, "NEW REQUEST")).toContain("STILL OPEN");
    expect(entryOf(out, "RESTARTING FROM")).not.toContain("STILL OPEN");
  });

  it("an open request is carried whole even when nobody delivered and the reds are long", () => {
    const request = `REQUEST-START\n${"one more point\n".repeat(300)}REQUEST-END`;
    const out = nodeRunDescription("d", [comment({ content: request }), red("x".repeat(MAX_THREAD_CHARS))]);
    expect(out).toContain(request);
  });

  // The notes the server really writes when it hands a card back with no red-bounce prefix.
  for (const [name, note] of [
    ["a conflict the land met", "Merge automatico in conflitto con main su 1 file: a.ts. Rimando all'agent per risolvere."],
    ["a conflict while realigning the branch", "Il ramo era indietro di 3 commit su main e riportare main dentro il ramo ha fatto conflitto su 1 file: a.ts. Non ho landato niente. Rimando all'agent per riconciliare."],
    ["a node run that came back with no branch", noBranchRequeueNote("pc", "push refused")],
    ["a cloud delivery with no pictures", noPicturesMessage()],
  ] as const) {
    it(`${name} is a send-back too: the request written before it is still open`, () => {
      const out = nodeRunDescription("d", [
        delivery("FIRST DELIVERY"),
        comment({ author: "agent:coordinator", content: "PORT THE SAME RULE" }),
        comment({ author: "system", content: note }),
      ]);
      expect(out).toContain("ADDS to the requests still open");
      expect(entryOf(out, "PORT THE SAME RULE")).toContain("STILL OPEN");
      expect(out).toContain(note.slice(0, 60));
    });
  }

  it("with no send-back as the last message the brief reads as before", () => {
    for (const thread of [
      [delivery("D"), red(), comment({ content: "a person speaks after the red" })],
      [red(), delivery("CURED")],
    ]) {
      const out = nodeRunDescription("d", thread);
      expect(out).not.toContain("STILL OPEN");
      expect(out).not.toContain("ADDS to the requests");
      expect(out).toContain("The newest human comment is the review feedback");
    }
  });
});

describe("lastRoundAt", () => {
  it("is the last move into or out of review, or the last system send-back", () => {
    const at = (kind: TaskComment["kind"], content: string, author = "system") => comment({ kind, content, author });
    const delivered = at("status", "in_progress→review");
    const sentBack = at("status", "review→todo · add the test");
    expect(lastRoundAt([delivered, sentBack, at("status", "todo→in_progress")])).toBe(sentBack.createdAt);
    const red = at("comment", `${RED_BOUNCE_NOTE} red`);
    expect(lastRoundAt([sentBack, red])).toBe(red.createdAt);
  });

  it("ignores what opens no round: a restart requeue, plain talk, a node's delivery stamped by its own clock", () => {
    expect(lastRoundAt([
      comment({ kind: "status", content: "in_progress→todo" }),
      comment({ kind: "comment", content: "one more detail" }),
      comment({ kind: "delivery", content: "done", author: "agent" }),
      comment({ kind: "service", content: "queued", author: "system" }),
    ])).toBeUndefined();
  });
});

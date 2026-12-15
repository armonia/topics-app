/**
 * IL VERDETTO DELL'AUDIT DEVE ARRIVARE ALLO SCHERMO.
 *
 * `landingState` e' l'unica cosa che questa passata cambia, ed e' anche una
 * delle poche che si vedono da lontano: la pastiglia «non e' su main» sulla
 * card, la banda in cima al drawer, il contatore del debito in testa alla
 * board. Ma la passata gira da un `setInterval`, non da una rotta, quindi
 * nessuno trasmetteva il suo esito: fino al 19/08/2026 `record` scriveva la
 * colonna e taceva.
 *
 * Il caso che si pagava era il migliore dei due. Una card ACCUSATA che poi
 * atterra davvero resta accusata su ogni schermo aperto finche' qualcuno non
 * ricarica: il rimedio a un guasto ha la faccia del guasto, e chi guarda la
 * board impara a non fidarsene.
 *
 * Qui si monta un repo git vero, come in `landing-audit-recovery.test.ts`: la
 * domanda «e' su main?» la devono reggere i comandi git, non un doppio che
 * risponde quello che voglio io.
 *
 * @covers LAND-05
 */
import { describe, test, expect, beforeAll, afterAll, spyOn } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditOneLanding, runLandingAudit, type AuditWiring } from "./landing-audit-pass";
import type { AuditTask, LandingState } from "./landing-audit";
import { projectIdForPath } from "./tasks";
import type { ProjectStore } from "./project-store";
import { gitEnv } from "../../tests/setup/bun-test-preload";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return new TextDecoder().decode(r.stdout).trim();
}

function commit(repo: string, file: string, body: string, msg: string, date?: string): string {
  writeFileSync(join(repo, file), body);
  git(repo, "add", "-A");
  const env = date ? gitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) : gitEnv();
  const r = Bun.spawnSync(["git", "-C", repo, "commit", "-q", "-m", msg], { stdout: "pipe", stderr: "pipe", env });
  if (r.exitCode !== 0) throw new Error(new TextDecoder().decode(r.stderr));
  return git(repo, "rev-parse", "HEAD");
}

/** Righe lunghe: sotto i 60 caratteri il verdetto per contenuto non ha impronte. */
const RIGA = (n: number) => `export const valoreDistintivoNumeroDavveroLungoPerIlTest${n} = ${n}; // ${"x".repeat(30)}\n`;

let repo: string;
let boardId = "";
let commitAtterrato = "";
let commitOutside = "";

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "landing-pass-"));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  const base = commit(repo, "base.ts", RIGA(0), "base");
  // `tasks.project_id` e' l'hash a senso unico del percorso: e' cosi' che
  // l'audit ritrova il checkout da guardare, e usare l'hash vero e' l'unico
  // modo di provare che il cablaggio regge.
  boardId = projectIdForPath(repo);

  // La card ATTERRATA: ramo fuso su main con `--no-ff`, come fa il land.
  git(repo, "checkout", "-q", "-b", "topics/atterrata", base);
  commitAtterrato = commit(repo, "atterrata.ts", RIGA(1), "il lavoro atterrato");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "--no-ff", "-q", "-m", "merge topics/atterrata", "topics/atterrata");

  // La card FUORI: un ramo con lavoro suo che su main non c'e'. Cinque righe e
  // non una: sotto `RIGHE_MINIME` (3) il verdetto per contenuto si rifiuta di
  // decidere, e il test misurerebbe la propria fixture invece del codice.
  git(repo, "checkout", "-q", "-b", "topics/fuori", base);
  commitOutside = commit(repo, "fuori.ts", [2, 3, 4, 5, 6].map(RIGA).join(""), "il lavoro rimasto fuori");
  git(repo, "checkout", "-q", "main");
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));

/** La card come la vede il servizio task, con lo stato che l'audit riscrive. */
interface FakeCard extends AuditTask {
  landingState: LandingState | null;
  /** The column: decides whether off-main is news or the definition. */
  status?: string;
}

interface Banco {
  wiring: AuditWiring;
  card: FakeCard;
  /** Ogni frame passato a `broadcast`, in ordine. */
  annunci: Array<{ type?: string; projectId?: string; task?: FakeCard }>;
  commenti: string[];
  /** Reasons written by `reopenDoneOffMain`, one per reopened card. */
  reopened: string[];
}

function banco(card: Partial<FakeCard> & { id: string }): Banco {
  const piena: FakeCard = {
    projectId: boardId,
    deliveryBranch: null,
    deliveryCommit: null,
    landingState: null,
    ...card,
  };
  const annunci: Banco["annunci"] = [];
  const commenti: string[] = [];
  const reopened: string[] = [];
  const wiring: AuditWiring = {
    // Nessun progetto registrato: il checkout arriva da `extraPaths`, che e'
    // l'unione con cui il server risolve i progetti aperti a mano.
    projectStore: { list: () => [] } as unknown as ProjectStore,
    workspaceDir: join(repo, "workspace-che-non-esiste"),
    extraPaths: () => [repo],
    svc: {
      addComment: (a) => { commenti.push(a.content); return null; },
      get: (id) => (id === piena.id ? { task: piena } : null),
      recordLandingState: (a) => { piena.landingState = a.state; return null; },
      listLandingAuditCandidates: () => [piena],
      reopenDoneOffMain: (a) => { reopened.push(a.reason); piena.status = "review"; return true; },
    },
    broadcast: (msg) => { annunci.push(msg as Banco["annunci"][number]); },
    backfill: async () => {},
  };
  return { wiring, card: piena, annunci, commenti, reopened };
}

describe("l'audit annuncia i verdetti che cambiano", () => {
  test("una card ACCUSATA che e' atterrata davvero esce sul filo, col nuovo stato", async () => {
    // Il caso per cui esiste il frame: la pastiglia rossa deve SPEGNERSI da
    // sola. Senza broadcast la card restava accusata su ogni schermo aperto,
    // e l'unico modo di vedere il verdetto giusto era ricaricare la pagina.
    const b = banco({ id: "card-atterrata", deliveryBranch: "topics/atterrata", deliveryCommit: commitAtterrato, landingState: "unlanded" });

    const esito = await runLandingAudit(b.wiring);

    expect(esito!.landed).toBe(1);
    expect(b.card.landingState).toBe("landed");
    expect(b.annunci).toHaveLength(1);
    expect(b.annunci[0]).toMatchObject({ type: "task:updated", projectId: boardId });
    // Il frame porta lo stato NUOVO. Trasmettere la riga com'era prima della
    // scrittura sarebbe un frame che non cambia niente sul client: il rumore
    // di una correzione senza la correzione.
    expect(b.annunci[0]!.task?.landingState).toBe("landed");
  });

  test("un verdetto che non cambia NON trasmette niente", async () => {
    // `record` timbra ogni candidata a ogni giro, e le card di una board sono
    // centinaia: un frame per ognuna ogni mezz'ora vorrebbe dire far
    // ri-scaricare la board intera a tutti i client per non dire nulla di
    // nuovo. Il rimedio a una board ferma non puo' essere una board che si
    // ricarica da sola duecento volte.
    const b = banco({ id: "card-ferma", deliveryBranch: "topics/atterrata", deliveryCommit: commitAtterrato, landingState: "landed" });

    await runLandingAudit(b.wiring);

    expect(b.card.landingState).toBe("landed");
    expect(b.annunci).toEqual([]);
  });

  test("una consegna davvero fuori da main viene annunciata, e detta nel thread", async () => {
    const b = banco({ id: "card-fuori", deliveryBranch: "topics/fuori", deliveryCommit: commitOutside, landingState: null });

    const esito = await runLandingAudit(b.wiring);

    expect(esito!.unlanded).toBe(1);
    expect(b.card.landingState).toBe("unlanded");
    expect(b.commenti).toHaveLength(1);
    // DUE frame, e non sono lo stesso fatto detto due volte: il primo porta lo
    // stato appena scritto sulla colonna, il secondo la riga appena aggiunta al
    // thread. Il secondo esisteva gia' prima di questo lavoro (`onNewlyUnlanded`
    // annunciava il suo commento), il primo e' quello che mancava.
    expect(b.annunci).toHaveLength(2);
    expect(b.annunci.every((a) => a.type === "task:updated" && a.projectId === boardId)).toBe(true);
    expect(b.annunci[0]!.task?.landingState).toBe("unlanded");
  });

  test("a DONE card measured outside main with its branch alive goes back to review, with the reason", async () => {
    const b = banco({ id: "done-fuori", status: "done", deliveryBranch: "topics/fuori", deliveryCommit: commitOutside, landingState: "unlanded" });
    await runLandingAudit(b.wiring);
    expect(b.card.status).toBe("review");
    expect(b.reopened).toHaveLength(1);
    expect(b.reopened[0]).toContain("topics/fuori");
  });

  test("a DONE card whose branch is gone, or that landed, stays closed", async () => {
    const gone = banco({ id: "done-potata", status: "done", deliveryBranch: "topics/potata", deliveryCommit: commitOutside, landingState: "unlanded" });
    await runLandingAudit(gone.wiring);
    expect(gone.reopened).toEqual([]);
    const landed = banco({ id: "done-atterrata", status: "done", deliveryBranch: "topics/atterrata", deliveryCommit: commitAtterrato, landingState: "unlanded" });
    await runLandingAudit(landed.wiring);
    expect(landed.reopened).toEqual([]);
    expect(landed.card.status).toBe("done");
  });

  test("in REVIEW the note is not written: there, off-main IS the column", async () => {
    // Reported on 2026-09-01. allow-italian: «parla solo dello stato del git ma non di quello che e' successo» is the report, quoted.
    // A card in review has, by definition, work outside main, so this note
    // fired on every card in that column, always after the delivery — and being
    // the newest row it was the last thing in the thread. Measured the same day
    // on this board: it stood last on all three cards delivered that day.
    //
    // The STATE is still written: it is the badge on the card and the band at
    // the top of the drawer. What goes away is only the row in the thread.
    const b = banco({
      id: "in-review", status: "review",
      deliveryBranch: "topics/fuori", deliveryCommit: commitOutside, landingState: null,
    });

    const esito = await runLandingAudit(b.wiring);

    expect(esito!.unlanded).toBe(1);
    expect(b.card.landingState).toBe("unlanded");
    expect(b.commenti).toHaveLength(0);
    // One frame only: the state's. With no comment there is no second
    // broadcast.
    expect(b.annunci).toHaveLength(1);
    expect(b.annunci[0]!.task?.landingState).toBe("unlanded");
  });

  test("il `projectId` annunciato e' quello della CARD", async () => {
    // Il client filtra i `task:updated` per l'id di board. Un id di un altro
    // namespace non solleva niente: il frame arriva e viene scartato, cioe'
    // lo stesso silenzio di prima con in piu' la banda occupata.
    const b = banco({ id: "card-id", deliveryBranch: "topics/atterrata", deliveryCommit: commitAtterrato, landingState: "unlanded" });

    await runLandingAudit(b.wiring);

    expect(b.annunci[0]!.projectId).toBe(b.card.projectId);
    expect(b.annunci[0]!.task?.id).toBe("card-id");
  });
});

describe("the single verdict keeps the column", () => {
  test("auditOneLanding counts a review card as review, not as done debt", async () => {
    // The summary line splits off-main cards by column. The single verdict
    // built its own candidate and dropped the status, so a review card was
    // counted as "done (debt)".
    const b = banco({ id: "card-in-review", status: "review", deliveryBranch: "topics/fuori", deliveryCommit: commitOutside });
    const lines: string[] = [];
    const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
    try {
      await auditOneLanding(b.wiring, "card-in-review");
    } finally {
      spy.mockRestore();
    }
    expect(b.card.landingState).toBe("unlanded");
    const summary = lines.find((l) => l.includes("not on the published main"));
    expect(summary).toContain("0 done (debt), 1 in review");
  });
});

describe("a card taken up again after its land", () => {
  test("the merge of the previous round does not make the new delivery landed", async () => {
    // fc74bdd2, 26/11: the card landed once (`merge task <id>` on main), went back
    // for a second round, and its new commits — outside main — read `landed` in
    // review because the old merge carries the card's name.
    const id = "card-ripresa";
    const base = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "topics/ripresa", base);
    commit(repo, "ripresa.ts", RIGA(10), "primo giro");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "--no-ff", "-q", "-m", `merge task ${id}: primo giro`, "topics/ripresa");
    git(repo, "checkout", "-q", "topics/ripresa");
    const secondRound = commit(repo, "ripresa-2.ts", "x\n", "secondo giro");
    git(repo, "checkout", "-q", "main");

    const b = banco({ id, status: "review", deliveryBranch: "topics/ripresa", deliveryCommit: secondRound });
    await auditOneLanding(b.wiring, id);
    expect(b.card.landingState).not.toBe("landed");
  });
});

describe("a squash with no merge of its own still clears the debt", () => {
  test("a main commit tagged `(card <id8>)` retires the accusation", async () => {
    // Card's own branch, pruned after a squash land: nothing shares ancestry with main,
    // and the squash reformatted the lines, so content indexing alone reads not landed.
    const id = "card-squash-tag-0001";
    const base = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "topics/squash-tag", base);
    const own = commit(repo, "squash-tag.ts", [20, 21, 22].map(RIGA).join(""), "il lavoro di questa card");
    git(repo, "checkout", "-q", "main");
    commit(repo, "squash-tag-landed.ts", RIGA(220), `board: topics/squash-tag (card ${id.slice(0, 8)}) (#1)`);
    git(repo, "branch", "-D", "topics/squash-tag");

    const b = banco({ id, deliveryBranch: "topics/squash-tag", deliveryCommit: own });
    await auditOneLanding(b.wiring, id);
    expect(b.card.landingState).toBe("landed");
  });

  test("a main commit naming the branch retires the accusation", async () => {
    const id = "card-squash-branch-02";
    const base = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "topics/squash-branch-name", base);
    const own = commit(repo, "squash-branch.ts", [30, 31, 32].map(RIGA).join(""), "il lavoro di questa card");
    git(repo, "checkout", "-q", "main");
    commit(repo, "squash-branch-landed.ts", RIGA(230), "board: topics/squash-branch-name (#2)");
    git(repo, "branch", "-D", "topics/squash-branch-name");

    const b = banco({ id, deliveryBranch: "topics/squash-branch-name", deliveryCommit: own });
    await auditOneLanding(b.wiring, id);
    expect(b.card.landingState).toBe("landed");
  });

  test("the identical patch landed under ANOTHER card's name retires the accusation", async () => {
    // Two cards did the same work; card A's squash reached main first under its
    // own name, and card B is asked about its OWN (still-alive) commit.
    //
    // Dates are pinned (GIT_COMMITTER_DATE) instead of left to wall-clock time:
    // `cercaSupersessione` compares committer dates as ISO strings at second
    // precision, and a runner fast enough to land two commits in the same
    // second used to flip the verdict depending on how slow the machine was
    // (CI timeout on 2026-11-29, run 46269703643). The follow-up commit on main
    // is pinned five seconds after the branch work, well clear of that tie.
    const idA = "card-duplicata-a-01";
    const idB = "card-duplicata-b-02";
    const base = git(repo, "rev-parse", "main");
    const t0 = "2026-01-01T00:00:00+00:00";
    const t5 = "2026-01-01T00:00:05+00:00";

    const sameContent = [40, 41, 42].map(RIGA).join("");
    git(repo, "checkout", "-q", "-b", "topics/duplicata-b", base);
    const ownB = commit(repo, "duplicato.ts", sameContent, "il lavoro, fatto una volta", t0);

    git(repo, "checkout", "-q", "main");
    git(repo, "checkout", "-q", "-b", "topics/duplicata-a", base);
    commit(repo, "duplicato.ts", sameContent, "lo stesso lavoro, rifatto da un'altra card", t0);
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "--no-ff", "-q", "-m", `merge task ${idA}: il lavoro`, "topics/duplicata-a");
    // Main moved on past the squash: the file's CURRENT content no longer matches,
    // so a plain tree-content index would miss it. Only the HISTORY still carries
    // the matching patch, which is what the fix must go and ask.
    commit(repo, "duplicato.ts", [43, 44, 45].map(RIGA).join(""), "main continua a evolvere lo stesso file", t5);

    const b = banco({ id: idB, deliveryBranch: "topics/duplicata-b", deliveryCommit: ownB });
    await auditOneLanding(b.wiring, idB);
    expect(b.card.landingState).toBe("landed");
  });

  test("a genuinely unlanded branch is not waved through by coincidence", async () => {
    const id = "card-davvero-fuori-03";
    const base = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "topics/davvero-fuori", base);
    const own = commit(repo, "davvero-fuori.ts", [25, 26, 27].map(RIGA).join(""), "questo non e' atterrato da nessuna parte");
    git(repo, "checkout", "-q", "main");

    const b = banco({ id, deliveryBranch: "topics/davvero-fuori", deliveryCommit: own });
    await auditOneLanding(b.wiring, id);
    expect(b.card.landingState).toBe("unlanded");
  });
});

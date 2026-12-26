/**
 * Il CABLAGGIO della potatura, non la sua decisione.
 *
 * Le decisioni (chi si pota, chi si tiene, con che contratto di sicurezza) sono
 * gia' provate in `worktree-gc.test.ts`, su `sweepWorktrees`. Qui si prova la
 * cosa che l'estrazione da `server.ts` poteva rompere e che nessun altro test
 * guarda: che la fabbrica costruisca, che le dipendenze arrivino, e che il giro
 * completo si esegua senza toccare niente quando non c'e' niente da toccare.
 *
 * PERCHE' ESISTE. Il blocco viveva in fondo a `server.ts` come `function`
 * dichiarata, e i tre punti che lo usano stanno piu' in alto: si reggeva
 * sull'hoisting. Passando a una fabbrica, un errore di ORDINE non si vede al
 * typecheck — si vede a runtime, la prima volta che il timer scatta, cioe' due
 * minuti dopo il boot in produzione. Questo test e' il posto in cui si vede
 * subito.
 *
 * @covers WORKTREE-09, WORKTREE-14
 */
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeGcRunner, taskIdleDays, type WorktreeGcDeps } from "./worktree-gc-runner";
import { gitEnv } from "../../tests/setup/bun-test-preload";

/** Dipendenze inerti: rispondono, non fanno nulla, e registrano se le chiamano. */
function fakeDeps(over: Partial<WorktreeGcDeps> = {}): { deps: WorktreeGcDeps; toccati: string[]; annunci: unknown[]; db: Database } {
  const toccati: string[] = [];
  const annunci: unknown[] = [];
  const db = new Database(":memory:");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, updated_at TEXT, assigned_topic_id TEXT)");
  db.run("CREATE TABLE task_comments (id TEXT PRIMARY KEY, task_id TEXT, created_at TEXT)");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 1)");
  db.run("CREATE TABLE messages (session_key TEXT, timestamp TEXT)");
  const deps: WorktreeGcDeps = {
    db,
    broadcast: (msg) => { annunci.push(msg); },
    worktreeStore: { list: () => [] },
    trash: fakeTrash,
    worktreeManager: { delete: async (id) => { toccati.push(`delete:${id}`); return null; } },
    projectStore: { get: () => ({ path: "/tmp/non-esiste" }) },
    getTopicBySessionKey: () => null,
    resolveTopicCwd: () => null,
    svc: {
      get: () => null,
      release: () => { toccati.push("release"); },
      addComment: () => { toccati.push("addComment"); },
      recordDelivery: () => { toccati.push("recordDelivery"); },
    },
    isInFlight: () => false,
    worktreeOfTask: () => null,
    deliveryIsOnMain: async () => null,
    previewList: () => [],
    previewTeardown: async () => { toccati.push("previewTeardown"); },
    readProcesses: async () => [],
    settings: () => ({ abandonDays: 7, gcForeign: "merged", maxPerProject: 20 }),
    ...over,
  };
  return { deps, toccati, annunci, db };
}

/**
 * La coppia topic+task che la potatura risolve a partire da un worktree.
 * `projectId` NON compare qui: sulla card lo scrive il servizio task, e i test
 * che lo guardano se lo fanno restituire dal doppio di `svc.get`.
 */
function bindTask(db: Database, opts: { taskId: string; worktreeId: string; status: string }): void {
  const topicId = `topic-${opts.taskId}`;
  db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES (?, ?, ?)", [topicId, `topic:${opts.taskId}`, opts.worktreeId]);
  db.run(
    "INSERT INTO tasks (id, status, archived, updated_at, assigned_topic_id) VALUES (?, ?, 0, ?, ?)",
    [opts.taskId, opts.status, new Date().toISOString(), topicId],
  );
}

describe("il cablaggio della potatura dei worktree", () => {
  it("la fabbrica costruisce e pubblica i due tempi dell'avvio", () => {
    const { deps } = fakeDeps();
    const gc = createWorktreeGcRunner(deps);
    expect(typeof gc.runWorktreeGc).toBe("function");
    expect(typeof gc.slimWorktreeOfTask).toBe("function");
    // I due numeri erano letterali dentro `setTimeout`/`setInterval` in
    // `server.ts`: adesso li dichiara il modulo, e restano gli stessi.
    expect(gc.intervalMs).toBe(30 * 60_000);
    expect(gc.bootDelayMs).toBe(120_000);
  });

  it("un giro a vuoto non tocca NIENTE, e lo dice", async () => {
    // E' il caso che conta: senza worktree da valutare, un sottosistema che
    // distrugge deve restare fermo. Se qui comparisse un `delete`, sarebbe la
    // prova che il giro fa qualcosa per conto suo.
    const { deps, toccati } = fakeDeps();
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(esito).not.toBeNull();
    expect(esito!.total).toBe(0);
    expect(esito!.reaped).toBe(0);
    expect(toccati).toEqual([]);
  });

  it("un errore dentro il giro non propaga: la potatura non puo' abbattere il server", async () => {
    // Il `catch` finale c'era in `server.ts` e va con il codice, non col
    // chiamante: un timer che esplode ogni trenta minuti si nota tardi.
    const { deps } = fakeDeps({
      worktreeStore: { list: () => { throw new Error("store rotto"); } },
    });
    const gc = createWorktreeGcRunner(deps);
    expect(await gc.runWorktreeGc()).toBeNull();
  });

  it("lo sfoltimento di un task senza worktree e' un non-evento", async () => {
    const { deps, toccati } = fakeDeps();
    const gc = createWorktreeGcRunner(deps);
    await gc.slimWorktreeOfTask("t-inesistente");
    expect(toccati).toEqual([]);
  });

  it("un turno IN VOLO ferma lo sfoltimento prima di guardare il disco", async () => {
    // La guardia piu' importante di `slimWorktreeOfTask`: togliere
    // `node_modules` sotto i piedi di un agente che sta lavorando.
    const letture: string[] = [];
    const { deps } = fakeDeps({
      isInFlight: () => true,
      worktreeOfTask: (taskId) => { letture.push(taskId); return { id: "w1", absPath: "/tmp/x", projectId: "p" }; },
    });
    const gc = createWorktreeGcRunner(deps);
    await gc.slimWorktreeOfTask("t1");
    expect(letture).toEqual(["t1"]);   // ha risolto il worktree…
    // …e si e' fermato: nessuna chiamata al disco oltre l'esistenza.
  });
});

describe("le cartelle vive fermano la potatura", () => {
  /** A `ready` row as the store hands it over, just enough for the pass. */
  function readyRow(id: string, absPath: string) {
    return { id, project_id: "p", projectId: "p", abs_path: absPath, absPath, branch_name: `topics/${id}`, branchName: `topics/${id}`, mode: "branch", status: "ready" };
  }

  it("una sessione dentro la cartella la tiene, e nessuno chiede di chi sia", async () => {
    const { deps, toccati } = fakeDeps({
      worktreeStore: { list: () => [readyRow("w1", "/tmp/wt/w1")] },
      // The child did `cd server/`: it is still inside the worktree.
      liveCwds: () => ["/tmp/wt/w1/server"],
    });
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(esito!.kept).toBe(1);
    expect(esito!.reaped).toBe(0);
    expect(toccati).toEqual([]);
  });

  it("a sub-agent row keeps its worktree while running and for 24h after it ended", async () => {
    const run = async (state: string, endedAgoH: number | null) => {
      const f = fakeDeps({ worktreeStore: { list: () => [readyRow("w1", "/tmp/wt/w1")] } });
      const ended = endedAgoH === null ? null : new Date(Date.now() - endedAgoH * 3600_000).toISOString();
      f.db.run("CREATE TABLE IF NOT EXISTS subagents (id TEXT, cwd TEXT, state TEXT, ended_at TEXT)");
      f.db.run("INSERT INTO subagents (id, cwd, state, ended_at) VALUES ('a', '/tmp/wt/w1', ?, ?)", [state, ended]);
      return (await createWorktreeGcRunner(f.deps).runWorktreeGc())!.keptReasons["sessione viva nella cartella"];
    };
    expect(await run("running", null)).toBe(1);
    expect(await run("retired", 2)).toBe(1);
    expect(await run("retired", 30)).toBeUndefined();
  });

  it("a chat topic mid-turn keeps its worktree; without the topic the same one is reaped", async () => {
    const mk = (withTopic: boolean, active: boolean) => {
      const f = fakeDeps({
        worktreeStore: { list: () => [readyRow("w1", "/tmp/wt/w1")] },
        chatActive: () => active,
      });
      if (withTopic) f.db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES ('abcdef12-0000', 'x', 'w1')");
      return f;
    };
    const live = await createWorktreeGcRunner(mk(true, true).deps).runWorktreeGc();
    expect(live!.kept).toBe(1);
    expect(live!.keptReasons["sessione viva nella cartella"]).toBe(1);
    const noTopic = await createWorktreeGcRunner(mk(false, true).deps).runWorktreeGc();
    expect(noTopic!.keptReasons["sessione viva nella cartella"]).toBeUndefined();
    const idle = await createWorktreeGcRunner(mk(true, false).deps).runWorktreeGc();
    expect(idle!.keptReasons["sessione viva nella cartella"]).toBeUndefined();
  });

  it("a checkout outside Topics' root (an adopted session's) is never touched; one inside still is", async () => {
    // Claude Desktop's `<repo>/.claude/worktrees/x`, registered when its
    // session was adopted: no task, `reuse`, so without the guard it reads as
    // an orphan already on main and goes on the first pass.
    const row = { ...readyRow("w-ext", "/repo/.claude/worktrees/x"), mode: "reuse" };
    const { deps, toccati } = fakeDeps({
      worktreeStore: { list: () => [row, readyRow("w-in", "/topics-root/wt/w-in")] },
      worktreeManager: {
        delete: async (id) => { toccati.push(`delete:${id}`); return null; },
        worktreesDir: () => "/topics-root/wt",
      },
    });
    const esito = await createWorktreeGcRunner(deps).runWorktreeGc();
    expect(esito!.keptReasons["cartella fuori dai worktree di Topics"]).toBe(1);
    expect(toccati.some((t) => t.includes("w-ext"))).toBe(false);
    expect(toccati.some((t) => t.includes("w-in"))).toBe(true);
  });

  it("una cartella che comincia allo stesso modo non e' la stessa cartella", async () => {
    // `/tmp/wt/w1-bis` is not inside `/tmp/wt/w1`: without the trailing
    // separator any session would keep the neighbour's worktree alive.
    const { deps } = fakeDeps({
      worktreeStore: { list: () => [readyRow("w1", "/tmp/wt/w1")] },
      liveCwds: () => ["/tmp/wt/w1-bis"],
    });
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(esito!.kept).toBe(0);
    expect(esito!.keptReasons["sessione viva nella cartella"]).toBeUndefined();
  });

  it("senza sessioni vive la guardia non dice niente", async () => {
    const { deps } = fakeDeps({
      worktreeStore: { list: () => [readyRow("w1", "/tmp/wt/w1")] },
      liveCwds: () => [],
    });
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(esito!.kept).toBe(0);
    expect(esito!.keptReasons["sessione viva nella cartella"]).toBeUndefined();
  });
});

/**
 * A PROCESS OF TOPICS RUNNING IN THE CARD'S WORKTREE KEEPS IT WHOLE.
 *
 * The dispatcher slims a card's worktree when the card reaches review, and a
 * card waiting for a `run_command` wake gets there with the command still
 * running (the agent delivered, or a person moved the card). The GC pass
 * already refused to slim under a live Topics process; this entry point only
 * asked about a turn in flight and a preview, and took `node_modules` from
 * under a `bun test` or a dev server started with `wake: false`.
 */
describe("slimming a card's worktree with a Topics process running inside", () => {
  function worktreeWithNodeModules(): { root: string; absPath: string } {
    const root = mkdtempSync(join(tmpdir(), "slim-live-"));
    const repo = join(root, "repo");
    const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() }).exitCode;
    git(root, "init", "--quiet", "repo");
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    git(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    writeFileSync(join(repo, "README.md"), "base\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    const absPath = join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "topics/wt", absPath, "main");
    mkdirSync(join(absPath, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(absPath, "node_modules", "pkg", "index.js"), "x".repeat(1000));
    return { root, absPath };
  }

  for (const [name, running, kept] of [
    ["a running command keeps node_modules", true, true],
    ["with nothing running it goes", false, false],
  ] as const) {
    it(name, async () => {
      const { root, absPath } = worktreeWithNodeModules();
      const { deps } = fakeDeps({
        worktreeOfTask: () => ({ id: "w1", absPath, projectId: "p" }),
        listOwnedScripts: () => running
          ? [{ processId: "c1", pid: process.pid, projectPath: join(absPath, "server"), source: "command", status: "running" }]
          : [],
      });
      try {
        await createWorktreeGcRunner(deps).slimWorktreeOfTask("t1");
        expect(existsSync(join(absPath, "node_modules"))).toBe(kept);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

/**
 * LA POTATURA PARLA A UN TIMER, NON A UNA ROTTA.
 *
 * Ogni scrittura che fa su una card — il park `failed`, la riga nel thread, il
 * ramo di consegna timbrato — nasce dentro un `setInterval`, e dietro non c'e'
 * nessuna richiesta HTTP che ne trasmetta l'esito. Fino al 19/08/2026 la
 * fabbrica non aveva nemmeno un modo per farlo: `broadcast` non era fra le sue
 * dipendenze. Il risultato non era un errore, era il silenzio — la card
 * cambiava nel database e restava com'era su ogni schermo aperto, e la board
 * mostrava «in lavorazione» su un task parcheggiato alle tre di notte.
 *
 * Questi test guardano l'unica cosa che il typecheck non puo' guardare: che il
 * frame parta davvero da ognuno dei percorsi che scrivono.
 */
describe("la potatura ANNUNCIA cio' che scrive sulle card", () => {
  /** Il doppio del servizio task: una card sola, con l'id di BOARD sopra. */
  function svcConCard(taskId: string, toccati: string[], patch: Record<string, unknown> = {}) {
    const task = { id: taskId, projectId: "board-hash-1", text: "una card", deliveryCommit: null, deliveryBranch: null, ...patch };
    return {
      get: (id: string) => (id === taskId ? { task } : null),
      release: () => { toccati.push("release"); },
      addComment: () => { toccati.push("addComment"); },
      setDeliveryBranch: () => { toccati.push("setDeliveryBranch"); },
      recordDelivery: () => { toccati.push("recordDelivery"); },
    };
  }

  /** Un worktree in modo `branch` il cui ramo non risolve piu': la riga fantasma. */
  function fantasma(worktreeId: string) {
    return {
      list: () => [{ id: worktreeId, projectId: "store-uuid-1", absPath: "/tmp/questa-cartella-non-esiste", branchName: "topics/fantasma", mode: "branch" }],
    };
  }

  it("un task parcheggiato `failed` esce sul filo, non solo nel database", async () => {
    // Il percorso `abandon`: ramo sparito sotto un task che dichiara di
    // starci lavorando. `release` lo declassa, e senza annuncio la board
    // continuerebbe a mostrarlo in lavorazione fino al ricaricamento.
    const toccati: string[] = [];
    const { deps, annunci, db } = fakeDeps({
      worktreeStore: fantasma("w-abbandonato"),
      projectStore: { get: () => null },          // niente repo ⇒ ramo "gone"
      worktreeManager: { delete: async () => true },
      svc: svcConCard("t-abbandonato", toccati),
    });
    bindTask(db, { taskId: "t-abbandonato", worktreeId: "w-abbandonato", status: "in_progress" });

    const esito = await createWorktreeGcRunner(deps).runWorktreeGc();

    expect(esito!.abandoned).toBe(1);
    expect(toccati).toContain("release");
    expect(annunci).toEqual([
      { type: "task:updated", projectId: "board-hash-1", task: expect.objectContaining({ id: "t-abbandonato" }) },
    ]);
  });

  it("lo scioglimento di una card in review esce sul filo allo stesso modo", async () => {
    // `unbind` NON declassa: la card resta in review. Cambia comunque, perche'
    // perde il legame col worktree, ed e' quel legame a decidere se il bottone
    // che apre la cartella ha ancora un posto dove andare.
    const toccati: string[] = [];
    const { deps, annunci, db } = fakeDeps({
      worktreeStore: fantasma("w-slegato"),
      projectStore: { get: () => null },
      worktreeManager: { delete: async () => true },
      svc: svcConCard("t-slegato", toccati),
    });
    bindTask(db, { taskId: "t-slegato", worktreeId: "w-slegato", status: "review" });

    const esito = await createWorktreeGcRunner(deps).runWorktreeGc();

    expect(esito!.unbound).toBe(1);
    expect(toccati).toContain("release");
    expect(annunci).toHaveLength(1);
    expect(annunci[0]).toMatchObject({ type: "task:updated", projectId: "board-hash-1" });
  });

  it("il `projectId` annunciato e' quello della CARD, mai quello del worktree", async () => {
    // I due id vivono in namespace diversi: `wt.projectId` e' l'uuid del
    // projectStore, la board filtra per l'id scritto sulla card. Passare il
    // primo non solleva niente e non si vede da nessuna parte: il client
    // riceve il frame e lo butta, che e' il silenzio da cui siamo partiti.
    const toccati: string[] = [];
    const { deps, annunci, db } = fakeDeps({
      worktreeStore: fantasma("w-namespace"),
      projectStore: { get: () => null },
      worktreeManager: { delete: async () => true },
      svc: svcConCard("t-namespace", toccati),
    });
    bindTask(db, { taskId: "t-namespace", worktreeId: "w-namespace", status: "in_progress" });

    await createWorktreeGcRunner(deps).runWorktreeGc();

    const frame = annunci[0] as { projectId: string };
    expect(frame.projectId).toBe("board-hash-1");
    expect(frame.projectId).not.toBe("store-uuid-1");
  });

  it("anche la riga scritta nel thread viene annunciata", async () => {
    // Il worktree tenuto per modifiche non committate: la potatura non
    // distrugge niente, ma SCRIVE — ed e' proprio quella riga che dice
    // all'umano dove sta il suo lavoro. Arrivare solo al prossimo
    // ricaricamento vuol dire arrivare dopo che l'ha gia' cercato.
    const dir = mkdtempSync(join(tmpdir(), "gc-runner-sporco-"));
    try {
      const toccati: string[] = [];
      const { deps, annunci, db } = fakeDeps({
        // `reuse`: il ramo non e' suo, quindi la riga fantasma non entra in
        // gioco e si arriva alla sonda dello sporco. La cartella esiste ma non
        // e' un repo git: `git status` esce non-zero, e chi non ha potuto
        // guardare non ha il diritto di distruggere.
        worktreeStore: { list: () => [{ id: "w-sporco", projectId: "store-uuid-1", absPath: dir, branchName: null, mode: "reuse" }] },
        worktreeManager: { delete: async () => true },
        svc: svcConCard("t-sporco", toccati),
      });
      bindTask(db, { taskId: "t-sporco", worktreeId: "w-sporco", status: "done" });

      const esito = await createWorktreeGcRunner(deps).runWorktreeGc();

      expect(esito!.kept).toBe(1);
      expect(toccati).toContain("addComment");
      expect(annunci).toHaveLength(1);
      expect(annunci[0]).toMatchObject({ type: "task:updated", projectId: "board-hash-1" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("un filo rotto non ferma la potatura: l'annuncio e' best-effort", async () => {
    // La regola di tutto questo file: nessun effetto di contorno puo' abbattere
    // un giro che serve a liberare spazio. Se il broadcast alza, il task e'
    // gia' parcheggiato e la cartella va rimossa lo stesso.
    const toccati: string[] = [];
    const { deps, db } = fakeDeps({
      worktreeStore: fantasma("w-filo-rotto"),
      projectStore: { get: () => null },
      worktreeManager: { delete: async () => true },
      svc: svcConCard("t-filo-rotto", toccati),
      broadcast: () => { throw new Error("client staccati"); },
    });
    bindTask(db, { taskId: "t-filo-rotto", worktreeId: "w-filo-rotto", status: "in_progress" });

    const esito = await createWorktreeGcRunner(deps).runWorktreeGc();

    expect(esito).not.toBeNull();
    expect(esito!.abandoned).toBe(1);
    expect(toccati).toContain("release");
  });
});

/**
 * UNA PASSATA ALLA VOLTA.
 *
 * Quattro punti lanciano la potatura (boot, timer, rotta `/__daemon`, `runGc`).
 * Finché leggeva soltanto, due giri sovrapposti erano lavoro doppio e basta.
 * Da quando SCRIVE — il residuo committato sul ramo — due `git add` nella
 * stessa cartella si contendono `index.lock`, e chi perde non riprova.
 * Misurato il 19/08/2026 al primo giro col codice nuovo: sette worktree persi
 * per «Unable to create index.lock: File exists».
 */
describe("rientro della potatura", () => {
  // A pass reads the store a fixed number of times (the sweep, then the cap check),
  // so «the pass ran once» is read as «the reads of one pass», measured on a lone pass.
  async function readsOfOnePass(): Promise<number> {
    let reads = 0;
    const { deps } = fakeDeps({ worktreeStore: { list: () => { reads += 1; return []; } } });
    await createWorktreeGcRunner(deps).runWorktreeGc();
    return reads;
  }

  it("due chiamate sovrapposte condividono LA STESSA passata", async () => {
    const perPass = await readsOfOnePass();
    let giri = 0;
    const { deps } = fakeDeps({ worktreeStore: { list: () => { giri += 1; return []; } } });
    const gc = createWorktreeGcRunner(deps);

    const a = gc.runWorktreeGc();
    const b = gc.runWorktreeGc();

    // Non «due passate che finiscono uguale»: proprio lo stesso oggetto, così
    // chi arriva secondo legge l'esito vero invece di un `null` da interpretare.
    expect(a).toBe(b);
    await Promise.all([a, b]);
    expect(giri).toBe(perPass);
  });

  it("finita la passata, la successiva riparte davvero (non è un interruttore a senso unico)", async () => {
    let giri = 0;
    const { deps } = fakeDeps({ worktreeStore: { list: () => { giri += 1; return []; } } });
    const gc = createWorktreeGcRunner(deps);

    await gc.runWorktreeGc();
    await gc.runWorktreeGc();

    expect(giri).toBe(2 * (await readsOfOnePass()));
  });
});

/**
 * `pending` ROWS ENTER THE SWEEP.
 *
 * The only writer of `pending -> ready|error` is the in-memory closure of
 * `create()`: a restart mid-materialise (or an update the DB swallowed) left
 * the row `pending` forever, and the sweep (`list({ status: "ready" })`)
 * skipped it every round. The UI showed the loader, the folder (up to ~200 MB)
 * and the branch stayed. Three weeks of evidence on two projects, 2026-09-03.
 *
 * The three lines not to get wrong: a `pending` row in THIS process's hands is
 * never touched, however old (the per-project queue can hold it behind other
 * installs); a fresh one neither; a stale one with folder and branch is
 * repaired (back to `ready`, with the frame for the UI) and the same sweep
 * judges it.
 */
describe("le righe pending stantie", () => {
  const OLD = new Date(Date.now() - 60 * 60_000).toISOString();

  function realRepo(): { root: string; repo: string; absPath: string } {
    const root = mkdtempSync(join(tmpdir(), "gc-pending-"));
    const repo = join(root, "repo");
    const run = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() }).exitCode;
    expect(run(root, "init", "--quiet", "repo")).toBe(0);
    run(repo, "config", "user.email", "t@t.t");
    run(repo, "config", "user.name", "t");
    run(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    writeFileSync(join(repo, "README.md"), "base\n");
    run(repo, "add", "-A");
    expect(run(repo, "commit", "-q", "-m", "base")).toBe(0);
    const absPath = join(root, "wt");
    expect(run(repo, "worktree", "add", "-q", "-b", "topics/wt", absPath, "main")).toBe(0);
    return { root, repo, absPath };
  }

  function pendingRow(absPath: string, createdAt: string) {
    return { id: "w-pend", projectId: "p", absPath, branchName: "topics/wt", mode: "branch", status: "pending", createdAt };
  }

  it("stantia, con cartella e ramo: torna `ready`, la UI lo sente, e la passata la giudica", async () => {
    const { root, repo, absPath } = realRepo();
    const updates: Array<{ id: string; patch: unknown }> = [];
    try {
      const row = pendingRow(absPath, OLD);
      const { deps, toccati, annunci } = fakeDeps({
        worktreeStore: { list: () => [row], update: (id, patch) => { updates.push({ id, patch }); return { ...row, ...patch }; } },
        projectStore: { get: () => ({ path: repo }) },
      });
      const gc = createWorktreeGcRunner(deps);
      const esito = await gc.runWorktreeGc();

      expect(updates).toEqual([{ id: "w-pend", patch: { status: "ready" } }]);
      const frames = annunci as Array<{ type?: string; worktree?: { status?: string } }>;
      expect(frames.some((m) => m?.type === "worktree:updated" && m.worktree?.status === "ready")).toBe(true);
      // Orphan, clean, branch level with main: the SAME sweep collects it.
      expect(esito!.total).toBe(1);
      expect(toccati).toContain("delete:w-pend");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("in mano a questo processo: non si tocca, per quanto vecchia", async () => {
    const updates: unknown[] = [];
    const deletedIds: string[] = [];
    const { deps } = fakeDeps({
      worktreeStore: { list: () => [pendingRow("/tmp/non-esiste", OLD)], update: (id, patch) => { updates.push({ id, patch }); return null; } },
      worktreeManager: { delete: async (id) => { deletedIds.push(id); return null; }, isMaterialising: () => true },
    });
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(esito!.total).toBe(0);
    expect(updates).toEqual([]);
    expect(deletedIds).toEqual([]);
  });

  it("fresca: la grazia la copre anche senza `isMaterialising`", async () => {
    const { deps, toccati } = fakeDeps({
      worktreeStore: { list: () => [pendingRow("/tmp/non-esiste", new Date().toISOString())] },
    });
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(esito!.total).toBe(0);
    expect(toccati).toEqual([]);
  });

  it("stantia, senza cartella ne' ramo: non si ripara, ma la passata la raccoglie come riga fantasma", async () => {
    const updates: unknown[] = [];
    const { deps, toccati } = fakeDeps({
      worktreeStore: { list: () => [pendingRow("/tmp/non-esiste", OLD)], update: (id, patch) => { updates.push({ id, patch }); return null; } },
      projectStore: { get: () => ({ path: "/tmp/non-esiste-repo" }) },
    });
    const gc = createWorktreeGcRunner(deps);
    const esito = await gc.runWorktreeGc();
    expect(updates).toEqual([]);
    expect(esito!.total).toBe(1);
    expect(toccati).toContain("delete:w-pend");
  });
});

/**
 * THE CLOCK THAT NEVER TICKED.
 *
 * `taskIdleDays` feeds the ONE decision in `worktree-gc.ts` that frees a
 * checkout from a card nobody is working (`abandon`, after seven days). It used
 * to take the maximum with `tasks.updated_at` in it, and the dispatcher
 * rewrites that column every 60 seconds while it HOLDS the card: measured
 * 2026-09-17 on the live DB, 8 `in_progress` tasks out of 8 with an
 * `updated_at` younger than 10 minutes, 6 of them silent for 2 days, and zero
 * abandons in the whole history of the log. These tests pin the two halves:
 * the chip does not count, the work does.
 *
 * @covers KANBAN-92
 */
describe("l'inattivita' di un task si misura sul lavoro, non sul chip", () => {
  const DAY = 86_400_000;

  function dbConTask(opts: { updatedAt: string; topicId?: string }): Database {
    const db = new Database(":memory:");
    db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, updated_at TEXT, assigned_topic_id TEXT)");
    db.run("CREATE TABLE task_comments (id TEXT PRIMARY KEY, task_id TEXT, kind TEXT, created_at TEXT)");
    db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 1)");
    db.run("CREATE TABLE messages (session_key TEXT, timestamp TEXT)");
    db.run("CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT, created_at TEXT, ended_at TEXT)");
    db.run("INSERT INTO tasks (id, status, archived, updated_at, assigned_topic_id) VALUES ('t1', 'in_progress', 0, ?, ?)",
      [opts.updatedAt, opts.topicId ?? null]);
    return db;
  }

  function comment(db: Database, id: string, kind: string, at: string): void {
    db.run("INSERT INTO task_comments (id, task_id, kind, created_at) VALUES (?, 't1', ?, ?)", [id, kind, at]);
  }

  it("ultimo commento a 9 giorni e chip riscritto adesso: l'inattivita' e' 9 giorni", () => {
    const now = Date.now();
    const db = dbConTask({ updatedAt: new Date(now).toISOString() });
    comment(db, "c1", "comment", new Date(now - 9 * DAY).toISOString());
    // The chip rewritten while the card is held: this is the row that used to
    // zero the measure, and it is the one that must stop voting.
    comment(db, "c2", "service", new Date(now - 60_000).toISOString());
    comment(db, "c3", "status", new Date(now - 60_000).toISOString());
    const days = taskIdleDays(db, "t1");
    expect(days).not.toBeNull();
    expect(days!).toBeGreaterThan(8.9);
    expect(days!).toBeLessThan(9.1);
  });

  it("un messaggio del topic vale come lavoro, e vince sul commento piu' vecchio", () => {
    const now = Date.now();
    const db = dbConTask({ updatedAt: new Date(now).toISOString(), topicId: "tp1" });
    db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES ('tp1', 'topic:tp1', NULL)");
    comment(db, "c1", "comment", new Date(now - 9 * DAY).toISOString());
    db.run("INSERT INTO messages (session_key, timestamp) VALUES ('topic:tp1', ?)", [new Date(now - 2 * DAY).toISOString()]);
    const days = taskIdleDays(db, "t1")!;
    expect(days).toBeGreaterThan(1.9);
    expect(days).toBeLessThan(2.1);
  });

  it("un tentativo finito e' un turno che e' girato davvero", () => {
    const now = Date.now();
    const db = dbConTask({ updatedAt: new Date(now).toISOString() });
    comment(db, "c1", "comment", new Date(now - 9 * DAY).toISOString());
    db.run("INSERT INTO task_attempts (id, task_id, created_at, ended_at) VALUES ('a1', 't1', ?, ?)",
      [new Date(now - 9 * DAY).toISOString(), new Date(now - 3 * DAY).toISOString()]);
    const days = taskIdleDays(db, "t1")!;
    expect(days).toBeGreaterThan(2.9);
    expect(days).toBeLessThan(3.1);
  });

  it("senza tabella dei tentativi si perde un voto, non la risposta", () => {
    // A `null` here is not caution: the GC reads it as "don't touch", so a
    // missing table would hide the very staleness this function measures.
    const now = Date.now();
    const db = dbConTask({ updatedAt: new Date(now).toISOString() });
    db.run("DROP TABLE task_attempts");
    comment(db, "c1", "comment", new Date(now - 9 * DAY).toISOString());
    const days = taskIdleDays(db, "t1")!;
    expect(days).toBeGreaterThan(8.9);
  });

  it("nessun segno di lavoro: la risposta e' null, e il GC non tocca niente", () => {
    const now = Date.now();
    const db = dbConTask({ updatedAt: new Date(now).toISOString() });
    comment(db, "c1", "service", new Date(now - 60_000).toISOString());
    expect(taskIdleDays(db, "t1")).toBeNull();
  });

  it("il transcript sul disco vota anche quando le tabelle tacciono", () => {
    const now = Date.now();
    const db = dbConTask({ updatedAt: new Date(now).toISOString(), topicId: "tp1" });
    db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES ('tp1', 'topic:tp1', NULL)");
    comment(db, "c1", "comment", new Date(now - 9 * DAY).toISOString());
    const days = taskIdleDays(db, "t1", () => now - 4 * DAY)!;
    expect(days).toBeGreaterThan(3.9);
    expect(days).toBeLessThan(4.1);
  });
});

/**
 * A card sent back to `todo` loses `assigned_topic_id` (release()), and the
 * sweep read its worktree as an orphan: folder and row freed between two
 * turns, so the next attempt restarted from main (110 of 111 worktree changes
 * in 48 h, 2026-12-13). The attempt row still names the card.
 */
describe("a live card's worktree is not an orphan once its topic is unbound", () => {
  function repoWithWork() {
    const root = mkdtempSync(join(tmpdir(), "gc-runner-live-"));
    const repo = join(root, "repo");
    const wt = join(root, "wt");
    mkdirSync(repo);
    const git = (cwd: string, ...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    };
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "f.txt"), "base\n");
    git(repo, "add", "."); git(repo, "commit", "-qm", "base");
    git(repo, "worktree", "add", "-q", "-b", "topics/live", wt);
    writeFileSync(join(wt, "f.txt"), "work\n");
    git(wt, "commit", "-qam", "work");
    return { root, repo, wt, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }

  async function sweep(withAttempt: boolean) {
    const g = repoWithWork();
    try {
      const { deps, toccati, db } = fakeDeps({
        worktreeStore: { list: () => [{ id: "w-live", projectId: "p", absPath: g.wt, branchName: "topics/live", mode: "branch", createdAt: "2026-01-01T00:00:00.000Z" }] },
        projectStore: { get: () => ({ path: g.repo }) },
      });
      // The topic still points at the worktree, the card no longer points at the topic.
      db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES ('topic-1', 'topic:1', 'w-live')");
      db.run("INSERT INTO tasks (id, status, archived, updated_at, assigned_topic_id) VALUES ('t-live', 'todo', 0, ?, NULL)", [new Date().toISOString()]);
      if (withAttempt) {
        db.run("CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT, worktree_id TEXT, state TEXT, created_at TEXT)");
        db.run("INSERT INTO task_attempts VALUES ('a1', 't-live', 'w-live', 'delivered', '2026-12-13T00:00:00.000Z')");
      }
      const esito = await createWorktreeGcRunner(deps).runWorktreeGc();
      return { esito, toccati, stillThere: existsSync(g.wt) };
    } finally { g.cleanup(); }
  }

  it("a 'todo' card with commits keeps its worktree row and folder", async () => {
    const { esito, toccati, stillThere } = await sweep(true);
    expect(toccati.filter((t) => t.startsWith("delete:"))).toEqual([]);
    expect(esito!.kept).toBe(1);
    expect(stillThere).toBe(true);
  });

  it("control: without the attempt row the same worktree reads as an orphan and is freed", async () => {
    const { toccati } = await sweep(false);
    expect(toccati).toContain("delete:w-live");
  });
});

describe("the runner asks the merged pull request", () => {
  it("a done card on a squashed branch is reaped with no warning, and a leftover branch goes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gc-merged-pr-"));
    try {
      const repo = join(dir, "repo");
      mkdirSync(repo);
      const git = (...args: string[]) => {
        const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env: gitEnv() });
        if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
        return r.stdout.toString().trim();
      };
      const commit = (body: string) => {
        writeFileSync(join(repo, "a.txt"), body);
        git("add", "-A");
        git("commit", "-qm", body.trim() || "c");
        return git("rev-parse", "HEAD");
      };
      git("init", "-q", "-b", "main");
      commit("base\n");
      git("checkout", "-qb", "topics/card");
      const tip = commit("card\n");
      git("checkout", "-q", "main");
      git("merge", "-q", "--squash", "topics/card");
      git("commit", "-qm", "card (#1)");
      const mergeCommit = git("rev-parse", "HEAD");
      commit("main moved on\n");
      git("branch", "topics/left-behind", tip);

      const pr = { number: 1, state: "MERGED" as const, mergeCommit, headRefOid: tip, armed: false, dequeued: false, intoDefault: true };
      const { deps, toccati, db } = fakeDeps({
        worktreeStore: { list: () => [{ id: "w1", projectId: "p", absPath: join(dir, "gone"), branchName: "topics/card", mode: "branch", status: "ready" }] as never },
        projectStore: { get: () => ({ path: repo }), list: () => [{ id: "p", slug: "p", path: repo }] },
        mergedPrLookup: async () => ({ ok: true, value: [pr] }),
        mergedPrIndex: async () => ({ ok: true, value: new Map([["topics/left-behind", [pr]]]) }),
      });
      for (const column of ["delivery_branch", "prior_branch", "base_branch", "past_delivery_branches"]) db.run(`ALTER TABLE tasks ADD COLUMN ${column} TEXT`);
      bindTask(db, { taskId: "t1", worktreeId: "w1", status: "done" });
      deps.worktreeManager.delete = async (id) => { toccati.push(`delete:${id}`); return true; };

      const got = await createWorktreeGcRunner(deps).runWorktreeGc();
      expect(got!.reaped).toBe(1);
      expect(got!.leftoverBranches).toEqual(["topics/left-behind"]);
      expect(toccati).toContain("delete:w1");
      expect(toccati).not.toContain("addComment");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

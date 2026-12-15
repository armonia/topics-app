/**
 * Landing audit — "done" must mean "è nel prodotto".
 *
 * The failure this exists for: on 2026-07-19 a task was approved, its branch was
 * reaped, and its 139 lines never reached main. Nobody noticed for 8 days,
 * because the board's notion of "done" was a column, not a fact about the repo.
 *
 * The audit closes that loop. At delivery time (the transition into `review`) we
 * record the branch tip — the COMMIT, because the branch itself is reaped as
 * soon as it lands and cannot be the durable handle. Periodically we ask the
 * repo whether that commit's content is on main, by CONTENT rather than
 * ancestry so a squash-land still reads as landed, and stamp the verdict on the
 * task. The board then shows the number of delivered-but-not-landed tasks.
 *
 * Deliberately conservative: a commit the repo no longer has is `unverifiable`,
 * never `unlanded`. A false "all good" is what cost us the work; a false alarm
 * would cost trust just as fast.
 */

import type { CommitStatus } from "./branch-status";
import type { LandingEsito } from "./landing-verdict";

/**
 * 'landed' = content is on main · 'unlanded' = provably not · 'unverifiable' =
 * can't tell · 'superseded' = provably not, E VA BENE COSI'.
 *
 * ── Perche' il quarto ─────────────────────────────────────────────────────
 * I primi tre rispondono tutti alla stessa domanda — «il contenuto e' su
 * main?» — e sono un fatto sul repo. `superseded` risponde a un'altra:
 * qualcuno ha guardato quel ramo e ha DECISO di non portarlo dentro, perche'
 * un'altra implementazione ha vinto o perche' il lavoro era gia' arrivato per
 * un'altra strada.
 *
 * Senza questo stato quella decisione era indistinguibile da una dimenticanza:
 * la card restava `unlanded` con un commit vero, quindi accendeva il chip «non
 * su main» e il contatore rosso in cima alla board, per sempre. Misurato il
 * 18/08/2026: tre card chiuse apposta senza landare — due perche' il loro
 * ramo portava il doppione di un cancello gia' su main, una perche' fra due
 * rimedi allo stesso guasto ne era stato scelto l'altro — e tutte e tre
 * contate come debito.
 *
 * Un debito che nessuno intende pagare non e' un debito: e' rumore, e il
 * rumore su un contatore lo rende inguardabile. `superseded` lo scrive UNA
 * volta un umano, e l'audit non lo tocca piu' (vedi il filtro in
 * `auditCandidates`): non e' una misura da rifare, e' una decisione presa.
 */
/**
 * `unpushed`: on the local main (merge confirmed) but the push to origin
 * failed. Only the land and the periodic push sweep write it.
 */
export type LandingState = "landed" | "unlanded" | "unverifiable" | "superseded" | "unpushed";

export interface AuditTask {
  id: string;
  projectId: string;
  /** Branch recorded at delivery time (diagnostics / the message to the human). */
  deliveryBranch: string | null;
  /** Branch tip recorded at delivery time — the durable handle. */
  deliveryCommit: string | null;
  /** `review` or `done`, when the caller knows it: only the log line reads it. */
  status?: string;
}

/** Map a repo verdict onto the audit's vocabulary. Pure. */
export function classifyLanding(status: CommitStatus): LandingState {
  if (status === "merged") return "landed";
  if (status === "unmerged" || status === "reverted") return "unlanded";
  // `gone`  — the commit is no longer in the repo (pruned, or the project
  //           moved). Saying "unlanded" would cry wolf on every old task.
  // `empty` — the delivery commit carries no source change, so it cannot speak
  //           for the branch under it. NOT "landed": that answer is what let a
  //           card claim main while its work sat outside (53fc5aed). The caller
  //           asks the branch instead; until it does, "I don't know".
  return "unverifiable";
}

/**
 * IL VERDETTO RICCO, tradotto nel vocabolario di tre stati.
 *
 * `unmerged` è una risposta a una domanda sola («la punta è dentro?»), e la
 * board ne fa un'accusa: «non su main, landalo». Ma fra il lavoro che manca e il
 * lavoro che manca PERCHÉ QUALCUN ALTRO L'HA RIFATTO MEGLIO c'è la differenza fra
 * un debito e un fossile, e sulle 14 card misurate il 13/08 i fossili erano tre.
 * Un elenco dove il debito sta in mezzo ai fossili è un elenco che si smette di
 * leggere, ed è esattamente com'era finito (`landing-verdict.ts`).
 *
 * Quindi solo `fuori` accusa. `superato` e `non-decidibile` diventano «non lo
 * so»: non sono un'assoluzione, sono l'assenza di un'accusa — e la pastiglia
 * rossa, che vive su `unlanded`, tace (`shared/board.showsLandingDebt`).
 */
export function classifyLandingEsito(esito: LandingEsito): LandingState {
  if (esito === "dentro") return "landed";
  if (esito === "fuori") return "unlanded";
  return "unverifiable";
}

export interface LandingAuditDeps {
  /**
   * Tasks worth auditing: not archived, terminal-or-delivered (`review`/`done`)
   * and carrying a recorded delivery commit.
   */
  listCandidates: () => AuditTask[];
  /** Absolute path of the project's main checkout, or null when unknown. */
  repoPath: (projectId: string) => string | null;
  /** Content-aware status of a commit relative to main (commitStatusFromRepo). */
  commitStatus: (repoPath: string, commit: string) => Promise<CommitStatus>;
  /**
   * LA SECONDA DOMANDA, e si paga solo su chi ha già risposto «fuori».
   *
   * `commitStatus` costa tre comandi git e chiude il caso su quasi tutte le
   * card. Quando dice `unmerged` non ha ancora finito di chiedere: restano la
   * patch inversa sul ramo vivo e la supersessione, che costano un indice delle
   * righe di main e vanno pagate solo qui — su una board di 234 consegne
   * riguardano dieci righe.
   *
   * Assente ⇒ ci si ferma alla prima risposta: l'audit resta quello di prima,
   * più severo, mai più permissivo.
   */
  debtVerdict?: (task: AuditTask, repoPath: string) => Promise<LandingState>;
  /**
   * LA TERZA MANIGLIA, e l'unica che regge quando le altre due sono sparite.
   *
   * Il land scrive su main un commit di fusione che porta il nome della card
   * (`merge task <id>: …`, vedi `task-automerge.ts`). Quel commit non lo pota
   * nessuno: sopravvive al ramo, e sopravvive al commit di consegna che non è
   * mai stato registrato. È la stessa prova che un umano va a cercare a mano.
   *
   * Si paga SOLO dove le altre risposte tacciono, cioè su `unverifiable`: un
   * `landed` è già provato, e un `unlanded` provato dal commit non si ribalta
   * (dopo il land la card può aver prodotto altro, e quello è ancora fuori).
   *
   * `null` = nessun merge trovato, che non è una smentita: si resta su «non lo
   * so». Assente ⇒ la domanda non si fa, e l'audit resta quello di prima.
   */
  landedMerge?: (task: AuditTask, repoPath: string) => Promise<boolean | null>;
  /**
   * The verdict is asked of the PUBLISHED main (origin/main) where there is
   * one. A card that is not there may still be on the local main: that is
   * `unpushed`, not `landed` and not `unlanded`. Absent: no such question.
   */
  localOnly?: (task: AuditTask, repoPath: string) => Promise<boolean>;
  /**
   * Is the delivery commit an ANCESTOR of the main the verdict is asked of? `null` = git could not say.
   * Asked only of a card still in review whose deduction came out `landed` (see `auditLandings`).
   * Absent: no such question, and the deduction stands as before.
   */
  onMain?: (repoPath: string, commit: string) => Promise<boolean | null>;
  /** Persist the verdict (landing_state + landing_checked_at). */
  record: (taskId: string, state: LandingState, checkedAt: string) => void;
  /** Called once per task that flipped INTO `unlanded` — the human must see it. */
  onNewlyUnlanded?: (task: AuditTask) => void;
  /** Called on EVERY pass for a done card measured `unlanded`: the caller decides whether to reopen it. */
  onDoneUnlanded?: (task: AuditTask, repoPath: string) => Promise<void>;
  /** Previous verdict, to detect the edge into `unlanded`. */
  previousState: (taskId: string) => LandingState | null;
  now: () => string;
  log: (msg: string) => void;
}

export interface LandingAuditSummary {
  checked: number;
  landed: number;
  unlanded: number;
  unverifiable: number;
  /**
   * Non lo produce questa passata — `superseded` lo scrive un umano e l'audit
   * quelle card non le guarda nemmeno. Sta qui perche' il conteggio indicizza
   * il riepilogo con lo stato (`summary[state] += 1`): senza la voce, aggiungere
   * uno stato al vocabolario romperebbe la somma invece del compilatore.
   */
  superseded: number;
  /** Same reason as `superseded`: the audit never produces it (the push sweep owns it). */
  unpushed: number;
}

/**
 * One audit pass. Best-effort per task: a git hiccup on one project never
 * aborts the sweep, and an unreadable repo yields `unverifiable`, not a scare.
 */
export async function auditLandings(deps: LandingAuditDeps): Promise<LandingAuditSummary> {
  const summary: LandingAuditSummary = { checked: 0, landed: 0, unlanded: 0, unverifiable: 0, superseded: 0, unpushed: 0 };
  const outside = { done: 0, review: 0 };
  const checkedAt = deps.now();

  for (const task of deps.listCandidates()) {
    const before = deps.previousState(task.id);
    // Senza consegna registrata non c'è niente da VERIFICARE, e si tace. Ma se
    // sulla card c'è già scritto «non è su main», tacere non è neutrale: è
    // lasciare in piedi un'accusa che nessuno può più sostenere. `markLandPending`
    // scrive quel timbro appena il land viene CHIESTO e conta su questa passata
    // per correggerlo; finché la passata saltava le card senza commit, l'accusa
    // era definitiva (13 card su topics-app il 18/08, la più vecchia da 6 giorni).
    // Quindi si prosegue, ma per RITIRARE: senza commit l'unica risposta possibile
    // è «non lo so», più il merge del land se su main c'è.
    if (!task.deliveryCommit && before !== "unlanded") continue;
    try {
      const repo = deps.repoPath(task.projectId);
      const status = repo && task.deliveryCommit
        ? await deps.commitStatus(repo, task.deliveryCommit)
        : null;
      let state: LandingState = status ? classifyLanding(status) : "unverifiable";
      // TWO REASONS TO ASK A SECOND TIME, and they are opposites.
      //
      // `unlanded` is an ACCUSATION, and it gets one more question before it is
      // written: the content may be over there anyway (the inverse patch), or
      // somebody else may have redone that work — in which case there is
      // nothing left to land.
      //
      // `empty` is the reverse: an ACQUITTAL nobody earned. The delivery commit
      // touches nothing (the `--allow-empty` used to retrigger the checks is
      // the common way to get there), so "every file it touches is identical on
      // main" is vacuously true, and the card read `landed` over a whole branch
      // that was still outside — 958 lines on 53fc5aed, 2026-09-09. In both
      // cases the real answer belongs to the BRANCH, which is exactly what
      // `debtVerdict` goes and asks.
      //
      // NOT on `reverted`: that answer is already about the content (the
      // change applies forward on main again), and the line index would read
      // the files the revert left alone as the work being there.
      if (((state === "unlanded" && status !== "reverted") || status === "empty") && repo && deps.debtVerdict) {
        state = await deps.debtVerdict(task, repo);
      }
      // Restato un «non lo so» (commit potato, o mai registrato), c'è ancora il
      // merge del land su main: porta il nome della card e non lo pota nessuno.
      if (state === "unverifiable" && repo && deps.landedMerge) {
        if ((await deps.landedMerge(task, repo)) === true) state = "landed";
      }
      // A CARD STILL IN REVIEW HAS NOT BEEN LANDED BY THE BOARD: whatever landed it has to be visible as
      // a merge, either its delivery commit inside main or the land's own `merge task <id>`. A content
      // guess is not enough there: on card 572f8a09 it read a merge delivery as "already on main", the
      // CI phase and then a session trusted the field, and the card closed with its work outside main
      // (c2908b93). On a done card the deduction keeps its other proofs (a land copies commits, and
      // the copy is not an ancestor); in review it says "cannot tell" until a merge is seen.
      if (state === "landed" && task.status === "review" && repo && task.deliveryCommit && deps.onMain) {
        const merged = (await deps.onMain(repo, task.deliveryCommit)) === true
          || (deps.landedMerge ? (await deps.landedMerge(task, repo)) === true : false);
        if (!merged) state = "unverifiable";
      }
      if (state !== "landed" && repo && deps.localOnly && (await deps.localOnly(task, repo))) state = "unpushed";

      deps.record(task.id, state, checkedAt);
      summary.checked += 1;
      summary[state] += 1;
      if (state === "unlanded") outside[task.status === "review" ? "review" : "done"] += 1;

      if (state === "unlanded" && before !== "unlanded") {
        deps.log(
          `[landing-audit] ${task.id}: consegnato su ${task.deliveryBranch ?? "?"} ` +
          `(${task.deliveryCommit?.slice(0, 8) ?? "senza commit"}) ma NON su main`,
        );
        deps.onNewlyUnlanded?.(task);
      }
      if (state === "unlanded" && task.status === "done" && repo) await deps.onDoneUnlanded?.(task, repo);
    } catch (err) {
      summary.unverifiable += 1;
      deps.log(`[landing-audit] error on ${task.id}: ${(err as Error)?.message ?? err}`);
    }
  }

  if (summary.unlanded > 0 || summary.unpushed > 0) {
    // WHAT THIS LINE MEASURES, because "22/22 not on main" on every pass read
    // like a broken check. Two facts made it so:
    //   - the DENOMINATOR is the cards re-asked in THIS pass, not every delivered
    //     card. A settled `landed` or `unverifiable` is re-asked once a day
    //     (`listLandingAuditCandidates`), so a 30-minute pass sees mostly the
    //     cards that were already outside, and the ratio is N/N by construction;
    //   - it mixed two columns. A card in REVIEW is outside main by definition
    //     (that is what the column is); only a card in DONE outside main is debt.
    //     Measured on 2026-11-12: 24 = 16 done + 8 review.
    // So the line names the debt (done) and the expected (review) apart, against
    // the main the verdict was asked of (origin/main where the repo has one),
    // and says the denominator is this pass.
    deps.log(
      `[landing-audit] not on the published main: ${outside.done} done (debt), ` +
      `${outside.review} in review (not landed yet, expected); ${summary.unpushed} only on the local main; ` +
      `${summary.landed} landed, ${summary.unverifiable} unverifiable, of the ${summary.checked} cards re-asked this pass ` +
      "(settled verdicts are re-asked once a day and are not in this count)",
    );
  }
  // `unverifiable` è conservativo per scelta, e per questo è anche il posto
  // dove un audit rotto si nasconde: se `repoPath` non risolve più nulla, ogni
  // task diventa "non so" e il contatore resta muto mentre non verifica NIENTE
  // (è successo: il wiring cercava il board id nel ProjectStore, dove non c'è
  // mai stato). Un verdetto mancante va DETTO, non solo contato.
  if (summary.unverifiable > 0) {
    deps.log(
      `[landing-audit] ${summary.unverifiable}/${summary.checked} non verificabili ` +
      "(commit potato o progetto non risolto)",
    );
  }
  return summary;
}

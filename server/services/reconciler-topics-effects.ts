/**
 * The Topics side of the reconciler's effects (KANBAN-RECON-01, 07, 08). Each
 * one goes through a door that already exists and is safe to ask twice:
 *  - a card with no live turn: the dispatcher's own recovery pass, which resumes
 *    the same session on the same worktree;
 *  - a land that did not reach main: the land queue, with all its gates;
 *  - a card whose whole branch is on main: closed with the proof on the thread;
 *  - a delivery without code whose proof still holds: approved by the system;
 *  - a CI red of the machine: its failed jobs run again;
 *  - a delivery with no review: its one reviewer is queued, and a rejection goes back to the author;
 *  - a branch that conflicts with main: the conflict step (cured or sent back).
 * Every other step stays with the automation that takes it today.
 */
import type { EffectPort, Fact, NoCodeFact } from "./reconciler/types";
import { CONFLICT_BOUNCE_REASON, MAX_CI_ATTEMPTS, PR_CI_RED_REASON, REVIEW_CI_UNREAD_REASON } from "./reconciler/decide";
import { REVIEW_CI_NOTE_PREFIX, REVIEW_CI_UNREAD_NOTE } from "./review-ci-gate";
import type { TaskService } from "./tasks";

export interface TopicsEffectsDeps {
  svc: Pick<TaskService, "get" | "addComment" | "settleLanded" | "recordLandingState" | "setLandIntent" | "reviewDecision">;
  /** The dispatcher's recovery of cards with no live turn. Not awaited: a pass serves every card. */
  recover(): Promise<void>;
  /** Ask for the land again through the door of whoever decided it; throws with the reason when it does not. */
  relaunchLand(projectId: string, taskId: string): Promise<void>;
  /** The conflict step on a card in review; false = nothing was done. Absent = left to the sweep. */
  returnConflict?(projectId: string, taskId: string): Promise<boolean>;
  /** Same question the decision asked, asked again right before closing. */
  outsideMain(taskId: string): Promise<string | null | undefined>;
  /** Same proof the decision read for a delivery without code, read again. */
  noCode?(taskId: string): Promise<Fact<NoCodeFact>>;
  /** Run the machine's red jobs of a pull request head again. */
  rerunCi?(taskId: string, head: string): Promise<boolean>;
  /** Queue the one reviewer of a delivered commit. */
  requestReview?(taskId: string, commit: string): void;
  /** Send a rejected delivery back to its author with the reviewer's finding. */
  bounceRejected?(taskId: string, commit: string): void;
  /** Send a delivery whose pull request CI is red back to its author; false = it did not move. */
  bounceCiRed?(taskId: string, commit: string, check: string): boolean;
  /** The card changed: redraw it. */
  changed(taskId: string): void;
  now?: () => number;
}

/** Opening of the one "why it stands still" note of a card: each new one replaces it. */
export const STANDING_NOTE_PREFIX = "Card ferma:"; // allow-italian: user-facing board comment

/** The decision's reasons are code; the card is read by a person. */
const REASONS: Array<[RegExp, string]> = [
  [/^a question for a person: (.*)$/s, "aspetta una risposta: $1"],
  [/^the bounce cap.*$/, "ha esaurito i rimandi"],
  [/^declared wait$/, "attesa dichiarata"],
  [/^waiting on another card$/, "aspetta un'altra card"],
  [/^waiting for the pull request CI before the review: (.*)$/s, "aspetta la CI della PR prima della revisione ($1)"],
  [/^the pull request CI did not conclude, no reviewer started: (.*)$/s, "la CI della PR non è arrivata in fondo e il revisore non è partito ($1)"],
  [/^the pull request head is not the delivered commit$/, "la testa della PR non è il commit consegnato"],
  [/^parked in backlog.*$/, "parcheggiata in backlog finché una persona non la sposta in Todo"],
  [/^delivered, not in review yet$/, "consegnata, non ancora in review"],
  [/^the machine that runs it.*$/, "la riavvia la macchina che la sta facendo"],
  [/^waiting for a free seat$/, "aspetta un posto libero"],
  [/^dispatch is off.*$/, "il dispatch è spento o in pausa su questa board"],
  [/^the model quota is spent$/, "la quota del modello è finita"],
  [/^no room to start an agent: (.*)$/s, "non c'è posto per un agente: $1"],
  [/^delivered without a commit.*$/, "consegnata senza commit: la chiude una persona"],
  [/^the branch also has commit (\w+).*$/, "sul ramo c'è il commit `$1` che non è su main: la card resta aperta"],
  [/^the delivery branch is gone.*$/, "il ramo consegnato non c'è più e il suo commit non è su main"],
  [/^delivered without a commit and without proof.*$/, "consegnata senza commit e senza prova: la chiude una persona"],
  [/^delivered without a commit, a person decides: (.*)$/s, "consegnata senza commit, decide una persona ($1)"],
  [/^duplicate of card (\w+), which is not done.*$/, "doppione della card `$1`, che non è ancora su main"],
  [/^said to duplicate card (\w+), which is done with no commit.*$/, "indicata come doppione della card `$1`, chiusa senza commit: la chiude una persona"],
  [/^said to duplicate card (\w+).*$/, "indicata come doppione della card `$1`, che su questa board non c'è"],
  [/^the delivery is to be looked at.*$/, "la consegna va guardata: la chiude una persona"],
  [/^this card waits for a person's approval$/, "aspetta l'approvazione di una persona"],
  [/^files were left uncommitted.*$/, "ha file rimasti fuori dai commit"],
  [/^CI failed for a machine reason (\d+) times on this commit:? ?(.*)$/s, "la CI è caduta per colpa delle macchine anche dopo $1 rilanci. $2"],
  [/^CI failed for a machine reason: rerun soon$/, "la CI è caduta per colpa delle macchine: si rilancia"],
  [/^the card still has open steps$/, "ha ancora passi aperti"],
  [/^a person took the card$/, "l'ha presa in mano una persona"],
  [/^the work is a person's$/, "il lavoro lo fa una persona"],
  [/^the conflict with main is still there.*$/, "il conflitto con main c'è ancora dopo i giri previsti"],
  [/^the conflict with main is a person's to resolve$/, "il conflitto con main lo risolve una persona"],
  [/^waiting for a person's review$/, "aspetta la revisione di una persona"],
  [/^waiting for a person to approve the merge$/, "aspetta l'approvazione dell'unione"],
  [/^merge was tried (\d+) times with no effect:? ?(.*)$/s, "unione tentata $1 volte senza arrivare su main. $2"],
  [/^the next step is start_agent.*$/, "è in coda: parte quando il dispatcher ha un posto"],
  [/^the next step is (\w+).*$/, "il prossimo passo ($1) è in mano all'automazione di sempre"],
  [/^cannot read (.*)$/s, "stato non leggibile ($1)"],
];

export function standingReason(reason: string): string {
  for (const [re, it] of REASONS) if (re.test(reason)) return reason.replace(re, it).trim();
  return reason;
}

function when(resumeAt: number, now: number): string {
  // Anything due within a pass is "next pass": a clock time would rewrite the note every ten minutes.
  if (resumeAt - now <= 10 * 60_000) return "al prossimo giro (entro 10 minuti)";
  return new Date(resumeAt).toLocaleString("it-IT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

export function createTopicsEffects(deps: TopicsEffectsDeps): EffectPort {
  const now = deps.now ?? Date.now;
  const say = (taskId: string, content: string, replaces?: string) => {
    deps.svc.addComment({ taskId, author: "system", kind: "service", content, ...(replaces ? { replaces, once: true } : {}) });
    deps.changed(taskId);
  };

  return {
    can(step, facts) {
      if (step === "close") return true;
      if (step === "review") return !!deps.requestReview;
      // Two bounces are taken here, a conflict and the reviewer's rejection: a red stays with today's sweep.
      if (step === "bounce") {
        if (facts.pr.known && facts.pr.value.conflicting) return !!deps.returnConflict;
        if (facts.reviewCi?.kind === "red") return !!deps.bounceCiRed;
        return !!deps.bounceRejected && facts.review.known && facts.review.value.state === "reject";
      }
      // Only the pull request's own runs: a bar the machine could not measure is re-measured by today's sweep.
      if (step === "rerun_ci") return facts.checks.known && !!facts.checks.value.head;
      // Only a land somebody already decided is queued again: this port never decides one.
      if (step === "merge") return !!facts.policy.landRequested;
      return step === "start_agent" && facts.status === "in_progress";
    },

    async perform(key, reason) {
      const task = deps.svc.get(key.cardId)?.task;
      if (!task) throw new Error("the card is gone");
      if (key.step === "start_agent") {
        void deps.recover().catch((err) => console.warn("[reconciler] recovery failed", err));
        return;
      }
      if (key.step === "merge") {
        await deps.relaunchLand(task.projectId, key.cardId);
        return;
      }
      if (key.step === "rerun_ci") {
        if (!deps.rerunCi) throw new Error("CI cannot be rerun here");
        if (await deps.rerunCi(key.cardId, key.commit)) say(key.cardId, `CI caduta per colpa delle macchine: rilanciata su \`${key.commit.slice(0, 10)}\` (rilancio ${key.round + 1} di ${MAX_CI_ATTEMPTS}).`, "CI caduta per colpa delle macchine"); // allow-italian: user-facing board comment
        return;
      }
      if (key.step === "review") {
        deps.requestReview!(key.cardId, key.commit);
        if (reason === REVIEW_CI_UNREAD_REASON) say(key.cardId, REVIEW_CI_UNREAD_NOTE, REVIEW_CI_NOTE_PREFIX);
        return;
      }
      if (key.step === "bounce") {
        if (reason === CONFLICT_BOUNCE_REASON) {
          if (!await deps.returnConflict?.(task.projectId, key.cardId)) throw new Error("the card was not sent back for its conflict");
          return;
        }
        if (reason.startsWith(PR_CI_RED_REASON)) {
          const check = reason.slice(PR_CI_RED_REASON.length + 2);
          if (!deps.bounceCiRed?.(key.cardId, key.commit, check)) throw new Error("the card was not sent back for its red CI");
          return;
        }
        deps.bounceRejected!(key.cardId, key.commit);
        return;
      }
      if (key.step !== "close") throw new Error(`step ${key.step} is not taken here`);
      if (!key.commit) {
        const proof = await deps.noCode?.(key.cardId);
        if (!proof?.known || proof.value.verdict !== "close") throw new Error("the proof does not hold any more");
        say(key.cardId, `Consegna senza codice, chiusa con la prova: ${proof.value.why}`); // allow-italian: user-facing board comment
        deps.svc.reviewDecision({ taskId: key.cardId, by: "system", decision: "approve", projectId: task.projectId });
        deps.changed(key.cardId);
        return;
      }
      const outside = await deps.outsideMain(key.cardId);
      if (outside === undefined) throw new Error("cannot tell whether the whole branch is on main");
      if (outside) throw new Error(`commit ${outside.slice(0, 10)} is not on main`);
      const closed = deps.svc.settleLanded({ taskId: key.cardId, by: "system", reason: `landed: the whole branch is on main (${key.commit})` });
      if (closed?.status !== "done") throw new Error("the board kept the card open");
      deps.svc.recordLandingState({ taskId: key.cardId, state: "landed", checkedAt: new Date(now()).toISOString(), witnessed: true });
      say(key.cardId, `Tutto il ramo consegnato è su main (commit \`${key.commit.slice(0, 10)}\`): la card si chiude come fatta.`); // allow-italian: user-facing board comment
    },

    async explain(cardId, decision) {
      const who = decision.kind === "person" ? "una persona" : "il sistema"; // allow-italian: user-facing board comment
      say(cardId, `${STANDING_NOTE_PREFIX} ${standingReason(decision.reason)}. Tocca a: ${who}. Si riguarda: ${when(decision.resumeAt, now())}.`, STANDING_NOTE_PREFIX); // allow-italian: user-facing board comment
    },

    async giveUp(key, reason) {
      deps.svc.setLandIntent({ taskId: key.cardId, who: null });
      say(key.cardId, `${STANDING_NOTE_PREFIX} ${standingReason(reason)} (commit \`${key.commit.slice(0, 10)}\`). Tocca a: una persona, che può chiedere di nuovo l'unione.`, STANDING_NOTE_PREFIX); // allow-italian: user-facing board comment
    },
  };
}

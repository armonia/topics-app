/**
 * The Topics side of the reconciler's effects (KANBAN-RECON-01, 07, 08). Each
 * one goes through a door that already exists and is safe to ask twice:
 *  - a card with no live turn: the dispatcher's own recovery pass, which resumes
 *    the same session on the same worktree;
 *  - a land that did not reach main: the land queue, with all its gates;
 *  - a card whose whole branch is on main: closed with the proof on the thread.
 * Every other step stays with the automation that takes it today.
 */
import type { EffectPort } from "./reconciler/types";
import type { TaskService } from "./tasks";

export interface TopicsEffectsDeps {
  svc: Pick<TaskService, "get" | "addComment" | "settleLanded" | "recordLandingState" | "setLandIntent">;
  /** The dispatcher's recovery of cards with no live turn. Not awaited: a pass serves every card. */
  recover(): Promise<void>;
  /** Queue the land again; false = the land queue does not exist yet. */
  relaunchLand(projectId: string, taskId: string): boolean;
  /** Same question the decision asked, asked again right before closing. */
  outsideMain(taskId: string): Promise<string | null | undefined>;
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
  [/^the card still has open steps$/, "ha ancora passi aperti"],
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
      // Only a land somebody already decided is queued again: this port never decides one.
      if (step === "merge") return !!facts.policy.landRequested;
      return step === "start_agent" && facts.status === "in_progress";
    },

    async perform(key) {
      const task = deps.svc.get(key.cardId)?.task;
      if (!task) throw new Error("the card is gone");
      if (key.step === "start_agent") {
        void deps.recover().catch((err) => console.warn("[reconciler] recovery failed", err));
        return;
      }
      if (key.step === "merge") {
        if (!deps.relaunchLand(task.projectId, key.cardId)) throw new Error("the land queue is not ready");
        return;
      }
      if (key.step !== "close") throw new Error(`step ${key.step} is not taken here`);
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

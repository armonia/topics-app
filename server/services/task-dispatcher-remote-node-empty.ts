/**
 * A RUN ON THE OTHER MACHINE THAT PRODUCED NOTHING GOES BACK HOME.
 *
 * Measured 08/11: of the 17 deliveries from the PC waiting in review, 5 carried
 * zero commits of their own. The PC lacks what a lot of cards need (the GitHub
 * CLI, sqlite, the user's tool folder, the database), so the agent there could
 * not do the job, said so in the thread and handed over an empty branch. A
 * person was then asked to review nothing.
 *
 * The card goes back to the queue, pinned to this machine (`stay_local`) so the
 * overflow does not send it to the same place again, with its attempt refunded.
 * Only when the SYSTEM put it on the node (`overflowedAt`): a card a person sent
 * there by hand stays where they put it, with the reason on it.
 *
 * NOT when the run ended on a question (09/11): an agent that stopped to ask a
 * person a choice produced no commit because it was waiting, not because the
 * PC lacked a tool. Pinning it here would fill this machine's queue with cards
 * that run fine there; it goes to review with its buttons, like any question.
 *
 * NOT to a third node (21/11): an empty run is also the honest outcome of a
 * card with nothing to change. Skipping one node at a time, such a card bounced
 * between the two nodes for ever, because the skip remembers ONE machine and
 * the second empty run overwrote the first (f562cda4: 11 runs in 35 minutes,
 * same verdict each time). The second empty run in a row pins it HERE for the
 * same six hours: this machine has every tool the nodes may lack, and its own
 * run ends in review like any local one.
 *
 * NOT when the card's OWN prior delivery is already inside main (25/11: 47
 * empty runs a day, 178 in a week, one card reworked four times in the same
 * day always on the same already-landed commit). The node saying "nothing to
 * deliver" is read here as "missing tool" or "nothing to change" by guessing;
 * this machine can answer for real, because its own `main` is pushed to
 * origin right after every land. So before anything else this checks the
 * card's last recorded delivery against THIS machine's `main`, never against
 * the node's own worktree (a node's local main can be stale, which is a second
 * cause of the same bounce: an agent there declaring "already on main" against
 * a branch that never saw the real origin). `true` closes the card with the
 * proof in the thread; `false` or unknown falls through to the guesses below,
 * unchanged.
 *
 * NOT when a PERSON sent that delivery back asking for more (25/11, second
 * review). `main` having the old commit is exactly what a rimando looks like:
 * the delivery that got landed or reviewed is on main for that reason, and the
 * rimando is the new work nobody did yet. Closing on `landed === true` without
 * looking would drop the request on the floor the moment a node answers empty.
 * `reopenedActor === "human"` is this card's own mark of that rimando (set by
 * the same transition that leaves `review`/`done`, `tasks/status.ts`): when it
 * is set, the card goes to review instead, quoting the person's own words so
 * nobody has to go dig the thread for what was actually asked.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { HUMAN_AUTHOR, isThreadSpeech, pendingQuestionComment } from "../../shared/board";
import { reopenedByMainRed } from "./red-bounce";
import { namesMacOnlyPaths } from "./dispatch-overflow";
import { missingCapabilities, type MachineCapabilities } from "./machine-capabilities";
import type { Task, TaskService } from "./tasks";

/** The last thing a person said on the card, thread speech only: the rimando's own words. */
function lastHumanWord(comments: readonly { author: string; content: string; kind?: string | null }[]): string | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.author === HUMAN_AUTHOR && isThreadSpeech(c)) return c.content;
  }
  return null;
}

/**
 * An agent on a node saying the card needs the Mac: no browser there, no screen, the Mac's own tools.
 * Matches the agent's words in the thread; a card that names the Mac in a person's text does not count.
 */
const NEEDS_MAC_WORDS = /serve (?:il|un) (?:nodo )?mac(?:os)?\b|serve macos|richiede (?:il )?mac\b|nessun browser|senza browser|non ha (?:un )?browser|no browser|needs (?:the |a )?mac\b|requires (?:the |a )?mac\b|macos only/i; // allow-italian: the words an agent writes

/** True when the last words an AGENT wrote on the card say it needs the Mac. */
export function agentSaysNeedsMac(comments: readonly { author: string; content: string; kind?: string | null }[]): boolean {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.author === HUMAN_AUTHOR || c.author === "system" || !isThreadSpeech(c)) continue;
    return NEEDS_MAC_WORDS.test(c.content);
  }
  return false;
}

/** The card's `requires` plus the node's: nothing the card already asked is dropped, but the node's OS replaces it. */
export function mergeRequires(card: readonly string[] | null | undefined, node: readonly string[]): string[] {
  const nodeNamesOs = node.some((r) => r.startsWith("os:"));
  const kept = (card ?? []).filter((r) => !nodeNamesOs || !r.startsWith("os:"));
  return [...new Set([...kept, ...node])].sort();
}

/** What a node's report says about where the card can run. `capabilities` null = the node never reported. */
export interface NodeNeeds {
  reported: readonly string[] | null | undefined;
  capabilities: MachineCapabilities | null;
}

/**
 * What the card must declare to leave a node that cannot run it, or null when the node is fine:
 * the agent's words ask for the Mac, or the node's card requires something that node lacks.
 */
function requiresToLeaveNode(
  comments: readonly { author: string; content: string; kind?: string | null }[],
  declared: readonly string[] | null | undefined,
  node: NodeNeeds | undefined,
): string[] | null {
  if (agentSaysNeedsMac(comments)) return mergeRequires(declared, ["os:macos"]);
  if (!node?.reported?.length || !missingCapabilities(node.capabilities, node.reported).length) return null;
  return mergeRequires(declared, node.reported);
}

/**
 * Back in the queue with `requires` declared and the node's pin taken off, any node, also one a
 * person chose. `null` = nothing says the node cannot run it, the card was not touched.
 */
export function leaveUnfitNode(
  deps: Pick<EmptyRunDeps, "svc" | "releaseAndEmit" | "emit" | "log">,
  task: Task,
  nodeName: string,
  node: NodeNeeds | undefined,
): boolean | null {
  const requires = requiresToLeaveNode(deps.svc.get(task.id)?.comments ?? [], task.requires, node);
  if (!requires) return null;
  try {
    deps.releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true });
    deps.emit(deps.svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { machineId: null, requires } }));
    deps.svc.addComment({
      taskId: task.id, author: "system", kind: "service",
      content: `L'agente su «${nodeName}» ha detto che quel nodo non basta per questa card. La rimetto in coda dichiarando requires ${requires.join(", ")}: non viene più fissata a quel nodo.`,
    });
    return true;
  } catch (err) {
    deps.log(`nodo: la card ${task.id} che il nodo non può lavorare non è tornata in coda`, err);
    return false;
  }
}

/**
 * The block an empty run reports: the last words an AGENT wrote, squeezed to letters and digits so a
 * timestamp or a reworded line does not make the same block look new (card 5837be63: the same
 * "I redid the checks, the situation is the same" came back run after run and each one burnt cloud quota).
 */
export function emptyRunBlock(comments: readonly { author: string; content: string; kind?: string | null }[]): string | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.author === HUMAN_AUTHOR || c.author === "system" || !isThreadSpeech(c)) continue;
    const sig = c.content.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 160);
    return sig || null;
  }
  return null;
}

/**
 * The block of the last empty run per card, kept across a server restart: a restart between two empty runs
 * used to forget the first one and the card was relaunched once more. Without a file it stays in memory.
 */
export class EmptyRunBlocks extends Map<string, string> {
  private file: string | null = null;
  persistTo(file: string): void {
    this.file = file;
    try {
      if (existsSync(file)) {
        for (const [k, v] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)) super.set(k, v);
      }
    } catch { /* unreadable file: start empty */ }
  }
  private save(): void {
    if (!this.file) return;
    try { writeFileSync(this.file, JSON.stringify(Object.fromEntries(this))); } catch { /* best effort */ }
  }
  override set(k: string, v: string): this { super.set(k, v); this.save(); return this; }
  override delete(k: string): boolean { const r = super.delete(k); this.save(); return r; }
}
export const emptyRunBlocks = new EmptyRunBlocks();

interface EmptyRunDeps {
  /** The block of the last empty run per card: a second empty run with the same block is not relaunched. */
  lastBlock?: Map<string, string>;
  svc: TaskService;
  releaseAndEmit: (args: Parameters<TaskService["release"]>[0]) => Task;
  emit: (task: Task) => void;
  log: (msg: string, err?: unknown) => void;
  /** A machine's display name, for the line that says where the previous empty run happened. */
  nameOf?: (machineId: string) => string;
  /** Is a commit already inside THIS machine's `main`? Absent = the guard below is skipped. */
  deliveryLanded?: (repoPath: string, commit: string) => Promise<boolean | null>;
  /** This machine's own checkout for the card's project, never the node's. Absent = the guard below is skipped. */
  repoPathOfTask?: (taskId: string) => string | null;
  /** Is this machine's `main` still red? Absent = yes. */
  mainIsRed?: (repoPath: string) => Promise<boolean>;
  /** What the node's report says it cannot do. Absent = only the agent's words are read. */
  node?: NodeNeeds;
}

/**
 * How long the pin holds. It answers to tools the node lacked, and those get
 * installed: on 10/11 five cards stayed on a Mac under its memory floor for
 * hours after gh and git reached the PC's agents. Six hours is a working
 * session: long enough not to bounce the same card back at once, short enough
 * that a fixed node gets it again the same day.
 */
export const EMPTY_RUN_PIN_MS = 6 * 60 * 60_000;

/** The post-land mark only holds while main is red: repaired elsewhere, "already in main" is the right verdict again. */
async function mainStillRed(deps: EmptyRunDeps, repoPath: string): Promise<boolean> {
  try { return deps.mainIsRed ? await deps.mainIsRed(repoPath) : true; } catch { return true; }
}

/** `true` = the card is back in the queue (or closed) and the caller has nothing more to do. */
export async function returnEmptyNodeRunToTodo(deps: EmptyRunDeps, task: Task, nodeName: string): Promise<boolean> {
  // A second empty run with the very same block: relaunching would repeat it. It becomes a question for a person.
  const block = emptyRunBlock(deps.svc.get(task.id)?.comments ?? []);
  let repeated = false;
  if (block && deps.lastBlock) {
    repeated = deps.lastBlock.get(task.id) === block;
    deps.lastBlock.set(task.id, block);
  }
  // The card's last recorded delivery, already inside OUR main: nothing to redo, whatever the node thought.
  const priorCommit = task.deliveryCommit ?? task.priorCommit ?? null;
  if (priorCommit && deps.deliveryLanded && deps.repoPathOfTask) {
    const repoPath = deps.repoPathOfTask(task.id);
    if (repoPath) {
      let landed: boolean | null = null;
      try { landed = await deps.deliveryLanded(repoPath, priorCommit); }
      catch (err) { deps.log(`nodo: sonda già-su-main fallita per ${task.id}`, err); }
      // A card sent back by the post-land red on main has its work ON main and still owes a fix on top of it.
      const mainRed = landed === true && reopenedByMainRed(deps.svc.get(task.id)?.comments ?? []) && await mainStillRed(deps, repoPath);
      if (landed === true && mainRed) {
        // Never closed as "already in main": falls through to the requeue below, the card stays in todo.
      } else if (landed === true && task.reopenedActor !== "human") {
        try {
          const closed = deps.svc.settleLanded({
            taskId: task.id,
            by: "system",
            reason: `La corsa su «${nodeName}» è finita senza nessun commit: il lavoro consegnato (${priorCommit.slice(0, 8)}) ` +
              "è già dentro main, niente da rifare.",
          });
          if (closed && closed.status === "done") {
            deps.emit(closed);
            return true;
          }
        } catch (err) { deps.log(`nodo: chiusura della card già atterrata fallita per ${task.id}`, err); }
      } else if (landed === true) {
        // A person sent this back after it landed: the node doing nothing did not do THAT. Review, not done.
        try {
          const sentBackText = lastHumanWord(deps.svc.get(task.id)?.comments ?? []) ?? "(testo non trovato nel thread)";
          deps.releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true });
          // `actor: "human"` is the permission axis, not the attribution: a system bounce to review is
          // not an agent DELIVERING (the gate at `tasks/status.ts` that demands a `summary` would refuse
          // it), the same reason `askPersonAfter` in `tasks-ci-phase.ts` reads. `by: "dispatcher"` is the
          // real signature, in the thread note right below.
          deps.emit(deps.svc.update({ taskId: task.id, actor: "human", by: "dispatcher", patch: { status: "review" } }));
          deps.svc.addComment({
            taskId: task.id, author: "system", kind: "service",
            content: `La corsa su «${nodeName}» è finita senza nessun commit: il nodo non ha fatto niente, il rimando chiedeva: "${sentBackText}"`,
          });
          return true;
        } catch (err) { deps.log(`nodo: la card rimandata ${task.id} non è tornata in review`, err); }
      }
    }
  }
  // Checked only after the "already in main" verdict above: a card whose work landed is closed, not asked about.
  if (repeated && deps.lastBlock) {
    try {
      deps.releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true });
      deps.emit(deps.svc.update({ taskId: task.id, actor: "human", by: "dispatcher", patch: { status: "review" } }));
      deps.svc.addComment({
        taskId: task.id, author: "system", kind: "service",
        content: `La corsa su «${nodeName}» è tornata senza commit e con lo stesso blocco della volta prima. Non la rilancio da sola: serve una decisione (cambiare la card, toglierle il blocco o chiuderla).`,
      });
      deps.lastBlock.delete(task.id);
      return true;
    } catch (err) { deps.log(`nodo: la card ${task.id} con lo stesso blocco non è andata in review`, err); }
  }
  // The agent itself said this node is not enough (no browser, no screen, a `requires` the node lacks): declare it,
  // so the overflow never fixes the card to it again.
  const left = leaveUnfitNode(deps, task, nodeName, deps.node);
  if (left !== null) return left;
  // A card naming this Mac's own files comes back empty from ANY node, also one a person sent by hand: in review it
  // asked a choice nobody had to make (10/11, five cards twice in 2-5 min). It goes back here, pinned.
  const macOnly = namesMacOnlyPaths({ text: task.text, description: task.description ?? task.descriptionPreview });
  if (!task.overflowedAt && !macOnly) return false;
  if (!macOnly && pendingQuestionComment(deps.svc.get(task.id)?.comments ?? [])) return false;
  if (macOnly) {
    try {
      deps.releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true });
      // THE ONE PLACE THE DISPATCHER ITSELF pins a card for good: every other
      // pin the dispatcher writes (and the overflow's own skip, below) carries
      // an expiry, because it answers a condition that can lift (a tool gets
      // installed, a node comes back online). A mac-only path does not: the
      // files it names live on this Mac and nowhere else, so there is no
      // future tick where sending this card elsewhere would work, and no
      // expiry to write that would ever be honest.
      //
      // NOT the one place in the whole codebase. A person can set the same
      // permanent shape by hand — the PATCH route (`task-patch.ts`), the
      // composer checkbox and the TaskDetail toggle all reach `tasks.ts`'s
      // `update`/`create`, which is where EVERY permanent pin (this one
      // included) gets its reason written to the thread (`stayLocalReason`,
      // or a generic line when nobody typed one) — see `scripts/stay-local-audit.ts`
      // for how that reason is told apart from this file's own.
      deps.emit(deps.svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { machineId: null, stayLocal: true } }));
      deps.svc.addComment({
        taskId: task.id, author: "system", kind: "service",
        content: `La corsa su «${nodeName}» è finita senza nessun commit: la card usa file che stanno solo su questo Mac. La rimetto in coda qui, «solo Mac».`,
      });
      return true;
    } catch (err) {
      deps.log(`nodo: la card ${task.id} vuota non è tornata in coda`, err);
      return false;
    }
  }
  // The skip is only ever written below, and reads back only while it holds: present = this card already came back
  // empty from another node in the last six hours, so a third node is not tried.
  const before = task.overflowSkipMachine ? deps.nameOf?.(task.overflowSkipMachine) ?? task.overflowSkipMachine : null;
  try {
    deps.releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true });
    // Skip THAT node, do not pin the card here: pinned, a Mac under its memory floor held it for hours while another
    // node was online (10/11: five cards in the memory queue, PC and Nodo cloud 1 free).
    const skip = task.machineId && !before ? { machineId: task.machineId, until: new Date(Date.now() + EMPTY_RUN_PIN_MS).toISOString() } : null;
    deps.emit(deps.svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: skip
      ? { machineId: null, overflowSkip: skip }
      : { machineId: null, stayLocal: true, stayLocalUntil: new Date(Date.now() + EMPTY_RUN_PIN_MS).toISOString() } }));
    deps.svc.addComment({
      taskId: task.id, author: "system", kind: "service",
      content: before
        ? `Anche la corsa su «${nodeName}» è finita senza nessun commit, dopo quella su «${before}»: la rimetto in coda qui, ` +
          "«solo Mac» per 6 ore. Qui ci sono gli strumenti che ai nodi possono mancare, e la corsa finisce in review come ogni altra."
        : `La corsa su «${nodeName}» è finita senza nessun commit: forse lì manca uno strumento che questa card usa. ` +
          "La rimetto in coda: per 6 ore non torna lì, ma può andare su un'altra macchina appena una ha un posto libero.",
    });
    return true;
  } catch (err) {
    deps.log(`nodo: la card ${task.id} vuota non è tornata in coda`, err);
    return false;
  }
}

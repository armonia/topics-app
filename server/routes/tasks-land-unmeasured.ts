/**
 * THE BAR THE LAND READS BEFORE IT MERGES, and the three ways it says no.
 *
 * One function, called from `landTask` (`tasks-land.ts`), on the path EVERY
 * human land shares: the button, the quick reply, the drag into Done and
 * `POST .../land`. It is a module of its own because `tasks-land.ts` sits at its
 * size ceiling (`check:bloat`) and this is the one piece of it with no
 * dependency on the land itself: a task service, the board's CI mode and the
 * question of whether the card is the one repairing a red main.
 */
import { ciVerdictMissing } from "../../shared/board";
import type { TasksCore } from "./tasks-scope";

/** The card opened to repair a red main (`mainRedKey`): the gates about main's CI do not hold for it. */
export function repairsMainCiIn(db: TasksCore["db"]): (taskId: string) => boolean {
  return (taskId) => {
    try {
      const row = db.query("SELECT claude_task_id AS key FROM tasks WHERE id = ?").get(taskId) as { key?: string | null } | null;
      return row?.key?.startsWith("main-ci-red:") === true;
    } catch { return false; } // unreadable: not a repair card, the gates hold
  };
}

/** The reason when the bar is `running`: a verdict is coming, not a missing one. */
export const CHECKS_RUNNING_STOP = "checks are still running on the commit being merged";

/**
 * The reason when the CI gave NO verdict: the rows are there and at least one measured nothing.
 * Treated like `running` (the decision to land is kept, the card lands by itself on a verdict), with
 * its own sentence: nothing is turning, the CI has to answer first.
 */
export const CHECKS_NO_CI_VERDICT_STOP = "the CI gave no verdict on the commit being merged";

/** The reason when the delivery reached review with no bar at all: the land queues the bar instead of refusing. */
export const CHECKS_NEVER_MEASURED_STOP = "la consegna non ha nessun check misurato (checks nullo) su una board che ne dichiara: non atterra finché la barra non gira sul suo commit";

export interface UnmeasuredStopDeps {
  svc: TasksCore["svc"];
  /** `off` = this board declares no CI evidence, so its `github-ci:*` rows are expected at land time. */
  boardCiMode(projectId: string): string;
  /** The card opened to repair a red main: the gates about main's CI do not hold for it. */
  repairsMainCi(taskId: string): boolean;
}

export function createUnmeasuredStop(deps: UnmeasuredStopDeps) {
  const { svc } = deps;
  /**
   * A card whose delivery no bar ever measured does not land on a board that declares one.
   * `CHECKS_RUNNING_STOP` and `CHECKS_NO_CI_VERDICT_STOP` are told apart by the caller: they are not
   * a missing bar, a verdict can still come on this very commit.
   */
  return function unmeasuredStop(projectId: string, taskId: string, force = false): string | null {
    const t = svc.get(taskId, { projectId })?.task;
    if (!t) return null;
    let declared: Array<{ cmd: string; name: string }> = [];
    try { declared = svc.getBoardSettings(projectId).reviewChecks; } catch { return null; }
    if (!declared.length) return null;
    const rows = t.checks ?? [];
    if (t.checksState == null && rows.length === 0) {
      return CHECKS_NEVER_MEASURED_STOP;
    }
    // `running` has no verdict yet, whatever rows it already carries: zero rows (the measure just
    // started), or every local row done with only the `github-ci:*` rows still pending in `after` mode
    // (`onCiWait`). Both used to read as "nothing missing" below, and a human's approve merged a commit
    // whose bar was still turning (f00bc37942, 27/11): `missing` came out empty either way, since zero
    // rows short-circuits it to `[]` and a partial-but-complete-so-far set of rows has nothing absent
    // from `expected` once the pending CI rows are filtered out of it.
    if (t.checksState === "running") return CHECKS_RUNNING_STOP;
    // A CI THAT BROKE DOWN IS NOT A GREEN ONE (card ac99c1f4, 29/11): `unknown` with a CI row that
    // measured nothing is what GitHub Actions leaves when it answers every run with zero jobs, and the
    // rows being all there made the `missing` count below empty, so the land went through (one commit
    // reached main 73 s after the approve, measured by nobody). Held HERE, the bottleneck every human
    // land shares, and not in `checksRedGate`, whose 409 would also refuse the gestures that must keep
    // working with no verdict: a `superseded` approval (it lands nothing) and the `before` mode (it
    // lands on the integration commit's green). The repair card of a red main is exempt for the reason
    // it is exempt from `redMainStop`: waiting for that CI to answer would be waiting on itself.
    // The land the `before` queue starts after a green integration measure is the one that must go
    // through: the card's own rows are the PRE-review ones, which that measure never rewrites.
    if (ciVerdictMissing(t) && !force && !deps.repairsMainCi(taskId) && deps.boardCiMode(projectId) !== "before") return CHECKS_NO_CI_VERDICT_STOP;
    // A partial bar (say gates measured, the unit job never) is the same hole: the card cannot land on it.
    // With a CI phase the `github-ci:*` rows are not on the card at land time: in `after` mode they are written once
    // the land is done, in `before` mode the queue measured the integration commit and lands on its green.
    const expected = deps.boardCiMode(projectId) !== "off" ? declared.filter((d) => !d.cmd.startsWith("github-ci:")) : declared;
    const missing = rows.length ? expected.filter((d) => !rows.some((r) => r.cmd === d.cmd)) : [];
    return missing.length
      ? `la barra della board non è stata misurata per intero (mancano: ${missing.map((m) => m.name).join(", ")}): non atterra finché non gira`
      : null;
  };
}

/**
 * DRAGGING A CARD INTO DONE WITH A SILENT CI. `done` has to mean landed, and the land would be held by
 * `unmeasuredStop`: a card closed `done` with the land held is a silent closure with the code off
 * main, and the sweep only lands cards in review. So the card stays in review with the decision to
 * land kept, and lands by itself once the CI answers green. `true` = held (the caller drops the status).
 */
export function createSilentDoneHold(deps: UnmeasuredStopDeps & { alreadyLanded(task: { id: string; landingState?: string | null }): boolean }) {
  return function holdDoneForSilentCi(projectId: string, taskId: string): boolean {
    const t = deps.svc.get(taskId, { projectId })?.task;
    if (!t || t.status !== "review" || !t.deliveryBranch) return false;
    if (!ciVerdictMissing(t) || deps.repairsMainCi(taskId) || deps.boardCiMode(projectId) === "before") return false;
    if (deps.alreadyLanded(t)) return false;
    try { deps.svc.setLandIntent({ taskId, who: "human" }); } catch { return false; }
    try {
      deps.svc.addComment({
        taskId, author: "system", kind: "service", replaces: "CI senza verdetto su",
        content: `CI senza verdetto su ${t.deliveryCommit ? `\`${t.deliveryCommit.slice(0, 8)}\`` : "il commit consegnato"}: la card resta in review e atterra da sola appena la CI dà un esito verde. ` +
          "Per fondere comunque, usa «Landa comunque» sulla card: «Approva comunque» chiude senza fondere.",
      });
    } catch { /* the intent is what matters */ }
    return true;
  };
}

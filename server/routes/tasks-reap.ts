/**
 * Task closure side effects: reaping worktrees and remote drafts, delivery capture, url probe.
 */
import type { MoveToTrash } from "../../scripts/lib/git/trash";
import { projectIdForPath } from "../services/tasks";
import { decidePostLandReap, type BranchStatus, type LandOutcome } from "../services/worktree-gc";
import { closeCiDraft, type CloseCiDraftInput } from "../services/ci-evidence";
import { type TaskAttempt } from "../services/task-attempts";
import { recordRetirement } from "../services/retirement";
import { stopChatProcesses } from "../lib/chat-processes";
import { announceChatArchived } from "../services/card-close";
import { createDeliveryCapture } from "../services/task-delivery-capture";
import { probeUrl } from "../services/url-probe-cache";
import { archiveTopicFully } from "../services/archive-topic";
import { parkTopicSession } from "../lib/session-parking";
import { dropTurnCheckpointsInBackground } from "../services/turn-checkpoints";
import { purgeTopicFromUiState } from "./topics-ui-state";
import { ownCommitFiles } from "./tasks-git";
import type { TasksCore, TasksLate } from "./tasks-scope";

export function createTasksReap(core: TasksCore) {
  const { ctx, opts, svc, attempts, broadcastToAll } = core;

  /**
   * Land a task's branch on main (merge locally, reap the worktree, rebuild the
   * client if it changed). ON-DEMAND — this used to ride on every approve, which
   * meant approving a task also merged/built "da sotto". Now approve just accepts
   * the task; landing is an explicit human step (a "Landa su main" quick-reply the
   * agent offers, or the /land endpoint / button). Non si chiama MAI diretta: si
   * passa da `enqueueLand`, che la mette in fila per progetto e le dà un ticket —
   * una git lenta non blocca chi chiama, ma l'esito non si perde più. Tutti gli
   * esiti finiscono anche come commenti di sistema.
   * The merge is local; `main` then goes to origin, fast-forward only (`pushMainAfterLand`).
   */
  /**
   * Reap the task's worktree ONLY when the land can be shown to have worked —
   * the same guard the periodic GC applies (`decidePostLandReap`), so the manual
   * "Landa su main" path can't destroy what the sweep would have protected.
   * Both halves matter: uncommitted work in the tree (task `e8780726`) and a
   * branch whose content never reached main (the `watching`-phase loss).
   */
  async function reapAfterLand(taskId: string, outcome: LandOutcome): Promise<void> {
    if (!opts?.deleteTaskWorktree) return;
    const [dirtProbe, branchAfter] = await Promise.all([
      opts.taskWorktreeDirtProbe?.(taskId).catch(() => null) ?? Promise.resolve(null),
      opts.taskBranchStatus?.(taskId).catch(() => "unmerged" as BranchStatus) ?? Promise.resolve(null),
    ]);
    // No branch worktree to reason about (in-place task) → nothing to reap.
    if (dirtProbe === null && branchAfter === null) return;
    const post = decidePostLandReap({
      outcome,
      branchAfter: branchAfter ?? "gone",
      dirtAfter: dirtProbe?.paths ?? [],
      dirtReadable: dirtProbe === null ? undefined : dirtProbe.ok,
      mergedPrNote: opts.taskMergedPrNote?.(taskId),
    });
    // `free-checkout` — liberare la cartella tenendo il branch — è una decisione
    // che QUESTO percorso non esegue, di proposito. La passata periodica agisce
    // su task chiusi che nessuno guarda; qui l'umano ha appena premuto «Landa su
    // main» su una card ancora in review, e portargli via la cartella sotto le
    // dita (con magari una shell aperta dentro) mentre legge perché il land non
    // è passato non fa risparmiare spazio: fa perdere il filo. Il contratto è
    // uno — `decidePostLandReap` — ma l'autorità di distruggere no.
    if (post.action === "keep" || post.action === "free-checkout") {
      const nota = post.action === "free-checkout"
        ? " Il GC libererà la cartella (conservando il branch) quando il task sarà chiuso."
        : "";
      svc.addComment({
        taskId, author: "system",
        content: `⚠️ Worktree NON ripulito: ${post.reason}. Il branch del task è stato conservato. Recupera il lavoro o cancellalo a mano.${nota}`,
      });
      return;
    }
    let refused: string | null = null;
    const reaped = await opts.deleteTaskWorktree(taskId).catch((err) => { refused = (err as Error)?.message ?? String(err); return false; });
    if (refused) svc.addComment({ taskId, author: "system", content: `⚠️ Worktree NON ripulito: ${refused}. La cartella e il branch sono rimasti.` });
    if (reaped) svc.addComment({ taskId, author: "system", kind: "service", content: "Worktree e branch del task ripuliti." });
  }

  /**
   * The same reap, on the OTHER side: the draft pull requests the card's
   * deliveries opened and the branches they pushed to origin.
   *
   * `reapAfterLand` above has always cleaned the local half - worktree and local
   * branch - and nothing ever cleaned the remote one: until 17/09/2026 the whole
   * tree had no `gh pr close` and no `push --delete`, so origin carried 41
   * `topics/*` branches with 39 of them already inside `main`. Now that every
   * delivery into review opens a draft (121 entries in 7 days) the drafts pile up
   * at the same rate, so the three doors where the branch is finished for good -
   * a confirmed land, an approval marked `superseded`, an archived card - sweep it.
   *
   * PLURAL, because a card delivers on MORE THAN ONE BRANCH. Every delivery that
   * goes through the checks gate pushes the branch of ITS OWN worktree and opens
   * its own draft (`awaitCiEvidence` takes `port.branch(cwd)`), while the card
   * remembers only the last one in `delivery_branch`. On the live DB: 151 cards
   * carry two or more distinct attempt branches, 104 of them also have a
   * `delivery_branch`, and 83 branches belong to a `delivered` attempt that is
   * NOT the card's delivery branch. Sweeping one branch per card would leave
   * exactly those 83 behind - the very loss T4.2 exists to stop.
   *
   * `landed` - the branch the merge actually carried onto main - is the ONLY one
   * whose pull request is left alone: GitHub marks it MERGED itself once main is
   * pushed. Every other branch of the card will never land, so its draft is
   * closed here or never.
   *
   * NOT on a plain approval and NOT on a rejection: an approval that does not land
   * leaves real work on that branch and a rejection sends the agent back to the
   * same branch to deliver again.
   *
   * Best-effort by contract. A `gh` that is logged out, rate-limited or missing
   * must never turn a land into a failure: the problems go to the log, and the
   * card gets a receipt only for what actually happened.
   */
  /** Branch → ids of the OTHER open cards (todo, in progress, review) that carry it as delivery, prior, past or base branch. */
  function openCardsUsing(taskId: string, branches: string[]): Map<string, string[]> {
    const used = new Map<string, string[]>();
    try {
      const rows = core.db.prepare(
        "SELECT id, delivery_branch, prior_branch, base_branch, past_delivery_branches FROM tasks " +
        "WHERE id != ? AND COALESCE(archived, 0) = 0 AND status IN ('todo', 'in_progress', 'review')",
      ).all(taskId) as Array<Record<string, string | null>>;
      for (const r of rows) {
        const own = new Set([r.delivery_branch, r.prior_branch, r.base_branch, ...String(r.past_delivery_branches ?? "").split(/\s+/)]
          .map((b) => (b ?? "").trim()).filter(Boolean));
        for (const b of branches) if (own.has(b)) used.set(b, [...(used.get(b) ?? []), String(r.id)]);
      }
    } catch (err) { console.warn(`[land] open-card branch check failed for ${taskId}; keeping every branch:`, err); branches.length = 0; }
    return used;
  }

  async function sweepRemoteDelivery(
    projectId: string, taskId: string, reason: string,
    over?: { cwd?: string | null; landed?: string | null; extra?: Array<string | null | undefined> },
  ): Promise<void> {
    const task = svc.get(taskId, { projectId })?.task;
    const landed = (over?.landed ?? "").trim();
    let tried: Array<string | null | undefined> = [];
    try { tried = attempts.list(taskId).map((a) => a.branch); } catch { /* best-effort */ }
    const branches: string[] = [];
    for (const raw of [landed, task?.deliveryBranch, ...(over?.extra ?? []), ...tried]) {
      const b = (raw ?? "").trim();
      if (b && !branches.includes(b)) branches.push(b);
    }
    if (!branches.length) return;
    // A BRANCH AN OPEN CARD STILL STARTS FROM IS NOT THE ARCHIVED CARD'S TO DELETE.
    // Archiving card A closed PR #4732 and deleted `topics/static-obsidian` on
    // origin while card B, queued after a review, carried it as `prior_branch`:
    // the node B was dispatched to could not find its base. Deleting a branch
    // closes its pull request too, so a branch in use is kept whole.
    const inUse = openCardsUsing(taskId, branches);
    const keep = branches.filter((b) => !inUse.has(b));
    for (const [b, ids] of inUse) console.warn(`[land] remote cleanup for ${taskId} keeps ${b}: ${ids.join(", ")} still use it`);
    branches.splice(0, branches.length, ...keep);
    if (!branches.length) return;
    let cwd = over?.cwd ?? null;
    if (!cwd) {
      let dirs: string[] = [];
      try { dirs = opts?.listProjectDirs?.() ?? []; } catch { /* best-effort */ }
      cwd = dirs.find((d) => projectIdForPath(d) === projectId) ?? null;
    }
    if (!cwd) return;
    const close = opts?.closeDelivery ?? ((i: CloseCiDraftInput) => closeCiDraft(i));
    const did: string[] = [];
    const keepBranch = !!(core.db.prepare("SELECT keep_remote_branch AS keep FROM tasks WHERE id = ?")
      .get(taskId) as { keep?: number } | null)?.keep;
    for (const branch of branches) {
      const done = await close({ cwd, branch, reason, closePr: branch !== landed, keepBranch }).catch((err) => {
        console.warn(`[land] remote cleanup threw for ${taskId} on ${branch}:`, err);
        return null;
      });
      if (!done) continue;
      if (done.problems.length) console.warn(`[land] remote cleanup for ${taskId} on ${branch}: ${done.problems.join("; ")}`);
      const half = [
        done.pr ? `chiusa la bozza #${done.pr.number}` : null,
        done.branchDeleted ? `cancellato il ramo \`${branch}\` su origin` : null,
        // Said only next to a close that happened: it names which branch that pull request came from.
        keepBranch && done.pr ? `il ramo \`${branch}\` resta su origin` : null,
      ].filter(Boolean).join(" e ");
      if (half) did.push(half);
    }
    // THE RECEIPT SAYS ONLY WHAT HAPPENED. With `gh` logged out both halves come
    // back false and the card would otherwise read «Pulizia su GitHub: .» - a
    // line that claims a cleanup nobody did, on the one path this code is built
    // to survive.
    if (!did.length) return;
    try {
      svc.addComment({ taskId, author: "system", kind: "service", content: `Pulizia su GitHub: ${did.join("; ")}.` });
      const fresh = svc.get(taskId, { projectId })?.task;
      if (fresh) broadcastToAll({ type: "task:updated", projectId, task: fresh });
    } catch (err) { console.warn(`[land] remote cleanup receipt not written for ${taskId}:`, err); }
  }

  /**
   * Butta il workspace di un tentativo perdente: worktree + branch + riga di
   * store (via manager), poi la chat dell'agente che ci lavorava.
   *
   * L'ordine conta e non è simmetrico: un topic vivo su un worktree potato è una
   * sessione congelata su una cartella che non esiste più — lo stesso modo in cui
   * il reap orfanava un topic il 23/07. Archiviare per ultimo significa che, se
   * la cancellazione del worktree fallisce, resta almeno una chat che punta a
   * qualcosa di vero. Best-effort in entrambi i passi: la scelta del vincitore
   * non può fallire perché git ha singhiozzato su un perdente.
   */
  async function reapAttemptWorkspace(a: TaskAttempt): Promise<void> {
    if (a.worktreeId) {
      const trash = opts?.folderTrash;
      // The attempt knows its card; its row may name another one, or none once discarded.
      const toTrash: MoveToTrash | null = trash ? (path, origin) => trash(path, { ...origin, task: a.taskId }) : null;
      try { await ctx.worktreeManager.delete(a.worktreeId, { toTrash }); }
      catch (err) {
        console.error(`[attempts] reap worktree ${a.worktreeId}`, err);
        // The choice of the winner goes on; the card says which folder is still there and why.
        try {
          svc.addComment({ taskId: a.taskId, author: "system", content: `⚠️ Cartella di un tentativo scartato NON tolta: ${(err as Error)?.message ?? err}. La cartella e il branch sono rimasti.` });
        } catch (e) { console.error(`[attempts] comment on ${a.taskId}`, e); }
      }
    }
    if (!a.topicId) return;
    try {
      const topic = ctx.getTopicById(a.topicId);
      if (!topic || topic.archived) return;
      // Every step of an archive, the same as the other roads.
      const res = archiveTopicFully({
        getTopicById: ctx.getTopicById,
        saveSingleTopic: ctx.saveSingleTopic,
        loadUnread: ctx.loadUnread,
        saveUnreadEntries: ctx.saveUnreadEntries,
        broadcastToAll,
        purgeFromUiState: (id) => purgeTopicFromUiState(ctx.db, broadcastToAll, id, opts?.destroyBrowserContext),
        parkClaudeSession: parkTopicSession,
        recordRetirement: (id, at) => recordRetirement(ctx.db, "topic", id, at, "attempt-reap"),
        cancelPendingAsk: (sessionKey, reason) => opts?.closeAskedTurn?.(sessionKey, reason),
        announceArchived: (id) => announceChatArchived(ctx.db, id),
        // Best effort: a stop that fails must not cut the steps after it.
        stopProcesses: (id) => {
          const failed = (err: unknown) => console.error(`[attempts] stop topic processes ${id}`, err);
          try { void Promise.resolve(opts?.stopTopicProcesses?.(id)).catch(failed); } catch (err) { failed(err); }
        },
        stopChatProcesses: (sessionKey) => {
          void Promise.resolve((opts?.stopSessionProcesses ?? stopChatProcesses)(sessionKey)).catch((err) => {
            console.error(`[attempts] stop chat processes ${a.topicId}`, err);
          });
        },
        dropCheckpoints: dropTurnCheckpointsInBackground,
      }, topic.id);
      if (res.purgeError) console.error(`[attempts] ui_state of ${topic.id} not purged: ${res.purgeError}`);
    } catch (err) { console.error(`[attempts] archive topic ${a.topicId}`, err); }
  }

  /**
   * Snapshot what was delivered, on the edge INTO `review`. The branch is reaped
   * the moment the task lands, so the branch NAME cannot be the handle the audit
   * holds onto: the commit can (git keeps unreachable objects 90 days here).
   * Without this the board's "done" is a column, not a claim about main — which
   * is exactly how 139 lines were lost on 19/07 without anyone noticing.
   * Best-effort: a git hiccup must never refuse a delivery.
   */
  /**
   * La fotografia e le etichette stanno in `services/task-delivery-capture.ts`:
   * ne esistevano tre copie e la terza — quella del dispatcher — mancava, cioe'
   * la consegna forzata dal sistema diceva «nessun ramo» su card che avevano
   * committato. Qui resta solo il CANCELLO sull'edge: si fotografa quando la
   * card ENTRA in review, non a ogni PATCH su una card che c'e' gia'.
   */
  const capturaConsegna = createDeliveryCapture({
    svc,
    taskDeliveryRef: opts?.taskDeliveryRef,
    taskCheckoutRef: opts?.taskCheckoutRef,
    ownCommitFiles: (cwd) => (opts?.ownCommitFiles ?? ownCommitFiles)(cwd),
    ownBranchFiles: opts?.ownBranchFiles,
  });

  async function captureDelivery<T extends { id: string; status: string }>(task: T, prevStatus?: string): Promise<T> {
    if (task.status !== "review" || prevStatus === "review") return task;
    await capturaConsegna(task.id);
    // Return the REFRESHED row so the response and the broadcast already carry
    // the snapshot — otherwise the board only learns about it on a refetch.
    return (svc.get(task.id)?.task as T | undefined) ?? task;
  }

  /**
   * Sonda l'output_url in background (fire-and-forget) e aggiorna il DB +
   * manda un delta WS ai client. Non blocca la richiesta corrente.
   *
   * - Con cache TTL (5 min): non ri-sonda su ogni accesso alla card.
   * - Solo se il task ha un output_url.
   * - Il client usa `urlProbeStatus` per decidere se mostrare il link.
   */
  function triggerUrlProbe(taskId: string, outputUrl: string | null, projectId?: string): void {
    if (!outputUrl) return;
    void (async () => {
      try {
        const result = await probeUrl(outputUrl);
        const updated = svc.setUrlProbeStatus({ taskId, status: result.status, checkedAt: result.checkedAt });
        // Broadcast il delta ai client connessi (come gli altri update in questo file).
        if (projectId) {
          broadcastToAll({ type: "task:updated", projectId, task: updated });
        }
      } catch (err) {
        console.warn("[url-probe] background probe failed", taskId, err);
      }
    })();
  }

  return { reapAfterLand, sweepRemoteDelivery, reapAttemptWorkspace, captureDelivery, capturaConsegna, triggerUrlProbe } satisfies Partial<TasksLate> & Record<string, unknown>;
}

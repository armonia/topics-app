/**
 * The landing audit and the sweep of lands left behind.
 */
import { outsideOrUndone } from "../services/work-on-main";
import { onProviderHold } from "../lib/provider-hold";
import { releaseHoldIfEngineFree } from "../providers/native/usage-window";
import { engineHasFreeAccount } from "../providers/native/base-url";
import { recheckProviderHolds } from "./hold-recheck";
import { existsSync } from "fs";
import { join } from "path";
import { spawnBounded } from "../../scripts/lib/git/bounded-spawn";
import { PRODUCTION_CHECKOUT_ROOT } from "../lib/live-checkout-branch-guard";
import { projectIdForPath } from "../services/tasks";
import { settleUnpushedCards } from "../services/unpushed-lands-settle";
import { restReason, staysOpenNote } from "../routes/tasks-land-proof";
import { closeCardMergedOnGithub, settleMergedPullRequests } from "../services/merged-pr-settle";
import { commitOutsideMain } from "../services/branch-outside-main";
import { publishedMainRef } from "../../scripts/lib/git/branch-status";
import { spawnCapped } from "../services/ci-evidence";
import { readCardPullRequest } from "../services/card-pull-request";
import { mainPushGit, sweepUnpushedMains } from "../services/main-on-origin";
import { pruneDeliveryRefs, DELIVERY_REF_RETENTION_DAYS } from "../services/delivery-ref-keep";
import { pruneLandCarryRefs } from "../services/land-carry";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";
import { readBranchLives, sweepFinishedBranchesAcross } from "../services/finished-branches-on-origin";
import { runLandingAudit as runLandingAuditPass } from "../services/landing-audit-pass";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";
import { createCleanupGate, type CleanupRoad } from "../services/cleanup-gate";
import { cleanupMode, recordServerEnvMode } from "../services/worktree-gc-mode";
import { expireTopicsTrash, folderTrash, topicsTrashDir } from "../../scripts/lib/git/topics-trash";
import { idleSweepOffReason, sweepReportDir } from "../services/worktree-idle-sweep";
import { resolveWorktreeDiskFloorGb } from "../services/app-settings";
import { bootTimerDelay } from "../lib/boot-timer-delay";

/** Pause between two repositories in a sweep: at most one git at a time, with room for the OS in between. */
const REPO_PAUSE_MS = 1_500;
import type { AfterReattach } from "./scope";
import { startSessionWorktreeReap } from "../services/worktree-session-reap";
import { createNativeChatSweeper } from "../services/native-chat-sweep";
import { setLiveNativeChatSource } from "../services/native-chat-lock";
import { scratchId } from "../services/worktree-scratch";
import { onChatArchived, onTaskClosed } from "../services/card-close";

export function bootDeliveryAudit(scope: AfterReattach) {
  const { HOLD_RECHECK_MS, activeStreams, auditWiring, broadcastToAll, ctx, dispatcherSvc, listSelectableProjectDirs, turnLedger, worktreeGc } = scope;
  function scheduleHoldRecheck(delay = HOLD_RECHECK_MS): void {
    const t = setTimeout(() => {
      void (async () => {
        try {
          await recheckProviderHolds();
        } catch (err) {
          console.error("[provider-hold] recheck failed", err);
        } finally {
          scheduleHoldRecheck();
        }
      })();
    }, delay);
    t.unref?.();
  }

  // Both rechecks ask the provider's usage endpoint and the account engine: quiet mode arms neither.
  const recheckHold = !quietSkip("provider hold recheck (usage endpoint)");
  if (recheckHold) scheduleHoldRecheck(bootTimerDelay(HOLD_RECHECK_MS));

  // A plan hold just set is asked to the account engine at once, not at the
  // next 90 s tick: a hold read off one spent account would otherwise stop
  // the dispatcher and the wakes for that long every time it comes back.
  let engineCheckQueued = false;
  if (recheckHold) onProviderHold((hold) => {
    if (!hold || hold.window === "api-down" || engineCheckQueued) return;
    engineCheckQueued = true;
    const t = setTimeout(() => {
      engineCheckQueued = false;
      void releaseHoldIfEngineFree(engineHasFreeAccount)
        .then((lifted) => { if (lifted) console.log("[provider-hold] lifted at once: the account engine has an account that can serve"); })
        .catch((err) => console.error("[provider-hold] engine check failed", err));
    }, 5_000);
    t.unref?.();
  });


  // ── Worktree GC — origin fix for worktree pile-up ──────────────────────────
  // La decisione sta in `server/services/worktree-gc.ts` (`sweepWorktrees`), il
  // cablaggio in `server/services/worktree-gc-runner.ts`. Qui resta solo l'AVVIO:
  // il primo giro dopo il boot e la scopa periodica. Il runner si costruisce piu'
  // in alto, prima dei tre punti che lo usano, cosi' non si regge piu'
  // sull'hoisting di una `function` dichiarata in fondo al file.
  // Native-chat checkouts ride the same timer, throttled to hourly inside (see native-chat-sweep.ts).
  const cleanupGate = (road: CleanupRoad) => createCleanupGate({
    road, mode: () => cleanupMode(sweepReportDir()).mode, held: () => cleanupMode(sweepReportDir()).held, db: ctx.db, reportDir: sweepReportDir(),
    trash: folderTrash(ctx.db),
  });
  const nativeChatGate = cleanupGate("native-chat");
  const sessionEndGate = cleanupGate("session-end");
  const nativeChatSweep = createNativeChatSweeper({
    listOnly: nativeChatGate.listOnly, gate: nativeChatGate,
    liveSessionKeys: () => [...activeStreams.keys(), ...turnLedger.snapshot().open.map((t) => t.sessionKey)],
  });
  // A new chat may take over an idle, clean checkout instead of writing a new one (production-isolation.ts).
  setLiveNativeChatSource(() => [...activeStreams.keys(), ...turnLedger.snapshot().open.map((t) => t.sessionKey)].map((k) => scratchId(k)));
  // `list` does not stop it, like the ends of a card that fill it; the switch-off file does.
  const emptyTopicsTrash = async (): Promise<void> => {
    if (idleSweepOffReason()) return;
    await expireTopicsTrash({ dir: topicsTrashDir(), now: Date.now(), floorGb: resolveWorktreeDiskFloorGb() }).catch((err) => console.warn("[topics-trash] round failed", err));
  };
  const gcRound = () => { void worktreeGc.runWorktreeGc(); void nativeChatSweep(); void emptyTopicsTrash(); worktreeGc.closeLeftovers(); };
  // The GC removes folders, frees checkouts and archives branches of the worktrees the DB names, which a
  // copy of the DB shares with the real primary on the same machine: quiet mode arms neither pass.
  const sweepWorktreesOn = !quietSkip("worktree GC and native-chat checkout sweep");
  // The nightly command runs in another environment: a `list` written only in this one must hold it too.
  if (sweepWorktreesOn) try { recordServerEnvMode(sweepReportDir()); } catch (err) { console.warn("[worktree-gc] the server's mode could not be written for the nightly command", err); }
  // A card that becomes done or archived has its folders taken at once, with the same switch as the sweep.
  if (sweepWorktreesOn) onTaskClosed(ctx.db, worktreeGc.closeCard);
  // An archived chat's evidence folder goes the same way.
  if (sweepWorktreesOn) onChatArchived(ctx.db, worktreeGc.closeChat);
  const worktreeGcBoot = sweepWorktreesOn ? setTimeout(gcRound, bootTimerDelay(worktreeGc.bootDelayMs)) : undefined;

  const worktreeGcTimer = sweepWorktreesOn ? setInterval(gcRound, worktreeGc.intervalMs) : undefined;
  // The round serves expired sub-agents and user-archived chats (card 3b4b54a4).
  if (sweepWorktreesOn) startSessionWorktreeReap({
    db: ctx.db, chatActive: (key) => activeStreams.has(key), listOnly: sessionEndGate.listOnly, gate: sessionEndGate, log: (line) => console.log(line),
  }, bootTimerDelay(10 * 60_000));


  // 31 min against the GC's 30: the two rounds drift apart instead of firing together every cycle.
  const LANDING_AUDIT_INTERVAL_MS = 31 * 60_000;

  /**
   * THE BROOM OVER THE DELIVERY REFS, on the same pass as the audit and never on
   * a timer of its own: both walk the repositories, and two sweeps on the same
   * git are one collision waiting for the night nobody is watching.
   *
   * `TOPICS_DELIVERY_REF_RETENTION_DAYS=0` keeps every delivery reachable for
   * ever, which is a legitimate choice on a small board: a ref is 41 bytes, what
   * it pins is an object graph that then never shrinks.
   */
  const DELIVERY_REF_RETENTION = Number(
    process.env.TOPICS_DELIVERY_REF_RETENTION_DAYS ?? DELIVERY_REF_RETENTION_DAYS,
  );

  async function pruneKeptDeliveries(): Promise<void> {
    if (!Number.isFinite(DELIVERY_REF_RETENTION) || DELIVERY_REF_RETENTION <= 0) return;
    const vita = ctx.db.prepare("SELECT status, completed_at AS completedAt FROM tasks WHERE id = ?");
    const visti = new Set<string>();
    for (const p of ctx.projectStore.list()) {
      const path = p.path;
      if (!path || visti.has(path) || !existsSync(path)) continue;
      visti.add(path);
      try {
        const summary = await pruneDeliveryRefs({
          repoPath: path,
          retentionDays: DELIVERY_REF_RETENTION,
          // A card the database does not know is KEPT, not dropped: see the
          // decision in `delivery-ref-keep.ts`. One repository can carry the
          // deliveries of more than one board.
          lifeOf: (taskId) => {
            const row = vita.get(taskId) as { status?: string; completedAt?: string | null } | undefined;
            return { status: row?.status ?? null, completedAt: row?.completedAt ?? null };
          },
        });
        if (summary && summary.dropped.length > 0) {
          console.log(`[delivery-refs] ${summary.dropped.length} ref lasciati cadere, ${summary.kept} tenuti { repo: ${path} }`);
        }
        // The photos a land takes of a live checkout's uncommitted work (`land-carry.ts`) expire on their own.
        const carried = await pruneLandCarryRefs(defaultRunGit, path);
        if (carried && carried.length > 0) console.log(`[land-carry] ${carried.length} foto scadute tolte { repo: ${path} }`);
      } catch (err) {
        console.warn("[delivery-refs] potatura fallita", err);
      }
    }
  }


  /**
   * A FINISHED CARD'S BRANCH LEAVES ORIGIN (`finished-branches-on-origin.ts`).
   * Same pass as the audit and the ref broom, for the same reason: they walk
   * the same repositories.
   */
  async function sweepFinishedBranches(): Promise<void> {
    const readLives = () => readBranchLives(ctx.db);
    const paths = new Set<string>();
    for (const p of ctx.projectStore.list()) if (p.path && existsSync(p.path)) paths.add(p.path);
    await sweepFinishedBranchesAcross(paths, readLives, {
      pauseMs: REPO_PAUSE_MS,
      onRepo: (path, done, err) => {
        if (err) { console.warn("[origin-branches] spazzata fallita", err); return; }
        if (!done) return;
        if (done.deleted.length) {
          console.log(`[origin-branches] ${done.deleted.length} rami di card chiuse tolti da origin, ${Object.keys(done.archived).length} tenuti come tag archive/ { repo: ${path} }`);
        }
        if (done.problems.length) console.warn(`[origin-branches] ${path}: ${done.problems.slice(0, 5).join("; ")}`);
      },
    });
  }

  const runLandingAudit = async () => {
    await runLandingAuditPass(auditWiring);
    // Dropping delivery and land-carry refs writes into the project repos, outside the data dir.
    if (!quietSkip("delivery and land-carry refs pruned in project repos")) await pruneKeptDeliveries();
    // Deleting branches on origin is a push: quiet mode keeps the local half of the pass only.
    if (!quietSkip("finished branches removed from origin")) await sweepFinishedBranches();
  };


  // Offset from the GC pass so the two git sweeps don't collide on the same repo.
  const landingAuditBoot = setTimeout(runLandingAudit, bootTimerDelay(180_000));

  const landingAuditTimer = setInterval(runLandingAudit, LANDING_AUDIT_INTERVAL_MS);


  // ── LANDS LEFT BEHIND GO BACK TO ORIGIN. The push after a land can fail
  // (network, port 22 timing out on 10/11): every 10 minutes each project repo
  // retries, fast-forward only, and once main is on origin its `unpushed` cards
  // turn `landed`. Every repo, not only those with marked cards: a land made by
  // a server without this fix is behind all the same, and that is the measured case.
  // The last refusal said per repo: a pre-push hook that refuses on purpose says the same
  // thing every 10 minutes, and the log only needs it when it starts, changes or ends.
  const lastRefusal = new Map<string, string>();
  const sweepUnpushedLands = async () => {
    const repos = new Set<string>();
    try { for (const d of listSelectableProjectDirs()) repos.add(d); } catch { /* best-effort */ }
    const pendingAfter: Array<Promise<void>> = [];
    const pending = ctx.db.prepare(
      "SELECT id, project_id, delivery_commit, CASE WHEN status != 'done' THEN NULLIF(TRIM(delivery_branch), '') END AS open_branch FROM tasks WHERE landing_state = 'unpushed' AND archived = 0",
    ).all() as Array<{ id: string; project_id: string; delivery_commit: string | null; open_branch: string | null }>;
    const afterPush = async (repo: string, n: number) => {
      const pid = projectIdForPath(repo);
      if (n > 0) console.log(`[land-push] ${n} commit di main portati su origin { repo: ${repo} }`);
      const cards = pending.filter((p) => p.project_id === pid).map((p) => ({ id: p.id, deliveryCommit: p.delivery_commit, openBranch: p.open_branch }));
      const announce = (id: string, content: string) => {
        try { dispatcherSvc.addComment({ taskId: id, author: "system", kind: "service", content }); } catch { /* the line is a courtesy */ }
        const cur = dispatcherSvc.get(id)?.task;
        if (cur) broadcastToAll({ type: "task:updated", projectId: pid, task: cur } as Parameters<typeof broadcastToAll>[0]);
      };
      // Each card is judged against the main that is now on origin: a push of main does not prove the card's own merge is in it.
      await settleUnpushedCards({
        repo,
        cards,
        onLanded: (c) => {
          const checkedAt = new Date().toISOString();
          dispatcherSvc.recordLandingState({ taskId: c.id, state: "landed", checkedAt, witnessed: true });
          dispatcherSvc.settleLanded({ taskId: c.id, by: "system", reason: "landed: the merge is on origin/main" });
          announce(c.id, "Main portato su origin: il land ora è anche su GitHub.");
        },
        onUnlanded: (c) => {
          dispatcherSvc.recordLandingState({ taskId: c.id, state: "unlanded", checkedAt: new Date().toISOString() });
          announce(c.id, "Main è su origin, ma il merge di questa card non c'è: il lavoro non è su main. La card resta aperta.");
        },
        onRest: (c, commit) => {
          dispatcherSvc.recordLandingState({ taskId: c.id, state: "unlanded", checkedAt: new Date().toISOString() });
          announce(c.id, staysOpenNote(restReason(commit)));
        },
      });
    };
    await sweepUnpushedMains([...repos], (repo, n) => { pendingAfter.push(afterPush(repo, n)); }, mainPushGit, undefined, REPO_PAUSE_MS).then(async (out) => {
      await Promise.all(pendingAfter.splice(0));
      for (const o of out) {
        const reason = o.result.ok ? "" : o.result.reason;
        if (reason && reason !== lastRefusal.get(o.repo)) console.warn(`[land-push] ${o.repo}: ${reason}`);
        if (reason) lastRefusal.set(o.repo, reason); else lastRefusal.delete(o.repo);
      }
    });
  };

  // ── A CARD WHOSE PULL REQUEST ENTERED MAIN CLOSES AS DONE (`merged-pr-settle.ts`), whatever its
  // column: in progress, in review waiting on the queue, or with its land marked "unlanded".
  const sweepMergedPullRequests = async () => {
    const repoOf = new Map<string, string>();
    try { for (const d of listSelectableProjectDirs()) repoOf.set(projectIdForPath(d), d); } catch { /* best-effort */ }
    const rows = ctx.db.prepare(
      `SELECT id, project_id, status, landing_state, COALESCE(NULLIF(TRIM(delivery_branch), ''), NULLIF(TRIM(prior_branch), '')) AS branch,
              COALESCE(NULLIF(TRIM(delivery_commit), ''), NULLIF(TRIM(prior_commit), '')) AS commit_sha, reopened_at
         FROM tasks WHERE archived = 0 AND (status != 'done' OR landing_state = 'unlanded')
          AND COALESCE(NULLIF(TRIM(delivery_branch), ''), NULLIF(TRIM(prior_branch), '')) IS NOT NULL`,
    ).all() as Array<{ id: string; project_id: string; status: string; landing_state: string | null; branch: string; commit_sha: string | null; reopened_at: string | null }>;
    const cards = rows.flatMap((r) => {
      const repoPath = repoOf.get(r.project_id);
      return repoPath ? [{ id: r.id, status: r.status, landingState: r.landing_state, branch: r.branch, repoPath, projectId: r.project_id, deliveryCommit: r.commit_sha, reopenedAt: r.reopened_at }] : [];
    });
    if (!cards.length) return;
    await settleMergedPullRequests({
      cards,
      readPullRequest: (cwd, branch) => readCardPullRequest(cwd, branch),
      outsideMain: async (card) =>
        outsideOrUndone(
          await commitOutsideMain(spawnCapped, card.repoPath, card.branch, card.deliveryCommit ?? null, await publishedMainRef(card.repoPath)),
          card.repoPath, card.deliveryCommit ?? null),
      onMerged: (card, pr) => {
        closeCardMergedOnGithub(dispatcherSvc, card, pr);
        const cur = dispatcherSvc.get(card.id)?.task;
        if (cur) broadcastToAll({ type: "task:updated", projectId: card.projectId ?? "", task: cur } as Parameters<typeof broadcastToAll>[0]);
      },
    });
  };
  if (!quietSkip("merged pull requests close their cards (GitHub)")) {
    setTimeout(() => { void sweepMergedPullRequests().catch((e) => console.warn("[merged-pr] spazzata fallita", e)); }, bootTimerDelay(300_000)).unref?.();
    setInterval(() => { void sweepMergedPullRequests().catch((e) => console.warn("[merged-pr] spazzata fallita", e)); }, 10 * 60_000).unref?.();
  }

  // The production checkout is judged on the same beat (scripts/live-checkout-check.sh):
  // a land left unpushed past its grace, or main moved by hand, raises the alarm
  // even when nothing restarts the server.
  const checkProductionCheckout = async () => {
    // PRODUCTION_CHECKOUT_ROOT is the live checkout even when this server runs
    // from the fallback tree: the alarm repeats (hourly) while that lasts. The
    // script is this server's own copy, the folder judged is the live one.
    const live = PRODUCTION_CHECKOUT_ROOT;
    if (!live) return;
    const p = spawnBounded(["bash", join(import.meta.dir, "..", "..", "scripts", "live-checkout-check.sh"), live], { cwd: live, stdout: "pipe", stderr: "pipe", timeoutMs: 60_000 });
    const out = (await new Response(p.stdout).text()).trim();
    await p.exited;
    if (out) console.warn(`[live-checkout] ${out}`);
  };
  // The check script posts its alarm to the notifications route on port 3333 and to the desktop banner.
  if (!quietSkip("production checkout check")) {
    // Offset from the unpushed-lands timer (240 s + 10 min) so the two never fire together.
    setTimeout(() => {
      void checkProductionCheckout().catch((e) => console.warn("[live-checkout] controllo fallito", e));
      setInterval(() => { void checkProductionCheckout().catch((e) => console.warn("[live-checkout] controllo fallito", e)); }, 10 * 60_000).unref?.();
    }, bootTimerDelay(540_000)).unref?.();
  }

  if (!quietSkip("unpushed lands sweep (git push)")) {
    // The interval starts after the first run, so it never lines up with the 30 min audit timer.
    setTimeout(() => {
      void sweepUnpushedLands().catch((e) => console.warn("[land-push] spazzata fallita", e));
      setInterval(() => { void sweepUnpushedLands().catch((e) => console.warn("[land-push] spazzata fallita", e)); }, 10 * 60_000).unref?.();
    }, bootTimerDelay(240_000)).unref?.();
  }

  return { landingAuditBoot, landingAuditTimer, worktreeGcBoot, worktreeGcTimer };
}

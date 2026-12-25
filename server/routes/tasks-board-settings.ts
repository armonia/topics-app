/**
 * The board's own configuration routes: night status, workflow, delegated
 * sight-oks and settings. Moved out of `createBoardRoutes`
 * (server/routes/tasks-board.ts) as one block, behaviour unchanged.
 */
import { isFallbackEngine } from "../../shared/fallback-engines";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AppContext } from "../types";
import type { TasksRouterOpts } from "./tasks-opts";
import { canonicalBoardIdForPath } from "../lib/board-alias";
import { projectIdForPath, type TaskService } from "../services/tasks";
import { listDelegatedSightApprovals } from "../services/sight-ok-delegation";
import { createLedger } from "../services/reconciler/ledger";
import type { TaskDispatcher } from "../services/task-dispatcher";
import { checkDispatchMachine } from "../services/board-dispatch-machine";
import { canonicalProjectIdentity } from "../lib/project-identity";
import { ciEvidenceNamesAJob } from "../../shared/board";
import { MAX_CHECKS, STATIC_RAILS_CHECK, parseReviewChecks } from "../services/review-checks";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { readOwnWorkflowRules, readWorkflowRules, writeWorkflowRules } from "../services/board-workflow";
import { CI_PHASE_MODES, MAX_PERSON_PATHS, WORKFLOW_COLUMNS, parseCiPhase, parsePersonPaths, parseReviewerCovers, parseReviewerModels, parseScheduledReviewMinutes, type ReviewerModels } from "../../shared/workflow";

/**
 * The board's `deployCommand` setting is empty, but the project ALREADY HAS a
 * `deploy` script in its `package.json`, the same shape as `dispatchAutoMerge`
 * suggesting nothing, except here there is something concrete to point at.
 * Returns the command to SUGGEST (never writes it), or `null` when there is no
 * `package.json`, it has no `scripts.deploy`, or it fails to parse.
 *
 * The runner prefix follows `packageManager` (Corepack's field) when present,
 * a `yarn@`/`pnpm@` project suggesting a `npm run` command that happens to work
 * by luck is worse than no suggestion, because it looks authoritative.
 */
function deploySuggestionFromPackageJson(projectPath: string): string | null {
  try {
    const raw = readFileSync(join(projectPath, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown>; packageManager?: string };
    if (typeof pkg?.scripts?.deploy !== "string") return null;
    const pm = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : "";
    const runner = pm === "yarn" ? "yarn" : pm === "pnpm" ? "pnpm run" : pm === "bun" ? "bun run" : "npm run";
    return `${runner} deploy`;
  } catch { return null; }
}

export interface BoardSettingsRouteDeps {
  ctx: AppContext;
  dispatcher: TaskDispatcher | undefined;
  /** The two router options these routes read. */
  opts: Pick<TasksRouterOpts, "listProjectDirs" | "worktreeReady"> | undefined;
  matchRoute: AppContext["matchRoute"];
  json: AppContext["json"];
  readJSON: AppContext["readJSON"];
  broadcastToAll: AppContext["broadcastToAll"];
  svc: TaskService;
  fail: (e: unknown) => Response;
}

export function createBoardSettingsRoutes(deps: BoardSettingsRouteDeps) {
  const { ctx, dispatcher, opts, matchRoute, json, readJSON, broadcastToAll, svc, fail } = deps;

  /** `undefined` = not one of these routes: the caller goes on to the next ones. */
  return async function boardSettingsRoutes(req: Request, pathname: string, method: string): Promise<Response | null | undefined> {
    // GET/PATCH /api/boards/:projectId/settings: per-board dispatch config
    // (concurrency cap, effort, worktree, timeout). `autoDispatch` in the
    // patch routes to the GLOBAL switch (see /api/all-boards/settings).
    // The night mode STATE: on, yes, but is it dispatching or waiting, and why.
    // It is the difference between a switch and a control panel: without it the
    // only way to know why nothing starts is to read the server log. Same
    // computation as the dispatcher's gate, so the two cannot diverge.
    const bNight = matchRoute(pathname, "/api/boards/:projectId/night-status");
    if (bNight && method === "GET") {
      if (!dispatcher?.nightStatus) return json({ enabled: false, action: "off" });
      try { return json(dispatcher.nightStatus(bNight.projectId)); }
      catch (e) { return fail(e); }
    }

    // THE BOARD'S WORKFLOW (`shared/workflow.ts`): GET gives the columns (the same
    // for every board) and the rules beside them. `/api/boards/*/workflow` is the
    // global default of the rules.
    const bWorkflow = matchRoute(pathname, "/api/boards/:projectId/workflow");
    if (bWorkflow) {
      const scope = bWorkflow.projectId;
      // `rules` = the CI switch and the board's paths a person must look at,
      // resolved; `ownRules` = this scope's row. PUT takes any of
      // `ciPhase` (before | after | off | true | false | null) and `personPaths` (list | null): only the
      // keys present are written, `null` = inherit. A `preset` key from an old
      // caller is accepted and ignored: there is one set of columns now.
      const view = () => ({ columns: WORKFLOW_COLUMNS, rules: readWorkflowRules(ctx.db, scope), ownRules: readOwnWorkflowRules(ctx.db, scope) });
      if (method === "GET") {
        try { return json(view()); }
        catch (e) { return fail(e); }
      }
      if (method === "PUT") {
        const body = ((await readJSON(req)) ?? {}) as { preset?: unknown; ciPhase?: unknown; personPaths?: unknown; scheduledReviewMinutes?: unknown; reviewerModels?: unknown; reviewerCovers?: unknown };
        const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
        if (!has("preset") && !has("ciPhase") && !has("personPaths") && !has("scheduledReviewMinutes") && !has("reviewerModels") && !has("reviewerCovers")) {
          return json({ error: "nothing to write: send ciPhase or personPaths", code: "invalid_input" }, 400);
        }
        if (has("ciPhase") && body.ciPhase !== null && parseCiPhase(body.ciPhase) === null) {
          return json({ error: `ciPhase must be one of ${CI_PHASE_MODES.join(", ")}, true, false or null`, code: "invalid_input" }, 400);
        }
        if (has("scheduledReviewMinutes") && body.scheduledReviewMinutes !== null && parseScheduledReviewMinutes(body.scheduledReviewMinutes) === null) {
          return json({ error: "scheduledReviewMinutes must be 0 (off), a whole number from 10 to 1440, or null", code: "invalid_input" }, 400);
        }
        if (has("reviewerModels") && body.reviewerModels !== null && parseReviewerModels(body.reviewerModels) === null) {
          return json({ error: "reviewerModels must be { primary?, fallback? } with plain model ids, or null", code: "invalid_input" }, 400);
        }
        if (has("reviewerCovers") && body.reviewerCovers !== null && parseReviewerCovers(body.reviewerCovers) === null) {
          return json({ error: "reviewerCovers must be a list of at most 20 short lowercase class names, or null", code: "invalid_input" }, 400);
        }
        const personPaths = has("personPaths") && body.personPaths !== null ? parsePersonPaths(body.personPaths) : null;
        if (has("personPaths") && body.personPaths !== null && personPaths === null) {
          return json({ error: `personPaths must be a list of at most ${MAX_PERSON_PATHS} { pattern, why }`, code: "invalid_input" }, 400);
        }
        try {
          if (has("ciPhase") || has("personPaths") || has("scheduledReviewMinutes") || has("reviewerModels") || has("reviewerCovers")) {
            writeWorkflowRules(ctx.db, scope, {
              ...(has("ciPhase") ? { ciPhase: parseCiPhase(body.ciPhase) } : {}),
              ...(has("personPaths") ? { personPaths } : {}),
              ...(has("scheduledReviewMinutes") ? { scheduledReviewMinutes: body.scheduledReviewMinutes as number | null } : {}),
              ...(has("reviewerModels") ? { reviewerModels: body.reviewerModels as ReviewerModels | null } : {}),
              ...(has("reviewerCovers") ? { reviewerCovers: parseReviewerCovers(body.reviewerCovers) } : {}),
            }, new Date().toISOString());
          }
          return json(view());
        } catch (e) { return fail(e); }
      }
    }

    // THE CARD RECONCILER, per board (KANBAN-RECON-01): off by default, `shadow`
    // reads and records beside today's code, `on` also acts. Switching it on is a person's gesture only.
    const bReconciler = matchRoute(pathname, "/api/boards/:projectId/reconciler");
    if (bReconciler && (method === "GET" || method === "PUT")) {
      try {
        const ledger = createLedger(ctx.db);
        const board = bReconciler.projectId;
        if (method === "PUT") {
          const mode = ((await readJSON(req)) as { mode?: unknown } | null)?.mode;
          if (mode !== "off" && mode !== "shadow" && mode !== "on") return json({ error: "mode must be off, shadow or on", code: "invalid_input" }, 400);
          if (mode === "on" && !(await isVerifiedPerson(req, ctx.db))) return json(personOnlyBody("switching the card reconciler on"), 403);
          ledger.setMode(board, mode, Date.now());
        }
        return json({ mode: ledger.modeOf(board), cards: ledger.cards(board), divergences: ledger.divergences(board) });
      } catch (e) { return fail(e); }
    }

    // Every close given by an independent reviewer, for a person to reread.
    const bDelegated = matchRoute(pathname, "/api/boards/:projectId/delegated-sight-oks");
    if (bDelegated && method === "GET") return json({ items: listDelegatedSightApprovals(ctx.db, bDelegated.projectId) });

    const bSettings = matchRoute(pathname, "/api/boards/:projectId/settings");
    if (bSettings) {
      const projectId = bSettings.projectId;
      if (method === "GET") {
        try {
          const settings = svc.getBoardSettings(projectId);
          // `worktreeReady` is NOT a setting: it is a fact about the project,
          // which the panel shows next to the switch that depends on it.
          // `deployCommandSuggestion`: same idea, only when the command is
          // missing AND the project's `package.json` already has a `deploy` script.
          let deployCommandSuggestion: string | null = null;
          if (!settings.deployCommand) {
            let dirs: string[] = [];
            try { dirs = opts?.listProjectDirs?.() ?? []; } catch { /* best-effort */ }
            const path = dirs.find((d) => projectIdForPath(d) === projectId || canonicalBoardIdForPath(d) === projectId);
            if (path) deployCommandSuggestion = deploySuggestionFromPackageJson(path);
          }
          // `admissionHolds`: same nature as the two above - a fact, not a
          // setting. It says how many times the resource floor held the queue
          // and for how long, so "the board is slow" can be told apart from
          // "the board is stopped" without reading the log by hand. `null`
          // when there is no dispatcher: absent is not zero.
          let admissionHolds: ReturnType<NonNullable<typeof dispatcher>["admissionHolds"]> | null = null;
          try { admissionHolds = dispatcher?.admissionHolds?.() ?? null; } catch { /* best-effort: a measure never blocks the settings */ }
          return json({ ...settings, worktreeReady: opts?.worktreeReady?.(projectId) ?? true, deployCommandSuggestion, admissionHolds });
        } catch (e) { return fail(e); }
      }
      if (method === "PATCH") {
        const body = (await readJSON(req)) as any;
        if (body?.delegateSightOk === true && !(await isVerifiedPerson(req, ctx.db))) {
          return json(personOnlyBody("switching the delegated sight-ok"), 403);
        }
        // The merge switch is the board's `approval` default (KANBAN-RECON-03): only a person moves it.
        if (typeof body?.dispatchAutoMerge === "boolean" && body.dispatchAutoMerge !== svc.getBoardSettings(projectId).dispatchAutoMerge
          && !(await isVerifiedPerson(req, ctx.db))) {
          return json(personOnlyBody("changing who approves merges on a board"), 403);
        }
        // More checks than the cap: say so, do not truncate. On 12/08 a board
        // declared its six gates, five were saved, and the dropped one was
        // `test:unit`, the only one that found the reds that night. The board kept
        // showing green on broken deliveries.
        if (Array.isArray(body?.reviewChecks) && body.reviewChecks.length > MAX_CHECKS) {
          return json(
            {
              error:
                `too many checks: you sent ${body.reviewChecks.length}, the maximum is ${MAX_CHECKS}. ` +
                "I do not save a subset of them: you would have a gate you believe you have and do not. " +
                "Drop a few, or join two commands into one with `&&`: the first red stops the chain " +
                "and its exit code arrives whole, the way `" + STATIC_RAILS_CHECK.name + "` does: `" + STATIC_RAILS_CHECK.cmd + "`.",
              code: "review_checks_too_many",
            },
            400,
          );
        }
        // A `github-ci:` row with no job name would read the e2e jobs instead
        // of the job the board meant: refuse it rather than save a wrong gate.
        if (Array.isArray(body?.reviewChecks)) {
          const emptyJob = body.reviewChecks.some((c: unknown) => {
            const cmd = typeof c === "string" ? c : (c as { cmd?: unknown } | null)?.cmd;
            return typeof cmd === "string" && cmd.trim().startsWith("github-ci:")
              && !ciEvidenceNamesAJob({ cmd: cmd.trim() });
          });
          if (emptyJob) {
            return json({ error: "a github-ci check needs a job name: github-ci:<job> or github-ci:<file>.yml/<job>", code: "review_checks_empty_ci_job" }, 400);
          }
        }
        // The default machine is checked BEFORE it is saved: a card born on a
        // board pointing at a machine that cannot run it is parked forever.
        // null or "" clears the rule and needs no check.
        const wantedMachine = body?.dispatchMachineId;
        if (wantedMachine !== undefined && wantedMachine !== null && typeof wantedMachine !== "string") {
          return json({ error: "dispatchMachineId must be a machine id, or null/empty to clear the rule", code: "invalid_machine" }, 400);
        }
        if (typeof wantedMachine === "string" && wantedMachine.trim()) {
          const identity = canonicalProjectIdentity(ctx.db, projectId);
          const check = await checkDispatchMachine({
            machines: ctx.machineStore,
            machineId: wantedMachine.trim(),
            projectPath: ctx.projectStore.get(identity.storeId)?.path ?? null,
          });
          if (!check.ok) return json({ error: check.error, code: check.code }, 400);
        }
        try {
          const settings = svc.updateBoardSettings(projectId, {
            autoDispatch: typeof body?.autoDispatch === "boolean" ? body.autoDispatch : undefined,
            // NO per-board `maxAgents`: there is one cap only, written by
            // PATCH /api/all-boards/settings (row '*'). Here it was accepted,
            // saved, shown back, and it limited nothing.
            dispatchEffort: typeof body?.dispatchEffort === "string" ? body.dispatchEffort : undefined,
            dispatchUseWorktree: typeof body?.dispatchUseWorktree === "boolean" ? body.dispatchUseWorktree : undefined,
            dispatchAutoMerge: typeof body?.dispatchAutoMerge === "boolean" ? body.dispatchAutoMerge : undefined,
            delegateSightOk: typeof body?.delegateSightOk === "boolean" ? body.delegateSightOk : undefined,
            // Empty = off, same reading as `dispatchMcp`/`dispatchModel`: an
            // empty string is an EXPLICIT value ("no command"), not "leave
            // alone", that one is `undefined`.
            deployCommand: typeof body?.deployCommand === "string" ? body.deployCommand : undefined,
            dispatchTimeoutMin: typeof body?.dispatchTimeoutMin === "number" ? body.dispatchTimeoutMin : undefined,
            dispatchIdleMin: typeof body?.dispatchIdleMin === "number" ? body.dispatchIdleMin : undefined,
            dispatchMcp: typeof body?.dispatchMcp === "string" ? body.dispatchMcp : undefined,
            dispatchModel: typeof body?.dispatchModel === "string" ? body.dispatchModel : undefined,
            // AICTRL-05: nullable, not an "auto" string like dispatchModel:
            // an absent key leaves the value alone (undefined), a key that is
            // present but not boolean goes back to the default "no choice"
            // (null), never to "leave alone".
            dispatchTopicsRouting: body?.dispatchTopicsRouting === undefined
              ? undefined
              : (typeof body.dispatchTopicsRouting === "boolean" ? body.dispatchTopicsRouting : null),
            // Absent leaves the rule alone; null or "" clears it (validated above).
            dispatchMachineId: wantedMachine === undefined ? undefined : (wantedMachine ?? ""),
            // The overflow's switch and the board-wide "this Mac only" mark.
            dispatchOverflow: typeof body?.dispatchOverflow === "boolean" ? body.dispatchOverflow : undefined,
            dispatchStayLocal: typeof body?.dispatchStayLocal === "boolean" ? body.dispatchStayLocal : undefined,
            dispatchPlacement: body?.dispatchPlacement === "mac_first" || body?.dispatchPlacement === "cloud_first" ? body.dispatchPlacement : undefined,
            dispatchFallbackOrder: Array.isArray(body?.dispatchFallbackOrder) ? body.dispatchFallbackOrder.filter(isFallbackEngine) : undefined,
            dispatchClientBoard: typeof body?.dispatchClientBoard === "boolean" ? body.dispatchClientBoard : undefined,
            backlogTriage: typeof body?.backlogTriage === "boolean" ? body.backlogTriage : undefined,
            dispatchFanOut: typeof body?.dispatchFanOut === "number" ? body.dispatchFanOut : undefined,
            // THE FOUR THE ROUTE DID NOT FORWARD. They exist in the service, the
            // table and the type, and the dispatcher READS two of them at every
            // round, but they did not pass through here, so they stayed at the
            // default forever and the PATCH answered 200 with the old value.
            //
            // `dispatchPaused` has a REAL switch in the panel
            // (`BoardSettingsPanel.tsx:84-85`, `patch({ dispatchPaused })`):
            // it was a dead switch, worse than a missing one because it
            // promises. Measured on 18/08: PATCH `{"dispatchPaused":true}` ->
            // 200 with `false`. `dispatchRetryCap` decides how many turns an
            // agent gets before the system takes the card away: it was stuck at
            // 2 and no door could raise it.
            dispatchPaused: typeof body?.dispatchPaused === "boolean" ? body.dispatchPaused : undefined,
            dispatchRetryCap: typeof body?.dispatchRetryCap === "number" ? body.dispatchRetryCap : undefined,
            dispatchRetryBackoffS: typeof body?.dispatchRetryBackoffS === "number" ? body.dispatchRetryBackoffS : undefined,
            kickoffRules: typeof body?.kickoffRules === "string" ? body.kickoffRules : undefined,
            language: typeof body?.language === "string" ? body.language : undefined,
            nightMode: typeof body?.nightMode === "boolean" ? body.nightMode : undefined,
            nightModeUntil: typeof body?.nightModeUntil === "string" ? body.nightModeUntil : undefined,
            // Through the tolerant parser: the panel sends a list of strings
            // (one line = one command), a board may hold a long one saved by
            // hand. A single canonical shape comes out of here.
            //
            // TRUNCATING past `MAX_CHECKS` stays right on READ (an old config
            // must not break the board) and is refused on WRITE just above:
            // whoever sends seven and sees five saved believes in a gate they
            // do not have.
            reviewChecks: body?.reviewChecks !== undefined
              ? parseReviewChecks(JSON.stringify(body.reviewChecks))
              : undefined,
          });
          broadcastToAll({ type: "board:settings", projectId, settings });
          // autoDispatch is global, every board header (not just this
          // project's) must flip its pill.
          if (typeof body?.autoDispatch === "boolean") {
            broadcastToAll({ type: "board:dispatch", autoDispatch: settings.autoDispatch });
          }
          return json(settings);
        } catch (e) { return fail(e); }
      }
      return null;
    }

    return undefined;
  };
}

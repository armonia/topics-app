/**
 * The shape of the app-settings row, kept apart from the store
 * (`app-settings.ts`) so the store stays readable.
 */

/** AI provider config. Same name as, but NOT related to, the client's
 *  `AppSettings` (`client/src/types/index.ts`), which are UI preferences. */
export interface AppSettings {
  aiProvider: string | null;
  claudeModel: string | null;
  claudeMaxTokens: number | null;
  claudeEffort: string | null;
  openaiModel: string | null;
  openaiMaxTokens: number | null;
  codexModel: string | null;
  codexReasoningEffort: string | null;
  museModel: string | null;
  claudeCodePermissionMode: string | null;
  codexApprovalMode: string | null;
  claudeCodeEnabled: boolean | null;
  /** La lingua in cui il modello deve rispondere (migration 087). NULL = «auto»,
   *  cioè nessuna direttiva: il modello sceglie come ha sempre fatto. */
  outputLanguage: string | null;
  /** Topics pubblica il tuo stato su Discord (migration 102). NULL = mai
   *  toccato = SPENTO: si veda il commento della migration sul perché il
   *  default non può essere acceso. */
  discordPresenceEnabled: boolean | null;
  /** Quanto di quello stato si vede (`DiscordDetailLevel`). NULL = il default
   *  del codice, `activity`. */
  discordDetailLevel: string | null;
  /** Con quale meccanica si esegue un agente: `cli` (una CLI per sessione) o
   *  `jcode` (sessioni ACP dentro un demone condiviso). NULL = mai toccato =
   *  `cli`, il sistema storico. Vedi la migration `agent-runtime` per i numeri
   *  che giustificano l'esistenza dell'interruttore. */
  agentRuntime: string | null;
  /** Mostrare la spesa in dollari sulla pagina pubblica del profilo.
   *  DEFAULT false: la spesa e' un dato personale e non compare senza consenso
   *  esplicito. Chi la vuole visibile la attiva manualmente. */
  profilePublishCost: boolean | null;
  /** Token opaco nel percorso della pagina pubblica del profilo.
   *  NULL = pagina spenta (404). Non-null = pagina attiva a /public/profile/<token>.
   *  Generato dal server al primo click su «Pubblica», azzerato con «Revoca». */
  profileShareToken: string | null;
  /** Topics snapshots the tree BEFORE every turn, onto a dedicated ref
   *  (`refs/topics/checkpoints/<session>/<seq>`, see
   *  `services/turn-checkpoints.ts`). NULL = never touched = OFF: it writes git
   *  objects into somebody else's repository on every turn, so it has to arrive
   *  without touching anyone until they switch it on. */
  turnCheckpointsEnabled: boolean | null;
  /** Hold off idle sleep while an agent works. NULL = never touched = ON. */
  keepAwakeEnabled: boolean | null;
  /** Also hold off idle sleep this many minutes before the next scheduled job.
   *  NULL = never touched = 0 = off: it changes nothing until someone sets it. */
  preJobAwakeMinutes: number | null;
  /** macOS: set a one-shot `pmset` wake before the next scheduled job (needs
   *  passwordless sudo for pmset). NULL = never touched = OFF. */
  scheduleWakeEnabled: boolean | null;
  /** The calendar feed the sidebar reads (card aa641133). NULL = never touched
   *  = OFF, and nothing is fetched: see the migration on why an integration
   *  cannot start reading a calendar just because the app was installed. */
  calendarEnabled: boolean | null;
  /** The iCalendar address. A SECRET (whoever holds it reads that calendar),
   *  so it stays in the local database and never travels in an agenda. */
  calendarFeedUrl: string | null;
  /** Maximum age of the cached agenda, in minutes. NULL = the code default. */
  calendarRefreshMinutes: number | null;
  /** How far ahead the agenda looks, in days. NULL = the code default. */
  calendarHorizonDays: number | null;
  /** LEVEL 1 of the cleanup of closed browsers' data
   *  (`shared/browser-store-reap.ts`): empty the cache of the idle orphan
   *  stores, keep the logins. NULL = never touched = ON; only an explicit
   *  false stops it. */
  browserStoreCacheReapEnabled: boolean | null;
  /** LEVEL 2: remove the whole store too (logins, cookies, local storage).
   *  NULL = never touched = OFF; only an explicit true turns it on, and it
   *  counts only while level 1 is on. */
  browserStoreReapEnabled: boolean | null;
  /** Days without use before a closed browser's store is removed, 7..365.
   *  NULL = the code default, 60. */
  browserStoreReapAfterDays: number | null;
  /** Where an agent CLI lives when the automatic probe cannot find it: a JSON
   *  object keyed by agent id, `{"codex": "/abs/path"}` (migration
   *  `agent-bin-paths`). NULL = nothing was ever pointed at by hand, which is
   *  the normal case. Written by `POST /api/providers/cli/configure`, which
   *  validates the path before it lands here. */
  agentBinPaths: string | null;
  /** When the first-run screen was seen on this installation. */
  firstRunDoneAt: string | null;
  /** Board that receives a card when a machine's security check goes red. NULL = no cards. */
  securityAlertsProjectId: string | null;
  /** Thresholds and declared proofs of the self-check round, as a JSON object (see `topics-check.ts`). NULL = defaults, no proofs. */
  topicsCheck: string | null;
  /** JSON: adapter command, owner destination, quiet hours and the agent-job mode (`server/schedule/deliver/settings.ts`). NULL = nothing configured. */
  scheduledDelivery: string | null;
  /** JSON list of declared mailboxes, one list to receive and to send (`server/mail/inbox/mailboxes.ts`). NULL = none declared. */
  mailboxes: string | null;
  /** Folder every worktree is created in (`worktree-standard`, T1). NULL = `<topicsHome>/worktrees`. */
  worktreeRoot: string | null;
  /** Cap on the worktrees of one project. NULL = `DEFAULT_WORKTREE_MAX_PER_PROJECT`. */
  worktreeMaxPerProject: number | null;
  /** Free GB under which dispatch stops admitting cards. NULL = `DEFAULT_WORKTREE_DISK_FLOOR_GB`. */
  worktreeDiskFloorGb: number | null;
  /** `shared` | `per-worktree`. NULL = shared. */
  cargoTargetMode: string | null;
  /** `off` | `merged`: whether cleanup may remove worktrees made outside the root. NULL = off. */
  gcForeign: string | null;
  /** Days of silence before an unmerged branch's worktree counts as stale. NULL = the default, 7. */
  worktreeAbandonDays: number | null;
  /** `off` | `topics`: the worktree hooks in the Claude sessions Topics launches. NULL = topics. */
  claudeWorktreeHooks: string | null;
  /** Days a ghost folder moved to `{root}/.quarantine` is kept before it is deleted. NULL = the default, 7. */
  worktreeQuarantineDays: number | null;
  /** Minutes a background `run_command` may run before the wrapper stops it (a service with a listening port is exempt). NULL = the default, 10; 0 = no cap. */
  commandMaxMinutes: number | null;
  /** The IANA time zone every time of day shown to the user is written in. NULL =
   *  the device's own zone (`deviceTimeZone()`), which is the default that matters. */
  timeZone: string | null;
  productionCheckout: string | null; // folder served in production; NULL = no release after a land
  /** The limit proposed when a person sets one for a project, written in `quotaDefaultUnit`. NULL = 10. */
  quotaDefaultLimit: number | null;
  /** `pct` | `points` | `currency`. NULL = pct (a share of one account's week). */
  quotaDefaultUnit: string | null;
  /** The model every sub-agent spawned inside a board task uses instead of its
   *  agent profile's own choice (migration `app-settings-task-model`).
   *  NULL = never touched = the profile decides, unchanged. One of
   *  `SUBAGENT_MODELS` (`server/lib/subagent-launch.ts`); an explicit `model` on
   *  the spawn call still wins over this. */
  taskSubagentModel: string | null;
  /** JSON list of the names a waits line of a card description may carry
   *  (`shared/waits-on-person.ts`). NULL = none declared: the line names nobody and never counts. */
  ownerNames: string | null;
  /** JSON list of ask classes (`shared/ask-class.ts`). NULL = none: a `human_ask` needs no class.
   *  Non-empty: a `human_ask` without a valid class is refused with a 400. */
  reservedAskClasses: string | null;
  dockCount: string | null; // 'lit' (default, NULL) or 'needs-you'
  finishedSeenAfterHours: number | null; // NULL or 0 = never
  finishedSessionPhrases: string | null; // NULL = defaults, `off` = never
  /** JSON: memory history days, backup check command and max age (`server/lib/machine-health-settings.ts`). NULL = all off. */
  machineHealth: string | null;
  /** The opt-in process reaper, JSON (`lib/process-reaper.ts`). NULL = defaults = off. */
  processReaper: string | null;
}

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * Pezzi di schema che PIÙ harness di test devono creare a mano.
 *
 * Gli harness della board costruiscono un DB in memoria con una DDL scritta a
 * mano — una copia per file, una decina di copie in tutto. Finché ogni tabella
 * la toccava un test solo, la duplicazione costava poco. `task_labels`
 * (migration 100) no: `rowToTask` la legge per OGNI riga, quindi la sua assenza
 * non fa fallire il test delle etichette — fa fallire ogni test che legga un
 * task, in ogni harness, con un `no such table` a 500. La prima volta sono state
 * 194 asserzioni rosse in dieci file.
 *
 * Quindi questa tabella si dichiara QUI, una volta, e gli harness la importano.
 * La copia canonica resta la migration: questa deve restarle identica, e il test
 * accanto (`test-schema.test.ts`) lo verifica leggendo il file `.sql`.
 */

/**
 * `tasks` — la CREATE TABLE della 001 PIÙ ogni `ALTER TABLE tasks ADD COLUMN`
 * arrivato dopo, nell'ordine in cui le migration si applicano.
 *
 * Perché una sola stringa e non quattordici. La DDL di `tasks` era ricopiata a
 * mano in quattordici harness, e il guasto non si vedeva dove nasceva: il ramo
 * che aggiunge la colonna è verde da solo (aggiorna gli harness che conosce), il
 * ramo che aggiunge un harness nuovo è verde da solo (quando è nato la colonna
 * non c'era). Rosso solo alla FUSIONE, addosso a chi landa. Tre volte nella
 * notte del 12/08: `preview_retired_at` due volte, `wait_streak` una.
 *
 * L'ordine delle colonne è quello di applicazione, non alfabetico: è l'ordine
 * che ha il database vero, e un `INSERT ... VALUES` posizionale scritto contro
 * la produzione deve funzionare anche qui.
 *
 * Le FK sono verbatim, agent_profiles compresa. Con `PRAGMA foreign_keys = ON`
 * SQLite esige che la tabella-genitore ESISTA per qualsiasi DML sulla figlia,
 * anche inserendo NULL: chi accende le FK esegue anche `TASKS_FK_STUBS_DDL`.
 */
export const TASKS_TABLE_DDL = `CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  text TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo' CHECK(status IN ('backlog', 'todo', 'in_progress', 'review', 'done')),
  priority INTEGER NOT NULL DEFAULT 2 CHECK(priority BETWEEN 0 AND 4),
  kanban_order INTEGER NOT NULL DEFAULT 0,
  assigned_to TEXT,
  fingerprint TEXT,
  due_date TEXT,
  chat_id TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  assigned_agent_id TEXT REFERENCES agent_profiles(id) ON DELETE SET NULL,
  in_progress_at TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  assigned_topic_id TEXT REFERENCES topics(id),
  claude_task_id TEXT,
  dispatch_attempts INTEGER NOT NULL DEFAULT 0,
  dispatch_state TEXT,
  dispatch_error TEXT,
  parent_task_id TEXT REFERENCES tasks(id),
  output_url TEXT,
  plan_first INTEGER NOT NULL DEFAULT 0,
  agent_ms INTEGER NOT NULL DEFAULT 0,
  agent_tokens INTEGER NOT NULL DEFAULT 0,
  model TEXT,
  blocked_by_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  reuse_blocker_context INTEGER NOT NULL DEFAULT 0,
  priority_auto INTEGER NOT NULL DEFAULT 1,
  agent_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  preview_image TEXT,
  dispatch_deferred_until TEXT,
  delivery_branch TEXT,
  delivery_commit TEXT,
  landing_state TEXT,
  landing_checked_at TEXT,
  checks_state TEXT,
  checks_at TEXT,
  checks_commit TEXT,
  checks_json TEXT,
  delivered_by TEXT,
  delivered_reason TEXT,
  dispatch_weight TEXT,
  created_by_topic_id TEXT,
  plan_comment_id TEXT,
  done_actor TEXT,
  reopened_at TEXT,
  reopened_by TEXT,
  reopened_actor TEXT,
  landing_witnessed INTEGER NOT NULL DEFAULT 0,
  wait_streak INTEGER NOT NULL DEFAULT 0,
  wait_reason TEXT,
  wait_since TEXT,
  preview_retired_at TEXT,
  preview_retired_reason TEXT,
  interrupt_claimed_at TEXT,
  -- L'entita' della consegna (migration 20260816174500): NULL = non misurato,
  -- che non e' zero. Sta nello stub perche' recordDelivery la scrive sempre,
  -- quindi senza queste colonne ogni test che consegna esplode su
  -- "no such column" invece di dire cosa non va.
  -- IN FONDO, non accanto alle altre colonne delivery_*: l'ordine di questo DDL
  -- deve essere quello di APPLICAZIONE delle migration (lo verifica
  -- test-schema.test.ts), e queste tre sono le ultime arrivate. Raggrupparle per
  -- affinita' di nome le metteva a meta' tabella, cioe' in un ordine che la
  -- produzione non ha.
  -- (Niente backtick qui dentro: questo DDL vive in un template literal, e un
  -- backtick in un commento SQL apre un'interpolazione JS. Costato un giro.)
  delivery_files_changed INTEGER,
  delivery_insertions INTEGER,
  delivery_deletions INTEGER,
  -- 20260816214500: da quando la card aspetta una risposta umana.
  review_at TEXT,
  -- 20260818164410: esito sonda server-side sull'output_url (live/dead/unknown).
  url_probe_status TEXT CHECK (url_probe_status IN ('live', 'dead', 'unknown')) DEFAULT NULL,
  url_probe_checked_at TEXT DEFAULT NULL,
  -- 20260818234959: il turno tagliato da un riavvio, scritto sulla card invece
  -- che dedotto al boot dopo. La terza colonna e' il dedupe della nota che
  -- avvisa quando nessun recupero passera' mai di li'.
  interrupted_at TEXT DEFAULT NULL,
  interrupted_by TEXT DEFAULT NULL,
  interrupted_notified_at TEXT DEFAULT NULL,
  -- 20260819122701: la rivendicazione del SOLLECITO in chat (una interruzione,
  -- un sollecito). La regola sta in server/services/nudge-gate.ts; qui c'e' solo
  -- cosa il task ricorda: quando, quale testo, quante riprese.
  nudge_claimed_at TEXT,
  nudge_fingerprint TEXT,
  nudge_repeats INTEGER NOT NULL DEFAULT 0,
  -- 20260823210000: paths the retirement REJECTED, as a JSON array. Needed
  -- because the retired image stays attached to the comment the card took it
  -- from, and with no memory the startup sweep fished it straight back.
  preview_rejected TEXT,
  -- 20260827041049: where a card stands relative to the deploy PROPOSED at
  -- approve (board setting deployCommand). deploy_command_at_propose is a
  -- snapshot of the command at proposal time, not a live read of the setting:
  -- a later edit to the board's command must not change what a running deploy
  -- executes.
  deploy_state TEXT,
  deploy_command_at_propose TEXT,
  -- 20260828094441: what the agent has SPENT on this card, in USD cents. It
  -- rises with a MAX floor (raiseAgentUsage) and is not derivable from the
  -- tokens: the same million tokens is worth 12 to 49 USD depending on the model
  -- and on the cache.
  agent_cost_cents INTEGER NOT NULL DEFAULT 0,
  -- 20260903092935: files changed in the worktree and NEVER committed, counted
  -- when the delivery happens. The three delivery_* numbers above count commits
  -- only, so a turn that ended before committing left them at zero and the card
  -- read as "nothing was produced". NULL = never measured, 0 = measured clean.
  delivery_uncommitted_files INTEGER,
  -- 20260906115130: WHERE the card runs. NULL = this machine, which is every
  -- card written before the column existed. A non-null id names a paired node
  -- and the dispatcher mirrors the card onto it (KANBAN-76).
  machine_id TEXT REFERENCES machines(id) ON DELETE SET NULL,
  -- 20260909090000: the automatic effort paired with the concrete task model.
  -- It survives a fresh requeue after the agent topic has been released.
  model_effort TEXT,
  -- 20260912115225: immutable delegated-start authorization and initiator.
  delegated_start_capability_id TEXT,
  run_initiator_person_id TEXT,
  run_initiator_device_id TEXT,
  -- 20260922180000: AICTRL-01 routing switch. NULL = never set explicitly.
  topics_routing INTEGER CHECK (topics_routing IN (0, 1)),
  -- 20261028163640: who opened the card (human | agent:<name> | cron:<name>) and
  -- when the coordinator was last told it sits in backlog with no owner.
  created_by TEXT,
  unowned_alerted_at TEXT,
  -- 20261030225403: the workflow column the card sits in (NULL = the default
  -- column of its status), the question a delivery carries for the person, and
  -- when the coordinator was last reminded of a card left in AI review.
  -- 20261030181324: overflow dispatch. The card's "this Mac only" mark, and
  -- when the dispatcher moved it off this machine.
  stay_local INTEGER NOT NULL DEFAULT 0,
  overflowed_at TEXT,
  -- 20261030181324: on a node's mirror card, the branch its worktree starts from.
  base_branch TEXT,
  -- Same migration: an origin card's delivery branch, kept when it went back to the queue.
  prior_branch TEXT,
  -- Same migration: the uncommitted files the card had when it went back to the queue.
  prior_uncommitted_files INTEGER,
  stage TEXT,
  human_ask TEXT,
  ai_review_reminded_at TEXT,
  -- 20261103130000: channel, display-only origin chat, acceptance bar, contract marker.
  created_source TEXT,
  origin_topic_id TEXT,
  bar TEXT,
  created_missing TEXT,
  -- 20261110140000: when the dispatcher's "this Mac only" pin expires.
  stay_local_until TEXT,
  wait_source TEXT,
  auto_requeues INTEGER NOT NULL DEFAULT 0,
  -- 20261110192117: the node an empty run came back from, skipped by the overflow until then.
  overflow_skip_machine TEXT,
  overflow_skip_until TEXT,
  -- 20261111043101: the scheduled run outside Topics that does this card's work.
  scheduled_at TEXT,
  scheduled_by TEXT,
  -- 20261111174458: consecutive bounces off the visibile-no-preview gate.
  visible_preview_bounces INTEGER NOT NULL DEFAULT 0,
  prior_commit TEXT,
  same_tip_bounces INTEGER NOT NULL DEFAULT 0,
  -- 20261113140000: the run this card last created on a paired node.
  node_run_id TEXT,
  -- 20261113150000: all the delivery branches the card left behind, space separated.
  past_delivery_branches TEXT,
  -- 20261114010000: who decided the work goes to main ('human' | 'auto'), kept across a bounce.
  land_intent TEXT CHECK (land_intent IN ('human', 'auto')),
  land_intent_at TEXT,
  land_intent_commit TEXT,
  -- 20261115120000: the Jarvis channel chat the work is followed in (display only).
  channel_topic_id TEXT,
  -- 20261115220000: 1 while that run is still open on the node.
  node_run_open INTEGER NOT NULL DEFAULT 0,
  -- 20261116120000: the landed card whose CI is still to be read (JSON), NULL = nothing to measure.
  ci_after TEXT,
  -- 20261120100000: the plain-words summary of a card in Review and its key.
  for_you TEXT,
  for_you_key TEXT,
  -- 20261128090000: the review sweep's measure count, per delivered commit.
  remeasure_commit TEXT,
  remeasure_tries INTEGER NOT NULL DEFAULT 0,
  remeasure_at INTEGER NOT NULL DEFAULT 0,
  -- 20261128110000: card snooze. The backlog card's own wake instant.
  wake_at TEXT DEFAULT NULL,
  -- 20261129050000: the zero-job CI reruns asked for the delivered commit.
  ci_rerun_commit TEXT,
  ci_rerun_tries INTEGER NOT NULL DEFAULT 0,
  ci_rerun_at INTEGER NOT NULL DEFAULT 0,
  -- 20261129120000: when the brief of that run was cut.
  node_run_briefed_at TEXT,
  human_ask_class TEXT,
  ai_review_person_commit TEXT,
  -- 20261204152558: what the card needs from the machine that runs it (MACHINE-20), NULL = undeclared.
  requires TEXT,
  -- 20261214010000: 'agent' when the server proved an agent wrote the human_ask, NULL otherwise.
  human_ask_by TEXT,
  -- 20261215223600: the card's own chat, stable across runs (KANBAN-150), NULL = none yet.
  topic_id TEXT,
  -- 20261218183542: the registry agent a card runs as (NULL = an ordinary board card).
  agent_id TEXT,
  -- 20261223174736: the work clock and the estimate the card left with.
  work_since TEXT,
  work_held_at TEXT,
  work_hold_reason TEXT CHECK (work_hold_reason IN ('question', 'permission', 'load')),
  estimate_first_ms INTEGER,
  estimate_revise_at_ms INTEGER,
  estimate_revised_ms INTEGER,
  -- 20261224040000: the card's approval choice (rebuilt to take 'ai_ask', so it moved to the end).
  auto_merge_intent TEXT NOT NULL DEFAULT 'board' CHECK (auto_merge_intent IN ('board', 'yes', 'no', 'ai_ask')),
  -- 20261224131445: the ceiling of the wait before review of a node delivery.
  review_wait_key TEXT,
  review_wait_until TEXT,
  -- 20261230041009: 1 = approved as superseded with its origin branches kept.
  keep_remote_branch INTEGER NOT NULL DEFAULT 0
)`;

/** `task_work_marks`, verbatim from its migration: every turn a harness runs writes here. */
export const TASK_WORK_MARKS_DDL = `CREATE TABLE IF NOT EXISTS task_work_marks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('estimate', 'revision', 'hold', 'resume')),
  worked_ms INTEGER NOT NULL,
  estimate_ms INTEGER,
  reason TEXT NOT NULL
)`;

/**
 * What a test that reads cards creates: the table and the marks of its work
 * clock. Every read of a card asks for its marks, so a harness with the table
 * alone answers 500 on all of them (947 red tests in one round, 2026-12-25).
 */
export const TASKS_DDL = `${TASKS_TABLE_DDL};
${TASK_WORK_MARKS_DDL}`;

/**
 * `agent_spend` — the DATED ledger of agent spend (migration 20260828094441).
 *
 * It lives here and not in one harness because `raiseAgentUsage` writes into it
 * at every booking: without the table it is not the spend test that fails, it is
 * every test that runs a turn. The cumulative column on the card answers "what
 * did this card cost"; these rows answer "how much was spent in the last 24
 * hours", which a cumulative number cannot give.
 */
export const AGENT_SPEND_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS agent_spend (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  at TEXT NOT NULL,
  cents INTEGER NOT NULL,
  unpriced_cost_tokens INTEGER NOT NULL DEFAULT 0
)`;

/**
 * `terminal_sessions` — la 008 più le colonne aggiunte dopo (028
 * `parent_session_key`, 029 `status`, 066 `name_source`), ridotta a ciò che il
 * codice dei task le chiede.
 *
 * NON è più una tabella «di terminale» soltanto: il censimento degli agenti
 * (`agent-census.ts`) la legge dentro il CLAIM, perché le sessioni figlie di un
 * coordinatore contano nel tetto di concorrenza. Da lì in poi un harness della
 * board senza questa tabella non fa fallire un test di sub-agenti: fa fallire
 * ogni `claim` con un `no such table`, cioè cento asserzioni in una decina di
 * file. È lo stesso guasto di `task_labels`, e per la stessa ragione la
 * dichiarazione sta qui invece che ricopiata in ogni harness.
 */
export const TERMINAL_SESSIONS_DDL = `CREATE TABLE IF NOT EXISTS terminal_sessions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  command TEXT,
  type TEXT NOT NULL DEFAULT 'shell',
  topic_id TEXT,
  cols INTEGER NOT NULL DEFAULT 120,
  rows INTEGER NOT NULL DEFAULT 30,
  skip_permissions INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  claude_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  parent_session_key TEXT,
  name_source TEXT NOT NULL DEFAULT 'default'
)`;

/**
 * Le tabelle-genitore citate dalle FK di `TASKS_DDL`, ridotte alla chiave, PIÙ
 * `terminal_sessions` — che non è una FK ma una lettura del claim, e la sua
 * assenza si manifesta esattamente come quella di un genitore mancante.
 *
 * Serve SOLO agli harness che accendono `PRAGMA foreign_keys = ON`: lì un
 * genitore assente non è un vincolo che non si applica, è un `no such table:
 * main.agent_profiles` su OGNI insert, anche con la colonna a NULL. È
 * `IF NOT EXISTS`, quindi si esegue dopo la `topics` vera dell'harness senza
 * sovrascriverla (e senza obbligare chi non ce l'ha a inventarsela).
 */
/**
 * `app_settings` — le preferenze di MACCHINA, una riga sola.
 *
 * Sta fra gli stub e non fra le tabelle vere perche' qui serve solo che esista:
 * dal 2026-08-16 ci vive `auto_dispatch`, l'interruttore globale che prima
 * stava sulla riga riservata '*' di `board_settings` (migration
 * 20260816112635). `readGlobalDispatch` la interroga a ogni lettura delle
 * impostazioni di board, quindi senza questa riga non falliva un test: ne
 * fallivano centocinquanta, tutti con «no such table».
 *
 * La riga viene anche INSERITA: una tabella vuota fa leggere «spento» invece
 * dello stato vero, ed e' una differenza che si nota solo in un test su cento.
 */
export const APP_SETTINGS_DDL = `CREATE TABLE IF NOT EXISTS app_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auto_dispatch INTEGER,
  profile_publish_cost INTEGER NOT NULL DEFAULT 0,
  first_run_done_at TEXT,
  security_alerts_project_id TEXT,
  topics_check_json TEXT,
  worktree_root TEXT,
  worktree_max_per_project INTEGER,
  worktree_disk_floor_gb INTEGER,
  cargo_target_mode TEXT,
  gc_foreign TEXT,
  worktree_gc_mode TEXT,
  worktree_abandon_days INTEGER,
  claude_worktree_hooks TEXT,
  worktree_quarantine_days INTEGER,
  command_max_minutes INTEGER,
  time_zone TEXT,
  task_subagent_model TEXT,
  owner_names_json TEXT,
  reserved_ask_classes_json TEXT,
  dock_count TEXT,
  finished_seen_after_hours INTEGER,
  production_checkout TEXT,
  finished_session_phrases TEXT,
  relayed_turn_openings TEXT,
  decision_markers TEXT,
  heat_control_enabled INTEGER,
  machine_health_json TEXT,
  process_reaper_json TEXT,
  agent_deletable_folders TEXT,
  mem_gate_compressor_pct INTEGER,
  mem_gate_pressure_level INTEGER,
  mem_gate_free_mb INTEGER,
  mem_gate_swap_growth_mb INTEGER,
  mem_gate_swap_growth_min INTEGER
);
INSERT OR IGNORE INTO app_settings (id, auto_dispatch) VALUES (1, 0);`;

/** The scheduled review's judgment ledger, read from its migration so the bench cannot drift. */
const SCHEDULED_REVIEW_JUDGMENTS_DDL = readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", "20261129180000-scheduled-review-judgments.sql"), "utf8");

export const TASKS_FK_STUBS_DDL = `CREATE TABLE IF NOT EXISTS agent_profiles (id TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS topics (id TEXT PRIMARY KEY, name TEXT, icon TEXT);
CREATE TABLE IF NOT EXISTS machines (id TEXT PRIMARY KEY, base_url TEXT, slots INTEGER);
${APP_SETTINGS_DDL}
${TERMINAL_SESSIONS_DDL};
${AGENT_SPEND_SCHEMA_SQL};
${SCHEDULED_REVIEW_JUDGMENTS_DDL}`;

/** `task_labels` — identica alla 097, meno i commenti. */
export const TASK_LABELS_DDL = `CREATE TABLE IF NOT EXISTS task_labels (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'human' CHECK(source IN ('derived', 'human', 'agent')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, label)
)`;

/**
 * `people` and `installation_owners` (migration 084). Every archive reads the
 * owner's name and words (`owner-request.ts`): a harness that archives without
 * these two tables fails the archive instead of testing it.
 */
export const OWNERS_DDL = `CREATE TABLE IF NOT EXISTS people (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS installation_owners (
  person_id TEXT PRIMARY KEY REFERENCES people(id) ON DELETE RESTRICT,
  added_at INTEGER NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1))
);`;

/**
 * `resend_counts`: the resume sweep reads and writes it for every chat it
 * judges (`lib/resend-count.ts`), so every harness that runs the sweep on a
 * `messages` table of its own needs it as well. Read from the migration file
 * itself: there is no copy to drift.
 */
export const RESEND_COUNTS_DDL = readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", "20260928170113-resend-counts.sql"), "utf8");

/** The channels of a project and the refused proposals: `project-store.ts` reads the first for every project. */
export const PROJECT_LINKS_DDL = readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", "20261223183945-project-channels.sql"), "utf8").match(/CREATE TABLE[^;]+;/g)!.join("\n");

/**
 * LE MIGRATION ARRIVATE DOPO, senza doverle rincorrere a mano.
 *
 * Diversi harness costruiscono lo schema applicando un ELENCO di file di
 * migration che si ferma a una certa data (le rotte dell'identita' si fermano
 * alla 084). Ogni colonna aggiunta dopo a una di quelle tabelle diventa
 * invisibile li' dentro: la rotta la seleziona, SQLite non la conosce, la query
 * esplode e il `catch` della rotta risponde con un `null`. A schermo non si vede
 * un errore: si vede sparire il dato.
 *
 * Misurato il 18/08/2026: `20260818151850-org-logo-url.sql` aggiunge
 * `orgs.logo_url`, `/api/auth/me` comincia a leggerlo, e QUATTRO casi in due
 * file diventano rossi dicendo `null is not an object` — cioe' nominando il
 * sintomo e non la causa. Aggiungere il nome all'elenco a mano vorrebbe dire
 * ripagare lo stesso pomeriggio alla prossima colonna.
 *
 * Quindi non si elencano: si CERCANO. Solo le `ALTER TABLE` sulle tabelle che
 * l'harness usa davvero — nient'altro entra, cosi' una migration che dipende da
 * tabelle li' assenti non puo' rompere il banco.
 */
export function alterMigrationsAfter(dopo: string, tabelle: string[], radice: string): string[] {
  const dir = join(radice, "runtime", "db", "migrations");
  const soloAlter = new RegExp(`ALTER\\s+TABLE\\s+(${tabelle.join("|")})\\b`, "i");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && f > dopo)
    .sort()
    .filter((f) => soloAlter.test(readFileSync(join(dir, f), "utf8")));
}

/**
 * The Plan tables (migration 20261107200000), read from the migration file
 * itself so the test bench and production cannot drift.
 */
export const PLAN_HIERARCHY_DDL = ["20261107200000-plan-hierarchy.sql", "20261224151301-plan-big-cards.sql", "20261227010000-plan-version-state.sql", "20261229090000-plan-version-comments.sql"]
  .map((file) => readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", file), "utf8")).join("\n");
/** The Plan and the placement triage, whose triggers need the full `tasks` table. */
export const PLAN_TRIAGE_DDL = `${PLAN_HIERARCHY_DDL}
${["20261114120000-board-workflow-rules.sql", "20261226160000-task-blockers.sql", "20261227020000-task-triage.sql", "20261228000000-triage-life-signs.sql"]
  .map((f) => readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", f), "utf8")).join("\n")}`;

/** Who reported each fault card: every automated PATCH reads it. */
export const FAULT_REPORTERS_DDL = readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", "20261226090000-task-fault-reporters.sql"), "utf8");

/** The tables of "who does each step" (the migration's CREATE statements: the rest of it rebuilds a column). */
export const STEP_OWNERS_DDL = readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", "20261224040000-card-step-owners.sql"), "utf8")
  .replace(/^--.*$/gm, "")
  .split(";")
  .filter((statement) => /^\s*CREATE /.test(statement))
  .join(";");

/** `open_questions` as its migrations make it: read from them, never copied. */
export const OPEN_QUESTIONS_DDL = readdirSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations"))
  .filter((file) => file.includes("-open-questions"))
  .sort()
  .map((file) => readFileSync(join(import.meta.dir, "..", "..", "runtime", "db", "migrations", file), "utf8"))
  .join("\n");

/** For a harness with chats and no board: the columns a question reads of the card that asked it. */
export const NO_CARDS_DDL = "CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT, updated_at TEXT)";

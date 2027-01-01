CREATE TABLE devices (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER,
  first_ip      TEXT,
  revoked_at    INTEGER
, role TEXT NOT NULL DEFAULT 'owner', person_id TEXT REFERENCES people(id), user_agent TEXT, access TEXT NOT NULL DEFAULT 'full');

CREATE TABLE people (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  email        TEXT,
  created_at   INTEGER NOT NULL,
  revoked_at   INTEGER,
  origin       TEXT NOT NULL DEFAULT 'local' CHECK (origin IN ('local','cloud')),
  remote_id    TEXT,
  rev          INTEGER NOT NULL DEFAULT 0,
  updated_at   INTEGER NOT NULL,
  synced_at    INTEGER
, github_login TEXT, show_profile INTEGER NOT NULL DEFAULT 1, show_stats INTEGER NOT NULL DEFAULT 1, show_email INTEGER NOT NULL DEFAULT 0, show_followers INTEGER NOT NULL DEFAULT 1, show_presence INTEGER NOT NULL DEFAULT 1);

CREATE TABLE installation_owners (
  person_id  TEXT PRIMARY KEY REFERENCES people(id) ON DELETE RESTRICT,
  added_at   INTEGER NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1))
);

CREATE TABLE orgs (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  origin     TEXT NOT NULL DEFAULT 'local' CHECK (origin IN ('local','cloud')),
  remote_id  TEXT,
  rev        INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  synced_at  INTEGER
, logo_url TEXT);

CREATE TABLE org_members (
  org_id     TEXT NOT NULL REFERENCES orgs(id)   ON DELETE RESTRICT,
  person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  role             TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
  joined_at        INTEGER NOT NULL,
  revoked_at       INTEGER,
  local_blocked_at INTEGER,
  rev              INTEGER NOT NULL DEFAULT 0,
  updated_at       INTEGER NOT NULL,
  PRIMARY KEY (org_id, person_id)
);

CREATE TABLE principals_rev (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  rev       INTEGER NOT NULL
);

CREATE TABLE screen_devices (
  device_id  TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE TABLE node_devices (
  device_id  TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  machine_id TEXT,
  created_at INTEGER NOT NULL,
  origin     TEXT NOT NULL DEFAULT 'paired' CHECK (origin IN ('paired', 'migrated', 'learned'))
);

CREATE TABLE delegated_node_authorizations (
  id TEXT PRIMARY KEY,
  capability_id TEXT NOT NULL UNIQUE,
  credential_hash TEXT NOT NULL UNIQUE,
  subject_person_id TEXT,
  subject_device_id TEXT NOT NULL,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  repository_key TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  max_duration_minutes INTEGER NOT NULL CHECK (max_duration_minutes BETWEEN 1 AND 1440),
  max_attempts INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts = 1),
  fanout INTEGER NOT NULL DEFAULT 1 CHECK (fanout = 1),
  authorized_by_person_id TEXT NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  authorized_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  revoked_by_person_id TEXT REFERENCES people(id) ON DELETE SET NULL
);

CREATE TABLE "grants" (
  id TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('device', 'person', 'org')),
  subject_id TEXT NOT NULL,
  resource_type TEXT NOT NULL CHECK (resource_type IN ('task', 'topic', 'project')),
  resource_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('read', 'comment', 'edit', 'deny')),
  granted_at INTEGER NOT NULL,
  granted_by_person_id TEXT REFERENCES people(id) ON DELETE SET NULL,
  via_type TEXT,
  via_id TEXT,
  UNIQUE (subject_type, subject_id, resource_type, resource_id)
);

CREATE TABLE tasks (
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
  updated_at TEXT NOT NULL
, assigned_agent_id TEXT REFERENCES agent_profiles(id) ON DELETE SET NULL, in_progress_at TEXT, archived INTEGER NOT NULL DEFAULT 0, assigned_topic_id TEXT REFERENCES topics(id), claude_task_id TEXT, dispatch_attempts INTEGER NOT NULL DEFAULT 0, dispatch_state TEXT, dispatch_error TEXT, parent_task_id TEXT REFERENCES tasks(id), output_url TEXT, plan_first INTEGER NOT NULL DEFAULT 0, agent_ms INTEGER NOT NULL DEFAULT 0, agent_tokens INTEGER NOT NULL DEFAULT 0, model TEXT, blocked_by_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL, reuse_blocker_context INTEGER NOT NULL DEFAULT 0, priority_auto INTEGER NOT NULL DEFAULT 1, agent_cache_read_tokens INTEGER NOT NULL DEFAULT 0, preview_image TEXT, dispatch_deferred_until TEXT, delivery_branch TEXT, delivery_commit TEXT, landing_state TEXT, landing_checked_at TEXT, checks_state TEXT, checks_at TEXT, checks_commit TEXT, checks_json TEXT, delivered_by TEXT, delivered_reason TEXT, dispatch_weight TEXT, created_by_topic_id TEXT, plan_comment_id TEXT, done_actor TEXT, reopened_at TEXT, reopened_by TEXT, reopened_actor TEXT, landing_witnessed INTEGER NOT NULL DEFAULT 0, wait_streak INTEGER NOT NULL DEFAULT 0, wait_reason TEXT, wait_since TEXT, preview_retired_at TEXT, preview_retired_reason TEXT, interrupt_claimed_at TEXT, delivery_files_changed INTEGER, delivery_insertions INTEGER, delivery_deletions INTEGER, review_at TEXT, url_probe_status TEXT
  CHECK (url_probe_status IN ('live', 'dead', 'unknown'))
  DEFAULT NULL, url_probe_checked_at TEXT DEFAULT NULL, interrupted_at TEXT DEFAULT NULL, interrupted_by TEXT DEFAULT NULL, interrupted_notified_at TEXT DEFAULT NULL, nudge_claimed_at TEXT, nudge_fingerprint TEXT, nudge_repeats INTEGER NOT NULL DEFAULT 0, preview_rejected TEXT, deploy_state TEXT, deploy_command_at_propose TEXT, agent_cost_cents INTEGER NOT NULL DEFAULT 0, delivery_uncommitted_files INTEGER, machine_id TEXT
  REFERENCES machines(id) ON DELETE SET NULL, model_effort TEXT, delegated_start_capability_id TEXT, run_initiator_person_id TEXT, run_initiator_device_id TEXT, topics_routing INTEGER CHECK (topics_routing IN (0, 1)), created_by TEXT, unowned_alerted_at TEXT, stay_local INTEGER NOT NULL DEFAULT 0, overflowed_at TEXT, base_branch TEXT, prior_branch TEXT, prior_uncommitted_files INTEGER, stage TEXT, human_ask TEXT, ai_review_reminded_at TEXT, created_source TEXT, origin_topic_id TEXT, bar TEXT, created_missing TEXT, stay_local_until TEXT, wait_source TEXT, auto_requeues INTEGER NOT NULL DEFAULT 0, overflow_skip_machine TEXT, overflow_skip_until TEXT, scheduled_at TEXT, scheduled_by TEXT, visible_preview_bounces INTEGER NOT NULL DEFAULT 0, prior_commit TEXT, same_tip_bounces INTEGER NOT NULL DEFAULT 0, node_run_id TEXT, past_delivery_branches TEXT, land_intent TEXT CHECK (land_intent IN ('human', 'auto')), land_intent_at TEXT, land_intent_commit TEXT, channel_topic_id TEXT, node_run_open INTEGER NOT NULL DEFAULT 0, ci_after TEXT, for_you TEXT, for_you_key TEXT, remeasure_commit TEXT, remeasure_tries INTEGER NOT NULL DEFAULT 0, remeasure_at INTEGER NOT NULL DEFAULT 0, wake_at TEXT DEFAULT NULL, ci_rerun_commit TEXT, ci_rerun_tries INTEGER NOT NULL DEFAULT 0, ci_rerun_at INTEGER NOT NULL DEFAULT 0, node_run_briefed_at TEXT, human_ask_class TEXT, ai_review_person_commit TEXT, requires TEXT, human_ask_by TEXT, topic_id TEXT, agent_id TEXT, work_since TEXT, work_held_at TEXT, work_hold_reason TEXT CHECK (work_hold_reason IN ('question', 'permission', 'load')), estimate_first_ms INTEGER, estimate_revise_at_ms INTEGER, estimate_revised_ms INTEGER, auto_merge_intent TEXT NOT NULL DEFAULT 'board' CHECK (auto_merge_intent IN ('board', 'yes', 'no', 'ai_ask')), review_wait_key TEXT, review_wait_until TEXT, keep_remote_branch INTEGER NOT NULL DEFAULT 0);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  path TEXT NOT NULL,
  color TEXT,
  icon TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
, org_id TEXT REFERENCES orgs(id), owner_person_id TEXT REFERENCES people(id), incognito INTEGER NOT NULL DEFAULT 0 CHECK (incognito IN (0, 1)), parent_id TEXT REFERENCES projects(id), merge_mode TEXT NOT NULL DEFAULT 'accorpa' CHECK (merge_mode IN ('accorpa', 'separa')), publish_mode TEXT NOT NULL DEFAULT 'github', session_default_provider TEXT, session_default_model TEXT, session_default_effort TEXT, session_default_fast INTEGER, session_default_subagent_model TEXT, channel_chat TEXT, permission_policy TEXT, permission_rules TEXT, listed INTEGER NOT NULL DEFAULT 0);

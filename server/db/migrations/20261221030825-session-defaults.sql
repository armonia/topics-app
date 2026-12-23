-- session_defaults: the default profile a new chat starts from (main engine,
-- model, effort, Fast, sub-agent model). Global in app_settings, override per
-- project. Every column is nullable: NULL = this layer says nothing and the
-- next one decides (project, then global, then the provider's own default).
-- The global sub-agent model is the existing task_subagent_model column.
ALTER TABLE app_settings ADD COLUMN session_default_provider TEXT;
ALTER TABLE app_settings ADD COLUMN session_default_model TEXT;
ALTER TABLE app_settings ADD COLUMN session_default_effort TEXT;
ALTER TABLE app_settings ADD COLUMN session_default_fast INTEGER;
ALTER TABLE projects ADD COLUMN session_default_provider TEXT;
ALTER TABLE projects ADD COLUMN session_default_model TEXT;
ALTER TABLE projects ADD COLUMN session_default_effort TEXT;
ALTER TABLE projects ADD COLUMN session_default_fast INTEGER;
ALTER TABLE projects ADD COLUMN session_default_subagent_model TEXT;

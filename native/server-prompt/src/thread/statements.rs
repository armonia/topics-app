//! The statements of `server/app-context/app-statements.ts`, byte for byte.

use topics_server_core::rusqlite::{self, Connection};

/// The `messages` columns without `blocks` and `tool_calls`: the lean read.
pub const LEAN_MESSAGE_COLUMNS: &str = r#"id, session_key, role, content, thinking, media, partial, streamed_at,
              plan_status, timestamp, sort_order, parent_id, branch_index, latency_ms,
              usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens,
              cache_creation_tokens, cache_creation_1h_tokens, model, author_person_id,
              author_device_id, end_reason, client_message_id"#;

/// `{columns}` is [`topic_scan_columns`].
pub const GET_ALL_TOPICS: &str = r#"SELECT {columns} FROM topics WHERE 1=1"#;
/// `{columns}` is [`topic_scan_columns`].
pub const GET_LIVE_TOPICS: &str = r#"SELECT {columns} FROM topics WHERE archived = 0"#;
/// `{columns}` is [`topic_scan_columns`].
pub const GET_ARCHIVED_TOPICS: &str = r#"SELECT {columns} FROM topics WHERE archived = 1"#;
/// `{columns}` is [`topic_list_columns`].
pub const GET_LIVE_TOPIC_LIST: &str = r#"SELECT {columns} FROM topics WHERE archived = 0"#;
/// `{columns}` is [`topic_list_columns`].
pub const GET_ARCHIVED_TOPIC_LIST: &str = r#"SELECT {columns} FROM topics WHERE archived = 1"#;
pub const COUNT_TOPICS: &str = r#"SELECT COUNT(*) AS n FROM topics"#;
pub const GET_TOPIC_IDS_BY_PROJECT_PATH: &str = r#"SELECT id FROM topics WHERE project_path = ?"#;
pub const GET_TOPIC_SYSTEM_PROMPT: &str = r#"SELECT system_prompt FROM topics WHERE id = ?"#;
pub const GET_TOPIC_BY_ID: &str = r#"SELECT * FROM topics WHERE id = ?"#;
pub const GET_TOPIC_LINKS: &str = r#"SELECT target_id FROM topic_links WHERE source_id = ?"#;
pub const GET_TOPIC_CONTEXT_FILES: &str = r#"SELECT file_path FROM topic_context_files WHERE topic_id = ?"#;
pub const GET_TOPIC_PINNED_MESSAGES: &str = r#"SELECT message_id FROM topic_pinned_messages WHERE topic_id = ?"#;
pub const GET_TOPIC_DISABLED_SOURCES: &str = r#"SELECT source_id FROM topic_disabled_sources WHERE topic_id = ?"#;
pub const GET_ALL_TOPIC_LINKS: &str = r#"SELECT source_id, target_id FROM topic_links"#;
pub const GET_ALL_TOPIC_CONTEXT_FILES: &str = r#"SELECT topic_id, file_path FROM topic_context_files"#;
pub const GET_ALL_TOPIC_PINNED_MESSAGES: &str = r#"SELECT topic_id, message_id FROM topic_pinned_messages"#;
pub const GET_ALL_TOPIC_DISABLED_SOURCES: &str = r#"SELECT topic_id, source_id FROM topic_disabled_sources"#;
pub const GET_HALF_TOPIC_LINKS: &str = r#"SELECT source_id, target_id FROM topic_links WHERE source_id IN (SELECT id FROM topics WHERE archived = ?)"#;
pub const GET_HALF_TOPIC_CONTEXT_FILES: &str = r#"SELECT topic_id, file_path FROM topic_context_files WHERE topic_id IN (SELECT id FROM topics WHERE archived = ?)"#;
pub const GET_HALF_TOPIC_PINNED_MESSAGES: &str = r#"SELECT topic_id, message_id FROM topic_pinned_messages WHERE topic_id IN (SELECT id FROM topics WHERE archived = ?)"#;
pub const GET_HALF_TOPIC_DISABLED_SOURCES: &str = r#"SELECT topic_id, source_id FROM topic_disabled_sources WHERE topic_id IN (SELECT id FROM topics WHERE archived = ?)"#;
pub const GET_ALL_CHAT_FORKS: &str = r#"SELECT f.session_key, f.parent_name, f.fork_point_message_id, p.id AS parent_id FROM chat_forks f LEFT JOIN topics p ON p.id = f.parent_topic_id"#;
pub const GET_HALF_CHAT_FORKS: &str = r#"SELECT f.session_key, f.parent_name, f.fork_point_message_id, p.id AS parent_id FROM chat_forks f LEFT JOIN topics p ON p.id = f.parent_topic_id WHERE f.session_key IN (SELECT session_key FROM topics WHERE archived = ?)"#;
pub const GET_CHAT_FORK: &str = r#"SELECT f.session_key, f.parent_name, f.fork_point_message_id, p.id AS parent_id FROM chat_forks f LEFT JOIN topics p ON p.id = f.parent_topic_id WHERE f.session_key = ?"#;
pub const INSERT_TOPIC: &str = r#"
      INSERT INTO topics (id, name, name_source, name_rounds, slug, parent_id, session_key, color, icon, system_prompt, project_path, sort_order, autonomy_level, permission_policy, provider, model, topics_routing, effort, fast_mode, muted, worktree_id, initial_message, standalone, listed, mcp_policy, browser_state, archived, created_at, updated_at)
      VALUES ($id, $name, $name_source, $name_rounds, $slug, $parent_id, $session_key, $color, $icon, $system_prompt, $project_path, $sort_order, $autonomy_level, $permission_policy, $provider, $model, $topics_routing, $effort, $fast_mode, $muted, $worktree_id, $initial_message, $standalone, $listed, $mcp_policy, $browser_state, $archived, $created_at, $updated_at)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        name_source = excluded.name_source,
        name_rounds = excluded.name_rounds,
        slug = excluded.slug,
        parent_id = excluded.parent_id,
        session_key = excluded.session_key,
        color = excluded.color,
        icon = excluded.icon,
        system_prompt = excluded.system_prompt,
        project_path = excluded.project_path,
        sort_order = excluded.sort_order,
        autonomy_level = excluded.autonomy_level,
        permission_policy = excluded.permission_policy,
        provider = excluded.provider,
        model = excluded.model,
        topics_routing = excluded.topics_routing,
        effort = excluded.effort,
        fast_mode = excluded.fast_mode,
        muted = excluded.muted,
        worktree_id = excluded.worktree_id,
        initial_message = excluded.initial_message,
        standalone = excluded.standalone,
        listed = excluded.listed,
        mcp_policy = excluded.mcp_policy,
        browser_state = excluded.browser_state,
        archived = excluded.archived,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    "#;
pub const DELETE_TOPIC_LINKS: &str = r#"DELETE FROM topic_links WHERE source_id = ?"#;
pub const INSERT_TOPIC_LINK: &str = r#"INSERT OR IGNORE INTO topic_links (source_id, target_id) VALUES (?, ?)"#;
pub const DELETE_TOPIC_CONTEXT_FILES: &str = r#"DELETE FROM topic_context_files WHERE topic_id = ?"#;
pub const INSERT_TOPIC_CONTEXT_FILE: &str = r#"INSERT OR IGNORE INTO topic_context_files (topic_id, file_path) VALUES (?, ?)"#;
pub const DELETE_TOPIC_PINNED_MESSAGES: &str = r#"DELETE FROM topic_pinned_messages WHERE topic_id = ?"#;
pub const INSERT_TOPIC_PINNED_MESSAGE: &str = r#"INSERT OR IGNORE INTO topic_pinned_messages (topic_id, message_id) VALUES (?, ?)"#;
pub const DELETE_TOPIC_DISABLED_SOURCES: &str = r#"DELETE FROM topic_disabled_sources WHERE topic_id = ?"#;
pub const INSERT_TOPIC_DISABLED_SOURCE: &str = r#"INSERT OR IGNORE INTO topic_disabled_sources (topic_id, source_id) VALUES (?, ?)"#;
pub const GET_ALL_UNREAD: &str = r#"SELECT topic_id, last_read_at, unread_count FROM unread"#;
pub const GET_UNREAD_ONE: &str = r#"SELECT unread_count FROM unread WHERE topic_id = ?"#;
pub const UPSERT_UNREAD: &str = r#"INSERT OR REPLACE INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, ?)"#;
pub const DELETE_UNREAD: &str = r#"DELETE FROM unread WHERE topic_id = ?"#;
pub const BUMP_UNREAD: &str = r#"INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, 1)
      ON CONFLICT(topic_id) DO UPDATE SET unread_count = unread_count + 1 RETURNING unread_count"#;
pub const SET_UNREAD_ENTRY: &str = r#"INSERT INTO unread (topic_id, last_read_at, unread_count) VALUES (?, ?, ?)
      ON CONFLICT(topic_id) DO UPDATE SET last_read_at = excluded.last_read_at, unread_count = excluded.unread_count"#;
pub const GET_MESSAGES: &str = r#"SELECT * FROM messages WHERE session_key = ? ORDER BY sort_order ASC"#;
pub const GET_MESSAGES_LEAN: &str = r#"SELECT id, session_key, role, content, thinking, media, partial, streamed_at,
              plan_status, timestamp, sort_order, parent_id, branch_index, latency_ms,
              usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens,
              cache_creation_tokens, cache_creation_1h_tokens, model, author_person_id,
              author_device_id, end_reason, client_message_id
       FROM messages WHERE session_key = ? ORDER BY sort_order ASC"#;
pub const GET_MESSAGE_SKELETON: &str = r#"SELECT id, parent_id, branch_index, partial FROM messages WHERE session_key = ? ORDER BY sort_order ASC"#;
pub const GET_MESSAGE_SKELETON_WITH_ROLE: &str = r#"SELECT id, parent_id, branch_index, partial, role FROM messages WHERE session_key = ? ORDER BY sort_order ASC"#;
pub const GET_CONTEXT_ENVELOPE_IDS: &str = r#"SELECT id FROM messages WHERE session_key = ?1 AND role = 'user'
         AND EXISTS (SELECT 1 FROM json_each(?2) p WHERE substr(content, 1, length(p.value)) = p.value)"#;
pub const GET_PARTIAL_CONTENTS: &str = r#"SELECT id, content FROM messages WHERE session_key = ? AND partial = 1"#;
pub const GET_LAST_ANSWER: &str = r#"SELECT * FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1"#;
pub const GET_LAST_MESSAGE: &str = r#"SELECT * FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1"#;
pub const GET_TURN_ROW: &str = r#"SELECT * FROM messages WHERE session_key = $sk AND role = 'assistant'
         AND (partial = 1 OR (end_reason IS NOT NULL AND (end_reason <> 'done' OR latency_ms IS NOT NULL)))
         AND sort_order > COALESCE((SELECT MAX(sort_order) FROM messages WHERE session_key = $sk AND role = 'user' AND NOT (role = 'user' AND typeof(blocks) = 'text' AND blocks LIKE '%"kind":"steered"%')), -1)
       ORDER BY sort_order DESC LIMIT 1"#;
pub const GET_LAST_MESSAGE_FOR_TOOL_UPDATE: &str = r#"SELECT id, session_key, role, content, thinking, tool_calls, media, partial, streamed_at, plan_status, timestamp,
              CASE WHEN blocks IS NULL OR blocks IN ('', '[]', 'null') THEN 0 ELSE 1 END AS has_blocks,
              CASE WHEN tool_calls IS NULL OR tool_calls IN ('', '[]', 'null') THEN 0 ELSE 1 END AS has_tool_calls
       FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1"#;
pub const GET_LAST_MESSAGE_FOR_TOOL_FIELDS: &str = r#"SELECT id, session_key, role, content, thinking, tool_calls, blocks, media, partial, streamed_at, plan_status, timestamp FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1"#;
pub const GET_LAST_MESSAGE_FOR_BODY_UPDATE: &str = r#"SELECT id, session_key, role, content, thinking, media, partial, streamed_at,
              plan_status, timestamp, parent_id, branch_index, latency_ms,
              usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens,
              cache_creation_tokens, cache_creation_1h_tokens, model, author_person_id,
              author_device_id
       FROM messages WHERE session_key = ? ORDER BY sort_order DESC LIMIT 1"#;
pub const GET_MESSAGE_FOR_BODY_UPDATE_BY_ID: &str = r#"SELECT id, session_key, role, content, thinking, media, partial, streamed_at,
              plan_status, timestamp, parent_id, branch_index, latency_ms,
              usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens,
              cache_creation_tokens, cache_creation_1h_tokens, model, author_person_id,
              author_device_id
       FROM messages WHERE id = ? AND session_key = ?"#;
pub const GET_MESSAGE_FOR_TOOL_UPDATE_BY_ID: &str = r#"SELECT id, session_key, role, content, thinking, tool_calls, media, partial, streamed_at, plan_status, timestamp,
              CASE WHEN blocks IS NULL OR blocks IN ('', '[]', 'null') THEN 0 ELSE 1 END AS has_blocks,
              CASE WHEN tool_calls IS NULL OR tool_calls IN ('', '[]', 'null') THEN 0 ELSE 1 END AS has_tool_calls
       FROM messages WHERE id = ? AND session_key = ?"#;
pub const GET_MESSAGE_FOR_TOOL_FIELDS_BY_ID: &str = r#"SELECT id, session_key, role, content, thinking, tool_calls, blocks, media, partial, streamed_at, plan_status, timestamp FROM messages WHERE id = ? AND session_key = ?"#;
pub const GET_ASSISTANT_MESSAGE_BY_ID: &str = r#"SELECT id, content FROM messages WHERE id = ? AND session_key = ? AND role = 'assistant'"#;
pub const MESSAGE_BODY_PRESENCE: &str = r#"SELECT CASE WHEN tool_calls IS NULL OR tool_calls IN ('', '[]', 'null') THEN 0 ELSE 1 END AS has_tool_calls,
              CASE WHEN blocks     IS NULL OR blocks     IN ('', '[]', 'null') THEN 0 ELSE 1 END AS has_blocks
       FROM messages WHERE id = ?"#;
pub const GET_MESSAGE_BLOCKS: &str = r#"SELECT blocks FROM messages WHERE id = ?"#;
pub const MESSAGE_HAS_CHILDREN: &str = r#"SELECT 1 FROM messages WHERE session_key = ? AND parent_id = ? LIMIT 1"#;
pub const GET_LAST_ASSISTANT_MESSAGE: &str = r#"SELECT id, content FROM messages WHERE session_key = ? AND role = 'assistant' ORDER BY sort_order DESC LIMIT 1"#;
pub const APPEND_MESSAGE_CONTENT: &str = r#"UPDATE messages SET content = ? WHERE id = ?"#;
pub const GET_MAX_SORT_ORDER: &str = r#"SELECT COALESCE(MAX(sort_order), -1) as max_order FROM messages WHERE session_key = ?"#;
pub const INSERT_MESSAGE: &str = r#"
      INSERT INTO messages (id, session_key, role, content, thinking, tool_calls, blocks, media, partial, streamed_at, plan_status, timestamp, sort_order, parent_id, branch_index, latency_ms, usage_prompt_tokens, usage_completion_tokens, cost_cents, cache_read_tokens, cache_creation_tokens, cache_creation_1h_tokens, model, author_person_id, author_device_id, end_reason, client_message_id)
      VALUES ($id, $session_key, $role, $content, $thinking, $tool_calls, $blocks, $media, $partial, $streamed_at, $plan_status, $timestamp, $sort_order, $parent_id, $branch_index, $latency_ms, $usage_prompt_tokens, $usage_completion_tokens, $cost_cents, $cache_read_tokens, $cache_creation_tokens, $cache_creation_1h_tokens, $model, $author_person_id, $author_device_id, $end_reason, $client_message_id)
    "#;
pub const UPDATE_MESSAGE: &str = r#"
      UPDATE messages SET
        content = COALESCE($content, content),
        thinking = COALESCE($thinking, thinking),
        tool_calls = COALESCE($tool_calls, tool_calls),
        blocks = COALESCE($blocks, blocks),
        media = $media,
        partial = $partial, streamed_at = $streamed_at, plan_status = $plan_status,
        latency_ms = COALESCE($latency_ms, latency_ms),
        cache_read_tokens = COALESCE($cache_read_tokens, cache_read_tokens),
        cache_creation_tokens = COALESCE($cache_creation_tokens, cache_creation_tokens),
        cache_creation_1h_tokens = COALESCE($cache_creation_1h_tokens, cache_creation_1h_tokens),
        usage_prompt_tokens = COALESCE($usage_prompt_tokens, usage_prompt_tokens),
        usage_completion_tokens = COALESCE($usage_completion_tokens, usage_completion_tokens),
        cost_cents = COALESCE($cost_cents, cost_cents),
        model = COALESCE($model, model),
        author_person_id = COALESCE($author_person_id, author_person_id),
        author_device_id = COALESCE($author_device_id, author_device_id),
        end_reason = COALESCE($end_reason, end_reason)
      WHERE id = $id
    "#;
pub const DELETE_MESSAGES_BY_SESSION: &str = r#"DELETE FROM messages WHERE session_key = ?"#;
pub const COUNT_MESSAGES_BY_SESSION: &str = r#"SELECT COUNT(*) AS n FROM messages WHERE session_key = ?"#;
pub const GET_MESSAGE_BY_ID: &str = r#"SELECT * FROM messages WHERE id = ?"#;
pub const GET_CHILDREN: &str = r#"SELECT * FROM messages WHERE parent_id = ? ORDER BY branch_index ASC"#;
pub const GET_SIBLINGS: &str = r#"SELECT * FROM messages WHERE parent_id = ? ORDER BY branch_index ASC"#;
pub const GET_MAX_BRANCH_INDEX: &str = r#"SELECT COALESCE(MAX(branch_index), -1) as max_idx FROM messages WHERE parent_id = ?"#;
pub const GET_ACTIVE_BRANCH: &str = r#"SELECT active_branch_index FROM active_branches WHERE parent_id = ? AND session_key = ?"#;
pub const UPSERT_ACTIVE_BRANCH: &str = r#"INSERT OR REPLACE INTO active_branches (parent_id, session_key, active_branch_index) VALUES (?, ?, ?)"#;
pub const GET_ROOT_MESSAGES: &str = r#"SELECT * FROM messages WHERE session_key = ? AND parent_id IS NULL ORDER BY sort_order ASC"#;
pub const DELETE_ACTIVE_BRANCHES_BY_SESSION: &str = r#"DELETE FROM active_branches WHERE session_key = ?"#;
pub const GET_TOPIC_BY_SESSION_KEY: &str = r#"SELECT * FROM topics WHERE session_key = ? LIMIT 1"#;

/// Name in Bun and text of every statement, for the parity test.
pub const ALL: &[(&str, &str)] = &[
    ("getAllTopics", GET_ALL_TOPICS),
    ("getLiveTopics", GET_LIVE_TOPICS),
    ("getArchivedTopics", GET_ARCHIVED_TOPICS),
    ("getLiveTopicList", GET_LIVE_TOPIC_LIST),
    ("getArchivedTopicList", GET_ARCHIVED_TOPIC_LIST),
    ("countTopics", COUNT_TOPICS),
    ("getTopicIdsByProjectPath", GET_TOPIC_IDS_BY_PROJECT_PATH),
    ("getTopicSystemPrompt", GET_TOPIC_SYSTEM_PROMPT),
    ("getTopicById", GET_TOPIC_BY_ID),
    ("getTopicLinks", GET_TOPIC_LINKS),
    ("getTopicContextFiles", GET_TOPIC_CONTEXT_FILES),
    ("getTopicPinnedMessages", GET_TOPIC_PINNED_MESSAGES),
    ("getTopicDisabledSources", GET_TOPIC_DISABLED_SOURCES),
    ("getAllTopicLinks", GET_ALL_TOPIC_LINKS),
    ("getAllTopicContextFiles", GET_ALL_TOPIC_CONTEXT_FILES),
    ("getAllTopicPinnedMessages", GET_ALL_TOPIC_PINNED_MESSAGES),
    ("getAllTopicDisabledSources", GET_ALL_TOPIC_DISABLED_SOURCES),
    ("getHalfTopicLinks", GET_HALF_TOPIC_LINKS),
    ("getHalfTopicContextFiles", GET_HALF_TOPIC_CONTEXT_FILES),
    ("getHalfTopicPinnedMessages", GET_HALF_TOPIC_PINNED_MESSAGES),
    ("getHalfTopicDisabledSources", GET_HALF_TOPIC_DISABLED_SOURCES),
    ("getAllChatForks", GET_ALL_CHAT_FORKS),
    ("getHalfChatForks", GET_HALF_CHAT_FORKS),
    ("getChatFork", GET_CHAT_FORK),
    ("insertTopic", INSERT_TOPIC),
    ("deleteTopicLinks", DELETE_TOPIC_LINKS),
    ("insertTopicLink", INSERT_TOPIC_LINK),
    ("deleteTopicContextFiles", DELETE_TOPIC_CONTEXT_FILES),
    ("insertTopicContextFile", INSERT_TOPIC_CONTEXT_FILE),
    ("deleteTopicPinnedMessages", DELETE_TOPIC_PINNED_MESSAGES),
    ("insertTopicPinnedMessage", INSERT_TOPIC_PINNED_MESSAGE),
    ("deleteTopicDisabledSources", DELETE_TOPIC_DISABLED_SOURCES),
    ("insertTopicDisabledSource", INSERT_TOPIC_DISABLED_SOURCE),
    ("getAllUnread", GET_ALL_UNREAD),
    ("getUnreadOne", GET_UNREAD_ONE),
    ("upsertUnread", UPSERT_UNREAD),
    ("deleteUnread", DELETE_UNREAD),
    ("bumpUnread", BUMP_UNREAD),
    ("setUnreadEntry", SET_UNREAD_ENTRY),
    ("getMessages", GET_MESSAGES),
    ("getMessagesLean", GET_MESSAGES_LEAN),
    ("getMessageSkeleton", GET_MESSAGE_SKELETON),
    ("getMessageSkeletonWithRole", GET_MESSAGE_SKELETON_WITH_ROLE),
    ("getContextEnvelopeIds", GET_CONTEXT_ENVELOPE_IDS),
    ("getPartialContents", GET_PARTIAL_CONTENTS),
    ("getLastMessage", GET_LAST_MESSAGE),
    ("getTurnRow", GET_TURN_ROW),
    ("getLastMessageForToolUpdate", GET_LAST_MESSAGE_FOR_TOOL_UPDATE),
    ("getLastMessageForToolFields", GET_LAST_MESSAGE_FOR_TOOL_FIELDS),
    ("getLastMessageForBodyUpdate", GET_LAST_MESSAGE_FOR_BODY_UPDATE),
    ("getMessageForBodyUpdateById", GET_MESSAGE_FOR_BODY_UPDATE_BY_ID),
    ("getMessageForToolUpdateById", GET_MESSAGE_FOR_TOOL_UPDATE_BY_ID),
    ("getMessageForToolFieldsById", GET_MESSAGE_FOR_TOOL_FIELDS_BY_ID),
    ("getAssistantMessageById", GET_ASSISTANT_MESSAGE_BY_ID),
    ("messageBodyPresence", MESSAGE_BODY_PRESENCE),
    ("getMessageBlocks", GET_MESSAGE_BLOCKS),
    ("messageHasChildren", MESSAGE_HAS_CHILDREN),
    ("getLastAssistantMessage", GET_LAST_ASSISTANT_MESSAGE),
    ("appendMessageContent", APPEND_MESSAGE_CONTENT),
    ("getMaxSortOrder", GET_MAX_SORT_ORDER),
    ("insertMessage", INSERT_MESSAGE),
    ("updateMessage", UPDATE_MESSAGE),
    ("deleteMessagesBySession", DELETE_MESSAGES_BY_SESSION),
    ("countMessagesBySession", COUNT_MESSAGES_BY_SESSION),
    ("getMessageById", GET_MESSAGE_BY_ID),
    ("getChildren", GET_CHILDREN),
    ("getSiblings", GET_SIBLINGS),
    ("getMaxBranchIndex", GET_MAX_BRANCH_INDEX),
    ("getActiveBranch", GET_ACTIVE_BRANCH),
    ("upsertActiveBranch", UPSERT_ACTIVE_BRANCH),
    ("getRootMessages", GET_ROOT_MESSAGES),
    ("deleteActiveBranchesBySession", DELETE_ACTIVE_BRANCHES_BY_SESSION),
    ("getTopicBySessionKey", GET_TOPIC_BY_SESSION_KEY),
];

/// Every column of `topics` except `system_prompt`, plus whether it is set.
pub fn topic_scan_columns(db: &Connection) -> rusqlite::Result<String> {
    let mut statement = db.prepare("PRAGMA table_info(topics)")?;
    let names = statement.query_map([], |r| r.get::<_, String>("name"))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut columns: Vec<String> = names.into_iter().filter(|n| n != "system_prompt").map(|n| format!("\"{n}\"")).collect();
    columns.push("octet_length(system_prompt) > 0 AS has_system_prompt".into());
    Ok(columns.join(", "))
}

/// The scan columns without `browser_state`: the list shape.
pub fn topic_list_columns(db: &Connection) -> rusqlite::Result<String> {
    Ok(topic_scan_columns(db)?.split(", ").filter(|c| *c != "\"browser_state\"").collect::<Vec<_>>().join(", "))
}

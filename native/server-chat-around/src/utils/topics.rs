//! The topic rows: the object of one (`rowToTopic`), the lists, the writes.

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Number, Value};
use topics_server_core::js::write_into as write_json;
use topics_server_core::rusqlite::{self, types::ValueRef, Connection, OptionalExtension, Row, ToSql};

use super::truthy;
use crate::ports::TopicPorts;

/// A SQLite value as `bun:sqlite` hands it to JavaScript.
pub(crate) fn json_of(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(n) => Value::from(n),
        ValueRef::Real(n) => Number::from_f64(n).map_or(Value::Null, Value::Number),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => Value::Array(b.iter().map(|b| Value::from(*b)).collect()),
    }
}

/// A JavaScript value as `bun:sqlite` binds it.
pub(crate) fn sql_of(value: &Value) -> rusqlite::types::Value {
    use rusqlite::types::Value as Sql;
    match value {
        Value::Null => Sql::Null,
        Value::Bool(b) => Sql::Integer(i64::from(*b)),
        Value::Number(n) => match n.as_i64() {
            Some(n) => Sql::Integer(n),
            None => Sql::Real(n.as_f64().unwrap_or_default()),
        },
        Value::String(s) => Sql::Text(s.clone()),
        other => Sql::Text(topics_server_core::js::stringify(other)),
    }
}

fn row_object(row: &Row<'_>, names: &[String]) -> rusqlite::Result<Map<String, Value>> {
    names.iter().enumerate().map(|(i, name)| Ok((name.clone(), json_of(row.get_ref(i)?)))).collect()
}

fn rows(db: &Connection, sql: &str, args: &[&dyn ToSql]) -> rusqlite::Result<Vec<Map<String, Value>>> {
    let mut statement = db.prepare_cached(sql)?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let found = statement.query_map(args, |row| row_object(row, &names))?.collect();
    found
}

fn key(value: &Value) -> String {
    value.as_str().map_or_else(|| value.to_string(), str::to_owned)
}

fn first_column(db: &Connection, sql: &str, args: &[&dyn ToSql]) -> rusqlite::Result<Vec<Value>> {
    let mut statement = db.prepare_cached(sql)?;
    let found = statement.query_map(args, |row| Ok(json_of(row.get_ref(0)?)))?.collect();
    found
}

/// The four relation tables of a topic: property, table, owner column, value column.
const RELATIONS: [(&str, &str, &str, &str); 4] = [
    ("links", "topic_links", "source_id", "target_id"),
    ("contextFiles", "topic_context_files", "topic_id", "file_path"),
    ("pinnedMessages", "topic_pinned_messages", "topic_id", "message_id"),
    ("disabledContextSources", "topic_disabled_sources", "topic_id", "source_id"),
];

/// The columns of one `topics` row, by name.
struct Cells<'a, 's> {
    row: &'a Row<'s>,
    names: &'a [String],
}

impl<'a> Cells<'a, '_> {
    fn at(&self, name: &str) -> ValueRef<'a> {
        let found = self.names.iter().position(|n| n == name);
        found.and_then(|i| self.row.get_ref(i).ok()).unwrap_or(ValueRef::Null)
    }

    fn get(&self, name: &str) -> Value {
        json_of(self.at(name))
    }

    fn has(&self, name: &str) -> bool {
        self.names.iter().any(|n| n == name)
    }
}

/// `truthy(json_of(cell))`, without building the value.
fn set_cell(cell: ValueRef<'_>) -> bool {
    match cell {
        ValueRef::Null => false,
        ValueRef::Integer(n) => n != 0,
        ValueRef::Real(n) => n.is_finite() && n != 0.0,
        ValueRef::Text(t) => !t.is_empty(),
        ValueRef::Blob(_) => true,
    }
}

/// Where the properties of a topic go, in the order they are written: an object
/// to work on, or the JSON of a list.
trait Out {
    fn cell(&mut self, property: &str, cell: ValueRef<'_>);
    fn put(&mut self, property: &str, value: Value);
}

impl Out for Map<String, Value> {
    fn cell(&mut self, property: &str, cell: ValueRef<'_>) {
        self.insert(property.into(), json_of(cell));
    }
    fn put(&mut self, property: &str, value: Value) {
        self.insert(property.into(), value);
    }
}

/// One object written as `JSON.stringify` writes it. No property of a topic is an
/// integer, so the order of writing is the order of the keys.
struct Written<'a> {
    out: &'a mut Vec<u8>,
    empty: bool,
}

impl Written<'_> {
    fn key(&mut self, property: &str) {
        if !std::mem::take(&mut self.empty) {
            self.out.push(b',');
        }
        quoted(property, self.out);
        self.out.push(b':');
    }
}

impl Out for Written<'_> {
    fn cell(&mut self, property: &str, cell: ValueRef<'_>) {
        self.key(property);
        match cell {
            ValueRef::Text(t) => quoted(&String::from_utf8_lossy(t), self.out),
            other => write_json(&json_of(other), self.out),
        }
    }
    fn put(&mut self, property: &str, value: Value) {
        self.key(property);
        write_json(&value, self.out);
    }
}

fn quoted(text: &str, out: &mut Vec<u8>) {
    // Writing a string into a `Vec` cannot fail.
    let _ = serde_json::to_writer(out, text);
}

const FORKS: &str = "SELECT f.session_key, f.parent_name, f.fork_point_message_id, f.history_from, p.id AS parent_id FROM chat_forks f LEFT JOIN topics p ON p.id = f.parent_topic_id";

/// The relations of every topic (or of one half), grouped once per list.
struct Relations {
    lists: [HashMap<String, Vec<Value>>; 4],
    forks: HashMap<String, Map<String, Value>>,
    limited: HashSet<String>,
    orchestrators: HashSet<String>,
    parents: HashMap<String, Value>,
    adopted: HashSet<String>,
}

fn relations(db: &Connection, ports: &dyn TopicPorts, live_only: bool) -> rusqlite::Result<Relations> {
    let half = if live_only { " IN (SELECT id FROM topics WHERE archived = 0)" } else { "" };
    let mut lists: [HashMap<String, Vec<Value>>; 4] = Default::default();
    for (list, (_, table, owner, column)) in lists.iter_mut().zip(RELATIONS) {
        let filter = if live_only { format!(" WHERE {owner}{half}") } else { String::new() };
        for row in rows(db, &format!("SELECT {owner}, {column} FROM {table}{filter}"), &[])? {
            list.entry(key(&row[owner])).or_default().push(row[column].clone());
        }
    }
    // `subagents` arrives with a later migration than `topics`: without it there are none.
    let mut sql = "SELECT session_key, parent_session_key FROM subagents WHERE runtime = 'topics' AND session_key IS NOT NULL".to_owned();
    if live_only {
        sql.push_str(" AND session_key IN (SELECT session_key FROM topics WHERE archived = 0)");
    }
    let parents = rows(db, &sql, &[]).unwrap_or_default().into_iter().map(|r| (key(&r["session_key"]), r["parent_session_key"].clone())).collect();
    let adopted = first_column(db, "SELECT session_key FROM subagents WHERE adopted_at IS NOT NULL AND session_key IS NOT NULL", &[]).unwrap_or_default().iter().map(key).collect();
    let filter = if live_only { " WHERE f.session_key IN (SELECT session_key FROM topics WHERE archived = 0)" } else { "" };
    Ok(Relations {
        lists,
        forks: rows(db, &format!("{FORKS}{filter}"), &[])?.into_iter().map(|r| (key(&r["session_key"]), r)).collect(),
        limited: ports.limited_chat_keys(db)?.into_iter().collect(),
        orchestrators: ports.global_orchestrator_topic_ids(db)?.into_iter().collect(),
        parents,
        adopted,
    })
}

/// `rowToTopic`. `list_shape` answers "is there a prompt" without reading it.
fn topic_of(db: &Connection, ports: &dyn TopicPorts, row: &Cells<'_, '_>, rels: Option<&Relations>, list_shape: bool, topic: &mut impl Out) -> rusqlite::Result<()> {
    let get = |name: &str| row.get(name);
    fn set_if(row: &Cells<'_, '_>, topic: &mut impl Out, column: &str, property: &str) {
        let cell = row.at(column);
        if set_cell(cell) {
            topic.cell(property, cell);
        }
    }
    let id = get("id");
    let id_text = key(&id);
    let session = get("session_key");
    let session_text = key(&session);
    let relation = |i: usize| -> rusqlite::Result<Vec<Value>> {
        match rels {
            Some(rels) => Ok(rels.lists[i].get(&id_text).cloned().unwrap_or_default()),
            None => {
                let (_, table, owner, column) = RELATIONS[i];
                first_column(db, &format!("SELECT {column} FROM {table} WHERE {owner} = ?"), &[&sql_of(&id)])
            }
        }
    };

    for (property, column) in [("id", "id"), ("name", "name"), ("slug", "slug")] {
        topic.cell(property, row.at(column));
    }
    let parent = row.at("parent_id");
    topic.cell("parentId", if set_cell(parent) { parent } else { ValueRef::Null });
    topic.put("links", Value::Array(relation(0)?));
    for (property, column) in [("sessionKey", "session_key"), ("color", "color"), ("icon", "icon"), ("createdAt", "created_at"), ("updatedAt", "updated_at")] {
        topic.cell(property, row.at(column));
    }
    topic.put("archived", Value::Bool(set_cell(row.at("archived"))));
    // Omitted when the person's, like every other default of the row.
    if matches!(row.at("name_source"), ValueRef::Text(b"auto")) {
        topic.put("nameSource", Value::from("auto"));
        topic.cell("nameRounds", row.at("name_rounds"));
    }
    if rels.is_some_and(|r| r.orchestrators.contains(&id_text)) {
        topic.put("isGlobalOrchestrator", Value::Bool(true));
    }
    let spawned_by = match rels {
        Some(rels) => rels.parents.get(&session_text).cloned(),
        None => first_column(db, "SELECT parent_session_key FROM subagents WHERE runtime = 'topics' AND session_key = ? LIMIT 1", &[&sql_of(&session)])
            .unwrap_or_default()
            .into_iter()
            .next(),
    };
    if let Some(spawned_by) = spawned_by.filter(truthy) {
        let adopted = match rels {
            Some(rels) => rels.adopted.contains(&session_text),
            None => !first_column(db, "SELECT 1 AS one FROM subagents WHERE adopted_at IS NOT NULL AND session_key = ? LIMIT 1", &[&sql_of(&session)]).unwrap_or_default().is_empty(),
        };
        topic.put(if adopted { "adoptedBy" } else { "subagentOf" }, spawned_by);
    }
    if row.has("system_prompt") {
        set_if(row, topic, "system_prompt", "systemPrompt");
    } else if set_cell(row.at("has_system_prompt")) {
        if list_shape {
            topic.put("hasSystemPrompt", Value::Bool(true));
        } else if let Some(prompt) = stored_prompt(db, &id)?.filter(truthy) {
            topic.put("systemPrompt", prompt);
        }
    }
    set_if(row, topic, "project_path", "projectPath");
    if row.has("sort_order") {
        topic.cell("sortOrder", row.at("sort_order"));
    }
    // NULL (absent here) follows the project or app default (`lib/permission-policy.ts`).
    for (column, property) in [("autonomy_level", "autonomyLevel"), ("permission_policy", "permissionPolicy"), ("provider", "provider"), ("model", "model"), ("auto_model", "autoModel")] {
        set_if(row, topic, column, property);
    }
    let routing = row.at("topics_routing");
    if routing != ValueRef::Null {
        topic.put("topicsRouting", Value::Bool(set_cell(routing)));
    }
    set_if(row, topic, "effort", "effort");
    for (column, property) in [("fast_mode", "fastMode"), ("muted", "muted")] {
        if set_cell(row.at(column)) {
            topic.put(property, Value::Bool(true));
        }
    }
    set_if(row, topic, "worktree_id", "worktreeId");
    set_if(row, topic, "initial_message", "initialMessage");
    for name in ["standalone", "listed"] {
        if set_cell(row.at(name)) {
            topic.put(name, Value::Bool(true));
        }
    }
    set_if(row, topic, "mcp_policy", "mcpPolicy");
    if let ValueRef::Text(state) = row.at("browser_state") {
        if let Some(state) = Some(state).filter(|s| !s.is_empty()).and_then(|s| serde_json::from_slice::<Value>(s).ok()) {
            topic.put("browserState", state);
        }
    }
    for (i, (property, ..)) in RELATIONS.iter().enumerate().skip(1) {
        let values = relation(i)?;
        if !values.is_empty() {
            topic.put(property, Value::Array(values));
        }
    }
    let fork = match rels {
        Some(rels) => rels.forks.get(&session_text).cloned(),
        None => rows(db, &format!("{FORKS} WHERE f.session_key = ?"), &[&sql_of(&session)])?.into_iter().next(),
    };
    if let Some(fork) = fork {
        let mut from = Map::new();
        from.insert("topicId".into(), fork["parent_id"].clone());
        from.insert("name".into(), fork["parent_name"].clone());
        from.insert("atMessageId".into(), fork["fork_point_message_id"].clone());
        // Only when a part of the asked history did not fit the model (CHAT-FORK-07).
        if !fork["history_from"].is_null() {
            from.insert("historyFrom".into(), fork["history_from"].clone());
        }
        topic.put("forkedFrom", Value::Object(from));
    }
    if rels.is_none_or(|r| r.limited.contains(&session_text)) {
        if let Some(tools) = ports.chat_tools(db, &session_text)? {
            topic.put("tools", Value::from(tools));
        }
    }
    Ok(())
}

fn stored_prompt(db: &Connection, id: &Value) -> rusqlite::Result<Option<Value>> {
    Ok(first_column(db, "SELECT system_prompt FROM topics WHERE id = ?", &[&sql_of(id)])?.into_iter().next())
}

/// `TopicsFilter`.
#[derive(Debug, Default, Clone, Copy)]
pub struct Filter {
    pub archived: Option<bool>,
    pub list_shape: bool,
}

/// The rows a list reads. The scans leave the prompt out; the list also leaves
/// the browser state out.
fn list_select(db: &Connection, filter: Filter) -> rusqlite::Result<String> {
    let list = filter.archived.is_some() && filter.list_shape;
    let mut columns: Vec<String> = first_column(db, "SELECT name FROM pragma_table_info('topics')", &[])?
        .iter()
        .map(key)
        .filter(|name| name != "system_prompt" && !(list && name == "browser_state"))
        .map(|name| format!("\"{}\"", name.replace('"', "\"\"")))
        .collect();
    columns.push("octet_length(system_prompt) > 0 AS has_system_prompt".into());
    let condition = match filter.archived {
        None => "1=1",
        Some(false) => "archived = 0",
        Some(true) => "archived = 1",
    };
    Ok(format!("SELECT {} FROM topics WHERE {condition}", columns.join(", ")))
}

fn object_of(db: &Connection, ports: &dyn TopicPorts, row: &Cells<'_, '_>, rels: Option<&Relations>, list_shape: bool) -> rusqlite::Result<Value> {
    let mut topic = Map::with_capacity(20);
    topic_of(db, ports, row, rels, list_shape, &mut topic)?;
    Ok(Value::Object(topic))
}

/// `loadTopics`: `{"topics": {id: topic}}`.
pub fn load_topics(db: &Connection, ports: &dyn TopicPorts, filter: Filter) -> rusqlite::Result<Value> {
    let mut statement = db.prepare_cached(&list_select(db, filter)?)?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let rels = relations(db, ports, filter.archived == Some(false))?;
    let mut topics = Map::new();
    let mut found = statement.query([])?;
    while let Some(row) = found.next()? {
        let row = Cells { row, names: &names };
        topics.insert(key(&row.get("id")), object_of(db, ports, &row, Some(&rels), filter.list_shape)?);
    }
    let mut data = Map::new();
    data.insert("topics".into(), Value::Object(topics));
    Ok(Value::Object(data))
}

/// A list already written, and the project folder of every row read.
#[derive(Debug, Default)]
pub struct ListJson {
    /// `{id: topic}`, without the topics `skip` named.
    pub json: Vec<u8>,
    pub project_paths: Vec<String>,
}

/// `load_topics` in list shape, written straight from the rows: a list of
/// thousands of chats built as values first costs four times its bytes. `None`
/// when an id is an integer, whose key `JSON.stringify` would move first.
pub fn list_topics_json(db: &Connection, ports: &dyn TopicPorts, archived: bool, skip: &dyn Fn(&str) -> bool) -> rusqlite::Result<Option<ListJson>> {
    let filter = Filter { archived: Some(archived), list_shape: true };
    let mut statement = db.prepare_cached(&list_select(db, filter)?)?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let rels = relations(db, ports, !archived)?;
    let mut list = ListJson { json: vec![b'{'], project_paths: Vec::new() };
    let mut found = statement.query([])?;
    while let Some(row) = found.next()? {
        let row = Cells { row, names: &names };
        if let ValueRef::Text(path) = row.at("project_path") {
            if !path.is_empty() {
                list.project_paths.push(String::from_utf8_lossy(path).into_owned());
            }
        }
        let id = key(&row.get("id"));
        if skip(&id) {
            continue;
        }
        if id.parse::<u32>().is_ok_and(|n| n.to_string() == id) {
            return Ok(None);
        }
        if list.json.len() > 1 {
            list.json.push(b',');
        }
        quoted(&id, &mut list.json);
        list.json.extend_from_slice(b":{");
        topic_of(db, ports, &row, Some(&rels), true, &mut Written { out: &mut list.json, empty: true })?;
        list.json.push(b'}');
    }
    list.json.push(b'}');
    Ok(Some(list))
}

/// `countTopics`: archived included.
pub fn count_topics(db: &Connection) -> rusqlite::Result<i64> {
    db.query_row("SELECT COUNT(*) AS n FROM topics", [], |r| r.get(0))
}

/// `topicIdsInProject`.
pub fn topic_ids_in_project(db: &Connection, project_path: &str) -> rusqlite::Result<Vec<String>> {
    Ok(first_column(db, "SELECT id FROM topics WHERE project_path = ?", &[&project_path])?.iter().map(key).collect())
}

fn one(db: &Connection, ports: &dyn TopicPorts, sql: &str, value: &str) -> rusqlite::Result<Option<Value>> {
    let mut statement = db.prepare_cached(sql)?;
    let names: Vec<String> = statement.column_names().map(str::to_string).collect();
    let mut found = statement.query([value])?;
    match found.next()? {
        Some(row) => object_of(db, ports, &Cells { row, names: &names }, None, false).map(Some),
        None => Ok(None),
    }
}

/// `getTopicById`.
pub fn topic_by_id(db: &Connection, ports: &dyn TopicPorts, id: &str) -> rusqlite::Result<Option<Value>> {
    one(db, ports, "SELECT * FROM topics WHERE id = ?", id)
}

/// `getTopicBySessionKey`.
pub fn topic_by_session_key(db: &Connection, ports: &dyn TopicPorts, session_key: &str) -> rusqlite::Result<Option<Value>> {
    one(db, ports, "SELECT * FROM topics WHERE session_key = ? LIMIT 1", session_key)
}

/// `setTopicBrowserState`: that column only. A failure is logged, not returned.
pub fn set_topic_browser_state(db: &Connection, topic_id: &str, state: Option<&Value>) {
    let text = state.filter(|s| truthy(s)).map(topics_server_core::js::stringify);
    if let Err(error) = db.execute("UPDATE topics SET browser_state = ? WHERE id = ?", rusqlite::params![text, topic_id]) {
        eprintln!("[topics] setTopicBrowserState({topic_id}) failed: {error}");
    }
}

/// `touchTopicActivity`: `updated_at` only, and the row read again.
pub fn touch_topic_activity(db: &Connection, ports: &dyn TopicPorts, topic_id: &str, updated_at: &str) -> rusqlite::Result<Option<Value>> {
    if let Err(error) = db.execute("UPDATE topics SET updated_at = ? WHERE id = ?", [updated_at, topic_id]) {
        eprintln!("[topics] touchTopicActivity({topic_id}) failed: {error}");
    }
    topic_by_id(db, ports, topic_id)
}

const UPSERT_COLUMNS: [&str; 26] = [
    "id", "name", "slug", "parent_id", "session_key", "color", "icon", "system_prompt", "project_path", "sort_order",
    "autonomy_level", "provider", "model", "topics_routing", "effort", "fast_mode", "muted", "worktree_id",
    "initial_message", "standalone", "listed", "mcp_policy", "browser_state", "archived", "created_at", "updated_at",
];

/// `saveSingleTopic`: a true upsert (a REPLACE would fire the cascades) and the
/// four relation tables, in one transaction. The caller then tells
/// [`super::paths::KnownDirs::topic_saved`] the topic's project path.
pub fn save_single_topic(db: &Connection, topic: &Value) -> rusqlite::Result<()> {
    let transaction = db.unchecked_transaction()?;
    write_single_topic(&transaction, topic)?;
    transaction.commit()
}

/// The writes of [`save_single_topic`], for a caller whose own transaction carries more than the topic.
pub fn write_single_topic(transaction: &Connection, topic: &Value) -> rusqlite::Result<()> {
    let get = |name: &str| topic.get(name).cloned().unwrap_or(Value::Null);
    let or_null = |name: &str| Some(get(name)).filter(truthy).unwrap_or(Value::Null);
    let flag = |name: &str| Value::from(i64::from(truthy(&get(name))));

    let mut prompt = get("systemPrompt");
    if prompt.is_null() && truthy(&get("hasSystemPrompt")) {
        prompt = stored_prompt(transaction, &get("id"))?.unwrap_or(Value::Null);
    }
    let routing = match get("topicsRouting") {
        Value::Null => Value::Null,
        value => Value::from(i64::from(truthy(&value))),
    };
    let order = match get("sortOrder") {
        Value::Null => Value::from(0),
        value => value,
    };
    let autonomy = Some(get("autonomyLevel")).filter(truthy).unwrap_or_else(|| Value::from("auto-apply"));
    let browser = Some(get("browserState")).filter(truthy).map_or(Value::Null, |v| Value::from(topics_server_core::js::stringify(&v)));
    let values = [
        get("id"), get("name"), get("slug"), or_null("parentId"), get("sessionKey"), get("color"), get("icon"),
        Some(prompt).filter(truthy).unwrap_or(Value::Null), or_null("projectPath"), order, autonomy, or_null("provider"),
        or_null("model"), routing, or_null("effort"), flag("fastMode"), flag("muted"), or_null("worktreeId"),
        or_null("initialMessage"), flag("standalone"), flag("listed"), or_null("mcpPolicy"), browser, flag("archived"),
        get("createdAt"), get("updatedAt"),
    ];
    let mut columns = UPSERT_COLUMNS.to_vec();
    let mut values = values.to_vec();
    // A database the permission migration has not reached has no such column.
    if transaction.prepare("SELECT permission_policy FROM topics LIMIT 0").is_ok() {
        columns.push("permission_policy");
        values.push(or_null("permissionPolicy"));
    }
    if transaction.prepare("SELECT name_source, name_rounds FROM topics LIMIT 0").is_ok() {
        columns.extend(["name_source", "name_rounds"]);
        values.push(Value::from(if get("nameSource") == "auto" { "auto" } else { "user" }));
        values.push(Some(get("nameRounds")).filter(|n| !n.is_null()).unwrap_or_else(|| Value::from(0)));
    }
    let marks = vec!["?"; columns.len()].join(", ");
    let updates: Vec<String> = columns[1..].iter().map(|c| format!("{c} = excluded.{c}")).collect();
    let sql = format!("INSERT INTO topics ({}) VALUES ({marks}) ON CONFLICT(id) DO UPDATE SET {}", columns.join(", "), updates.join(", "));
    transaction.execute(&sql, rusqlite::params_from_iter(values.iter().map(sql_of)))?;

    let id = sql_of(&get("id"));
    for (property, table, owner, column) in RELATIONS {
        transaction.execute(&format!("DELETE FROM {table} WHERE {owner} = ?"), [&id])?;
        for value in get(property).as_array().into_iter().flatten() {
            transaction.execute(&format!("INSERT OR IGNORE INTO {table} ({owner}, {column}) VALUES (?, ?)"), [&id, &sql_of(value)])?;
        }
    }
    Ok(())
}

/// The repair `createAppContext` runs once at boot: a parent that is gone.
pub fn heal_orphan_parents(db: &Connection) -> rusqlite::Result<usize> {
    db.execute("UPDATE topics SET parent_id = NULL WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM topics)", [])
}

/// Is this id a sub-agent's? (the attention store's question)
pub fn is_subagent(db: &Connection, id: &str) -> bool {
    !id.is_empty() && db.query_row("SELECT 1 FROM subagents WHERE id = ? LIMIT 1", [id], |_| Ok(())).optional().ok().flatten().is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Neighbours;

    impl TopicPorts for Neighbours {
        fn global_orchestrator_topic_ids(&self, _db: &Connection) -> rusqlite::Result<Vec<String>> {
            Ok(vec!["boss".into()])
        }
        fn limited_chat_keys(&self, _db: &Connection) -> rusqlite::Result<Vec<String>> {
            Ok(vec!["s-full".into()])
        }
        fn chat_tools(&self, _db: &Connection, _session: &str) -> rusqlite::Result<Option<Vec<String>>> {
            Ok(Some(vec!["Read".into()]))
        }
    }

    fn database() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, slug TEXT, parent_id TEXT, session_key TEXT, color TEXT, icon TEXT, created_at TEXT,
                 updated_at TEXT, archived INTEGER, name_source TEXT, name_rounds INTEGER, system_prompt TEXT, project_path TEXT, sort_order INTEGER,
                 autonomy_level TEXT, permission_policy TEXT, provider TEXT, model TEXT, topics_routing INTEGER, effort TEXT, fast_mode INTEGER,
                 muted INTEGER, worktree_id TEXT, initial_message TEXT, standalone INTEGER, listed INTEGER, mcp_policy TEXT, browser_state TEXT);
             CREATE TABLE topic_links (source_id TEXT, target_id TEXT);
             CREATE TABLE topic_context_files (topic_id TEXT, file_path TEXT);
             CREATE TABLE topic_pinned_messages (topic_id TEXT, message_id TEXT);
             CREATE TABLE topic_disabled_sources (topic_id TEXT, source_id TEXT);
             CREATE TABLE subagents (session_key TEXT, parent_session_key TEXT, runtime TEXT, adopted_at TEXT);
             CREATE TABLE chat_forks (session_key TEXT, parent_name TEXT, fork_point_message_id TEXT, parent_topic_id TEXT, history_from TEXT);
             INSERT INTO topics VALUES ('full', 'Ünï \"q\"\n', 'full', 'boss', 's-full', '#000', '💬', 'c', 'u', 0, 'auto', 3, 'prompt', '/work/a', 2,
                 'yolo', 'ask', 'topics', 'm', 0, 'high', 1, 1, 'w', 'hi', 1, 1, 'all', '{\"a\":1}');
             INSERT INTO topics (id, name, session_key, archived, sort_order) VALUES ('boss', '', 's-boss', 0, 0), ('child', NULL, 's-child', 0, NULL),
                 ('adopted', 'a', 's-adopted', 0, 1.5), ('side:1', 'b', 's-side', 0, 0), ('old', 'o', 's-old', 1, 0);
             UPDATE topics SET project_path = '/work/side' WHERE id = 'side:1';
             INSERT INTO topic_links VALUES ('full', 'boss'), ('full', 'child');
             INSERT INTO topic_context_files VALUES ('full', '/f');
             INSERT INTO topic_pinned_messages VALUES ('full', 'm1');
             INSERT INTO topic_disabled_sources VALUES ('full', 'x');
             INSERT INTO subagents VALUES ('s-child', 's-full', 'topics', NULL), ('s-adopted', 's-full', 'topics', 'now');
             INSERT INTO chat_forks VALUES ('s-child', 'Full', 'm9', 'full', '2026-12-20T10:00:00.000Z');",
        )
        .unwrap();
        db
    }

    #[test]
    fn a_written_list_is_the_list_built_as_values() {
        let db = database();
        let side = |id: &str| id.starts_with("side:");
        for archived in [false, true] {
            let mut built = load_topics(&db, &Neighbours, Filter { archived: Some(archived), list_shape: true }).unwrap()["topics"].take();
            built.as_object_mut().unwrap().retain(|id, _| !side(id));
            let written = list_topics_json(&db, &Neighbours, archived, &side).unwrap().unwrap();
            assert_eq!(String::from_utf8(written.json).unwrap(), topics_server_core::js::stringify(&built));
        }
        // A side question is not listed, and its folder is still read.
        let live = list_topics_json(&db, &Neighbours, false, &side).unwrap().unwrap();
        assert_eq!(live.project_paths, ["/work/a", "/work/side"]);
    }
}

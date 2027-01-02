//! `scripts/lib/db/migration-steps.ts`: code that runs inside the transaction of a
//! SQL migration, right after its SQL, and the pieces of `shared/` and
//! `server/lib/` it calls.

use rusqlite::types::Value;
use rusqlite::{params, Connection};
use unicode_normalization::UnicodeNormalization as _;

use crate::container_records::{self, Container};
use crate::js::{self, Json};
use crate::migrate::cell;
use crate::{Env, Error, Result};

/// `TOPICS_APP_KICKOFF_RULES` of `shared/board-base.ts`; the parity test holds
/// the two equal.
const KICKOFF_RULES: &str = include_str!("kickoff_rules.txt");

pub(crate) fn run(file: &str, db: &Connection, env: &dyn Env) -> Result<()> {
    match file {
        "20261026220625-reprice-tool-costs-truncate.sql" => {
            let changed = truncate_tool_costs_to_total(db)?;
            if changed > 0 {
                env.log(&format!(
                    "[DB] tool costs brought back under the message total on {changed} message(s)"
                ));
            }
        }
        "20261119214119-node-devices-by-traces.sql" => {
            for (id, name) in restrict_machine_like_devices(db, env.now_ms())? {
                env.log(&format!(
                    "[DB] device {id} (\"{name}\") narrowed to a node credential"
                ));
            }
        }
        "20261221180945-board-kickoff-rules.sql" => seed_topics_app_kickoff_rules(db)?,
        "20261223074137-topic-name-source.sql" => {
            let marked = mark_provisional_names(db)?;
            if marked > 0 {
                env.log(&format!(
                    "[DB] {marked} chat(s) named after their first words: the AI may name them"
                ));
            }
        }
        "20261228120000-sidebar-folders.sql" => {
            let converted = convert_container_projects(db, env.now_ms())?;
            if converted > 0 {
                env.log(&format!(
                    "[DB] {converted} container project(s) turned into sidebar folders"
                ));
            }
        }
        _ => {}
    }
    Ok(())
}

/// The directory holds a README.md and nothing else (Finder's own file aside).
fn holds_only_readme(path: &str) -> bool {
    let Ok(entries) = std::fs::read_dir(path) else {
        return false;
    };
    let mut names = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { return false };
        if entry.file_name() != ".DS_Store" {
            names.push(entry.file_name());
        }
    }
    names.len() == 1
        && names[0] == "README.md"
        && std::path::Path::new(path).join("README.md").is_file()
}

/// The pins and the windows of the containers, in every saved record.
fn rewrite_ui_state(db: &Connection, containers: &[Container], now: i64) -> Result<()> {
    let mut statement = db.prepare("SELECT key, value FROM ui_state")?;
    let records = statement
        .query_map([], |r| Ok((cell(r, 0)?, cell(r, 1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut sequence: i64 = db.query_row(
        "SELECT COALESCE(MAX(server_seq), 0) FROM ui_state",
        [],
        |r| r.get(0),
    )?;
    for record in records {
        let (Value::Text(key), Value::Text(raw)) = record else {
            continue;
        };
        let next = js::on_stack_for(&raw, || {
            let mut parsed = js::parse(&raw)?;
            container_records::rewrite(&key, &mut parsed, containers, now)
                .then(|| parsed.stringify())
        });
        let Some(next) = next else { continue };
        sequence += 1;
        db.execute(
            "UPDATE ui_state SET value = ?, server_seq = ?, updated_at = datetime('now') WHERE key = ?",
            params![next, sequence, key],
        )?;
    }
    Ok(())
}

/// `convertContainerProjects` (`scripts/lib/db/sidebar-folder-migration.ts`):
/// a project whose directory holds only a README.md, with no chat and no card
/// of its own and projects under it, becomes a sidebar folder. Nothing on disk
/// is touched.
fn convert_container_projects(db: &Connection, now: i64) -> Result<usize> {
    let mut statement = db.prepare("SELECT id, name, path, color, icon, updated_at, org_id, owner_person_id, incognito FROM projects WHERE archived = 0 AND parent_id IS NULL ORDER BY name COLLATE NOCASE, id")?;
    // Read as Bun reads them: text that is not UTF-8 must not stop the boot.
    let candidates = statement
        .query_map([], |r| (0..9).map(|i| cell(r, i)).collect::<rusqlite::Result<Vec<_>>>())?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut children_of = db.prepare(
        "SELECT id, path FROM projects WHERE parent_id = ? ORDER BY name COLLATE NOCASE, id",
    )?;
    let mut containers: Vec<Container> = Vec::new();
    for row in candidates {
        let [id, name, path, color, icon, updated_at, org, owner, incognito] = &row[..] else {
            continue;
        };
        let Value::Text(path) = path else { continue };
        let children = children_of
            .query_map([id], |r| Ok((cell(r, 0)?, cell(r, 1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let trimmed = path.trim_end_matches(['/', '\\']);
        if children.is_empty()
            || db
                .prepare("SELECT 1 FROM topics WHERE project_path IN (?, ?) LIMIT 1")?
                .exists([path.as_str(), trimmed])?
            || db
                .prepare("SELECT 1 FROM tasks WHERE project_id = ? LIMIT 1")?
                .exists([project_id_for_path(trimmed)])?
            || !holds_only_readme(trimmed)
        {
            continue;
        }
        // The folder takes the project's id, date and visibility, as the Bun step does.
        let position = containers.len() as i64;
        db.execute(
            "INSERT INTO sidebar_folders (id, name, color, icon, parent_id, is_open, position, org_id, owner_person_id, incognito, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?, ?, ?, ?)",
            params![id, name, color, icon, position, org, owner, incognito, updated_at, updated_at],
        )?;
        for (at, (child, child_path)) in children.iter().enumerate() {
            db.execute(
                "INSERT OR REPLACE INTO sidebar_folder_items (item_key, folder_id, position) VALUES (?, ?, ?)",
                params![format!("project:{}", js::to_string(child_path)), id, at as i64],
            )?;
            db.execute(
                "UPDATE projects SET parent_id = NULL, merge_mode = 'separa' WHERE id = ?",
                [child],
            )?;
        }
        db.execute("UPDATE projects SET archived = 1 WHERE id = ?", [id])?;
        containers.push(Container {
            path: path.clone(),
            folder: js::to_string(id),
        });
    }
    if !containers.is_empty() {
        rewrite_ui_state(db, &containers, now)?;
    }
    Ok(containers.len())
}

/// `markProvisionalNames`: marks 'auto' the old chats whose name is certainly
/// the start of their first message. Names stay as they are. Returns how many.
fn mark_provisional_names(db: &Connection) -> Result<usize> {
    let mut statement = db.prepare("SELECT id, name, session_key FROM topics WHERE name_source = 'user' AND length(name) <= 45 AND instr(name, ' ') > 0")?;
    let chats = statement
        .query_map([], |r| Ok((cell(r, 0)?, cell(r, 1)?, cell(r, 2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut first = db.prepare("SELECT content FROM messages WHERE session_key = ? AND role = 'user' ORDER BY sort_order, timestamp LIMIT 1")?;
    let mut mark = db.prepare("UPDATE topics SET name_source = 'auto' WHERE id = ?")?;
    let mut marked = 0;
    for (id, name, session_key) in chats {
        let mut rows = first.query([&session_key])?;
        let Some(row) = rows.next()? else { continue };
        let (Value::Text(name), Value::Text(message)) = (name, cell(row, 0)?) else {
            continue;
        };
        if !is_provisional_name(&name, &message) {
            continue;
        }
        mark.execute([&id])?;
        marked += 1;
    }
    Ok(marked)
}

/// `ownWords` of `shared/chat-name.ts`: what the person wrote, without what the
/// composer wraps around it. Mentions are read by the caller.
pub fn own_words(content: &str) -> String {
    const OPEN: &str = "[Context files]";
    const CLOSE: &str = "[/Context files]";
    let mut text = String::new();
    let mut rest = content;
    while let Some(start) = rest.find(OPEN) {
        let after = &rest[start + OPEN.len()..];
        let Some(end) = after.find(CLOSE) else { break };
        text.push_str(&rest[..start]);
        rest = &after[end + CLOSE.len()..];
    }
    text.push_str(rest);

    // The line terminators of a JavaScript `^`/`$` with the `m` flag.
    let ends_line = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let attached = |line: &str| line.starts_with("[Attached file: ") && line.ends_with(']');
    let kept: String = text
        .split_inclusive(ends_line)
        .map(|piece| {
            let line = piece.trim_end_matches(ends_line);
            if attached(line) {
                &piece[line.len()..]
            } else {
                piece
            }
        })
        .collect();

    let mut own = kept.trim_matches(js::is_space);
    while own.starts_with('>') {
        match own.find(ends_line) {
            None => own = "",
            Some(at) if own[at..].starts_with('\n') => own = &own[at + 1..],
            Some(_) => break,
        }
    }
    own.trim_matches(js::is_space).to_string()
}

/// `provisionalName`: the first five words, at most 40 UTF-16 units.
fn provisional_name(text: &str) -> String {
    let mut without_links = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("http") {
        let tail = &rest[at + 4..];
        let address = tail
            .strip_prefix("s://")
            .or_else(|| tail.strip_prefix("://"))
            .filter(|a| a.starts_with(|c| !js::is_space(c)));
        match address {
            Some(address) => {
                without_links.push_str(&rest[..at]);
                rest = address.find(js::is_space).map_or("", |end| &address[end..]);
            }
            None => {
                without_links.push_str(&rest[..at + 4]);
                rest = tail;
            }
        }
    }
    without_links.push_str(rest);
    without_links.retain(|c| !"#*_`~[]()".contains(c));
    let mut name = without_links
        .split(js::is_space)
        .filter(|w| !w.is_empty())
        .take(5)
        .collect::<Vec<_>>()
        .join(" ");
    let units = js::utf16(&name);
    if units.len() > 40 {
        let cut = String::from_utf16_lossy(&units[..40]);
        name = format!("{}\u{2026}", cut.trim_matches(js::is_space));
    }
    let mut chars = name.chars();
    match chars.next() {
        // `charAt(0)` of an astral character is half of it: nothing changes.
        Some(first) if first.len_utf16() == 1 => first.to_uppercase().chain(chars).collect(),
        _ => name,
    }
}

/// A name without what may differ between two spellings of the same one.
fn bare(name: &str) -> String {
    let text: String = name
        .nfc()
        .map(|c| if matches!(c, '\u{2018}' | '\u{2019}') { '\'' } else { c })
        .collect();
    let trimmed = text.trim_end_matches(js::is_space);
    let dotless = trimmed
        .strip_suffix('\u{2026}')
        .or_else(|| trimmed.strip_suffix("..."))
        .unwrap_or(&text);
    dotless
        .split(js::is_space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// `isProvisionalName`: whether a name is certainly the machine's.
fn is_provisional_name(name: &str, first_message: &str) -> bool {
    let text = own_words(first_message);
    let made = provisional_name(&text);
    if !made.contains(' ') || bare(name) != bare(&made) {
        return false;
    }
    let mut lines = text.split('\n').filter(|l| !l.trim_matches(js::is_space).is_empty());
    match (lines.next(), lines.next()) {
        (Some(first), Some(_)) => bare(first) != bare(name),
        _ => true,
    }
}

/// A column of `messages` that may be stored as zstd: `None` for NULL, an error
/// for a blob that does not decompress.
pub fn decode_col(v: &Value) -> Result<Option<String>> {
    Ok(match v {
        Value::Null => None,
        Value::Text(s) => Some(s.clone()),
        Value::Blob(b) => Some(String::from_utf8_lossy(&zstd::stream::decode_all(&b[..])?).into()),
        other => Some(js::to_string(other)),
    })
}

/// `projectIdForPath` of `shared/board-base.ts`: the folder name and a djb2 hash
/// over UTF-16 code units, six base-36 digits.
pub(crate) fn project_id_for_path(path: &str) -> String {
    let dir = path
        .trim_end_matches(['\\', '/'])
        .rsplit(['\\', '/'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("project");
    let hash = path.encode_utf16().fold(0i32, |h, c| {
        h.wrapping_shl(5).wrapping_sub(h).wrapping_add(i32::from(c))
    });
    let mut n = hash.unsigned_abs();
    let mut digits = Vec::new();
    loop {
        digits.push(char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    let digits: String = digits.into_iter().rev().take(6).collect();
    format!("{dir}-{digits}")
}

fn values(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let rows = statement.query_map(args, |r| cell(r, 0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Gives the Topics repository's own board its kickoff rules. Only a board whose
/// rules are still NULL is written.
fn seed_topics_app_kickoff_rules(db: &Connection) -> Result<()> {
    for path in values(
        db,
        "SELECT path FROM projects WHERE slug = 'topics-app'",
        [],
    )? {
        let Value::Text(path) = path else {
            return Err(Error::Other("a project path is not text".into()));
        };
        let board = project_id_for_path(&path);
        let aliases = values(
            db,
            "SELECT old_id FROM board_aliases WHERE new_id = ?",
            [&board],
        )?;
        for id in std::iter::once(Value::Text(board)).chain(aliases) {
            db.execute(
                "INSERT OR IGNORE INTO board_settings (project_id) VALUES (?)",
                [&id],
            )?;
            db.execute(
                "UPDATE board_settings SET kickoff_rules = ? WHERE project_id = ? AND kickoff_rules IS NULL",
                params![KICKOFF_RULES, id],
            )?;
        }
    }
    Ok(())
}

/// `restrictMachineLikeDevices` of `scripts/lib/db/node-scope.ts`: every credential
/// that never showed a person's hand becomes a node credential.
fn restrict_machine_like_devices(db: &Connection, now: i64) -> Result<Vec<(String, String)>> {
    let mut statement = db.prepare(
        "SELECT d.id, d.name FROM devices d
      WHERE d.revoked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM node_devices n WHERE n.device_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM screen_devices s WHERE s.device_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM push_subscriptions p WHERE p.auth_device_id = d.id)
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.author_device_id = d.id)",
    )?;
    let rows: Vec<(Value, Value)> = statement
        .query_map([], |r| Ok((cell(r, 0)?, cell(r, 1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    for (id, _) in &rows {
        db.execute(
            "INSERT OR IGNORE INTO node_devices (device_id, machine_id, created_at, origin) VALUES (?, ?, ?, ?)",
            params![id, Value::Null, now, "migrated"],
        )?;
    }
    Ok(rows
        .iter()
        .map(|(id, name)| (js::to_string(id), js::to_string(name)))
        .collect())
}

/// One column with every tool cost scaled so that the tools add up to at most
/// `total`, or `None` when it needs no change. Text stays text, a blob stays a
/// blob (zstd level 3).
fn scaled_column(raw: &Value, total: f64, in_block: bool) -> Result<Option<Value>> {
    // Unreadable (corrupt blob, invalid JSON): the row stays as it is.
    let Ok(Some(text)) = decode_col(raw) else {
        return Ok(None);
    };
    if !text.contains("\"costCents\"") {
        return Ok(None);
    }
    let scaled = js::on_stack_for(&text, || scaled_json(&text, total, in_block));
    let Some(json) = scaled else {
        return Ok(None);
    };
    Ok(Some(match raw {
        Value::Text(_) => Value::Text(json),
        _ => Value::Blob(zstd::bulk::compress(json.as_bytes(), 3)?),
    }))
}

/// The JSON of [`scaled_column`]: parsed, scaled and written back.
fn scaled_json(text: &str, total: f64, in_block: bool) -> Option<String> {
    let Some(Json::Array(mut entries)) = js::parse(text) else {
        return None;
    };
    // Where an entry keeps its cost: on itself, or on the `toolCall` of a block.
    fn cost(entry: &mut Json, in_block: bool) -> Option<&mut f64> {
        let holder = if in_block {
            entry.get_mut("toolCall")?
        } else {
            entry
        };
        match holder.get_mut("costCents")? {
            Json::Number(n) => Some(n),
            _ => None,
        }
    }
    let sum: f64 = entries
        .iter_mut()
        .filter_map(|e| cost(e, in_block).map(|c| *c))
        .fold(0.0, |a, b| a + b);
    if sum <= total {
        return None;
    }
    for entry in &mut entries {
        if let Some(c) = cost(entry, in_block) {
            *c = (*c * total / sum).trunc();
        }
    }
    Some(Json::Array(entries).stringify())
}

/// The per-tool costs of the 5.5 reprice, back under the message total. Returns
/// the number of messages written.
fn truncate_tool_costs_to_total(db: &Connection) -> Result<usize> {
    let ids = values(
        db,
        "SELECT id FROM messages
      WHERE cost_cents_before_reprice IS NOT NULL AND cost_cents > 0
        AND (tool_calls IS NOT NULL OR blocks IS NOT NULL)",
        [],
    )?;
    let mut read =
        db.prepare("SELECT cost_cents, tool_calls, blocks FROM messages WHERE id = ?")?;
    let mut write_tool_calls = db.prepare("UPDATE messages SET tool_calls = ? WHERE id = ?")?;
    let mut write_blocks = db.prepare("UPDATE messages SET blocks = ? WHERE id = ?")?;
    let mut changed = 0;
    for id in ids {
        let (total, tool_calls, blocks): (Value, Value, Value) =
            read.query_row([&id], |r| Ok((cell(r, 0)?, cell(r, 1)?, cell(r, 2)?)))?;
        let total = js::to_number(&total);
        let tool_calls = scaled_column(&tool_calls, total, false)?;
        let blocks = scaled_column(&blocks, total, true)?;
        if let Some(v) = &tool_calls {
            write_tool_calls.execute(params![v, id])?;
        }
        if let Some(v) = &blocks {
            write_blocks.execute(params![v, id])?;
        }
        changed += usize::from(tool_calls.is_some() || blocks.is_some());
    }
    Ok(changed)
}

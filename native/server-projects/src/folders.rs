//! `server/routes/sidebar-folders.ts`, `server/services/sidebar-folders.ts` and
//! the rules of `shared/sidebar-folders.ts`: the sidebar's folders, an entity of
//! their own with no directory on disk.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use topics_server_system_around::api::strip_ctrl;

use crate::{by_column, visibility, Outcome, Reply, Request};

/// Folder, subfolder, then the project: never a third folder level.
const MAX_DEPTH: usize = 2;
const NAME_MAX: usize = 200;
const ICON_MAX: usize = 16;
const KEY_MAX: usize = 4096;
const ITEMS_MAX: usize = 500;
const BASE: &str = "/api/sidebar-folders";

#[derive(Clone, PartialEq, Debug)]
struct Folder {
    id: String,
    name: String,
    color: Option<String>,
    icon: Option<String>,
    parent: Option<String>,
    open: bool,
    position: i64,
}

#[derive(Clone, PartialEq, Debug)]
struct Item {
    key: String,
    folder: String,
    position: i64,
}

#[derive(Clone, Default, Debug)]
struct Tree {
    folders: Vec<Folder>,
    items: Vec<Item>,
}

#[derive(Clone, PartialEq, Debug)]
enum Entry {
    Folder(String),
    Item(String),
}

impl Tree {
    /// What a container holds, in the person's order. The root stores folders only.
    fn entries(&self, folder: Option<&str>) -> Vec<Entry> {
        let mut entries: Vec<(i64, &str, Entry)> = self
            .folders
            .iter()
            .filter(|f| f.parent.as_deref() == folder)
            .map(|f| (f.position, f.id.as_str(), Entry::Folder(f.id.clone())))
            .collect();
        if let Some(folder) = folder {
            entries.extend(self.items.iter().filter(|i| i.folder == folder).map(|i| (i.position, i.key.as_str(), Entry::Item(i.key.clone()))));
        }
        entries.sort_by(|a, b| (a.0, a.1).cmp(&(b.0, b.1)));
        entries.into_iter().map(|e| e.2).collect()
    }

    fn folder(&self, id: &str) -> Option<&Folder> {
        self.folders.iter().find(|f| f.id == id)
    }

    /// The folders from the top one down to `id`.
    fn path(&self, id: &str) -> Vec<&str> {
        let mut out: Vec<&str> = Vec::new();
        let mut at = self.folder(id);
        while let Some(folder) = at.filter(|f| !out.contains(&f.id.as_str())) {
            out.insert(0, &folder.id);
            at = folder.parent.as_deref().and_then(|p| self.folder(p));
        }
        out
    }

    fn height(&self, id: &str, depth: usize) -> usize {
        if depth > self.folders.len() {
            return depth;
        }
        let children = self.folders.iter().filter(|f| f.parent.as_deref() == Some(id));
        children.map(|f| 1 + self.height(&f.id, depth + 1)).max().unwrap_or(1)
    }

    /// `refuseFolderParent`: `id` is `None` for a folder that does not exist yet.
    fn refuse_parent(&self, id: Option<&str>, parent: Option<&str>) -> Option<&'static str> {
        if id.is_some_and(|id| self.folder(id).is_none()) {
            return Some("unknown_folder");
        }
        let parent = parent?;
        if self.folder(parent).is_none() {
            return Some("unknown_folder");
        }
        let above = self.path(parent);
        if id.is_some_and(|id| above.contains(&id)) {
            return Some("cycle");
        }
        (above.len() + id.map_or(1, |id| self.height(id, 0)) > MAX_DEPTH).then_some("too_deep")
    }

    /// `moveEntry`.
    fn moved(&self, entry: &Entry, folder: Option<&str>, before: Option<&Entry>) -> Result<Tree, &'static str> {
        match entry {
            Entry::Folder(id) => {
                if let Some(refusal) = self.refuse_parent(Some(id), folder) {
                    return Err(refusal);
                }
            }
            Entry::Item(_) => {
                if folder.is_some_and(|f| self.folder(f).is_none()) {
                    return Err("unknown_folder");
                }
            }
        }
        let mut order: Vec<Entry> = self.entries(folder).into_iter().filter(|e| e != entry).collect();
        let at = before.and_then(|b| order.iter().position(|e| e == b)).unwrap_or(order.len());
        order.insert(at, entry.clone());
        let position_of = |wanted: Entry| order.iter().position(|e| *e == wanted).map_or(-1, |p| p as i64);
        let mut next = self.clone();
        for f in &mut next.folders {
            if *entry == Entry::Folder(f.id.clone()) {
                f.parent = folder.map(str::to_owned);
            }
            if f.parent.as_deref() == folder {
                f.position = position_of(Entry::Folder(f.id.clone()));
            }
        }
        for i in &mut next.items {
            if Some(i.folder.as_str()) == folder {
                i.position = position_of(Entry::Item(i.key.clone()));
            }
        }
        if let Entry::Item(key) = entry {
            next.items.retain(|i| i.key != *key);
            if let Some(folder) = folder {
                next.items.push(Item { key: key.clone(), folder: folder.to_owned(), position: position_of(entry.clone()) });
            }
        }
        Ok(next)
    }

    /// `removeFolder`: what it held goes one level up, in its place.
    fn without(&self, id: &str) -> Tree {
        let Some(parent) = self.folder(id).map(|f| f.parent.clone()) else { return self.clone() };
        let inside = self.entries(Some(id));
        let order: Vec<Entry> = self
            .entries(parent.as_deref())
            .into_iter()
            .flat_map(|e| {
                if e == Entry::Folder(id.to_owned()) {
                    inside.iter().filter(|i| parent.is_some() || matches!(i, Entry::Folder(_))).cloned().collect()
                } else {
                    vec![e]
                }
            })
            .collect();
        let position_of = |wanted: Entry| order.iter().position(|e| *e == wanted).map_or(-1, |p| p as i64);
        let mut next = self.clone();
        next.folders.retain(|f| f.id != id);
        for f in &mut next.folders {
            if f.parent.as_deref() == Some(id) {
                f.parent.clone_from(&parent);
            }
            if f.parent == parent {
                f.position = position_of(Entry::Folder(f.id.clone()));
            }
        }
        next.items.retain(|i| parent.is_some() || i.folder != id);
        for i in &mut next.items {
            if i.folder == id {
                i.folder = parent.clone().unwrap_or_default();
            }
            if Some(&i.folder) == parent.as_ref() {
                i.position = position_of(Entry::Item(i.key.clone()));
            }
        }
        next
    }
}

fn load(db: &Connection) -> rusqlite::Result<Tree> {
    let folders = db
        .prepare("SELECT id, name, color, icon, parent_id, is_open, position FROM sidebar_folders ORDER BY position, id")?
        .query_map([], |r| {
            Ok(Folder {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                icon: r.get(3)?,
                parent: r.get(4)?,
                open: r.get::<_, i64>(5)? == 1,
                position: r.get(6)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let items = db
        .prepare("SELECT item_key, folder_id, position FROM sidebar_folder_items ORDER BY position, item_key")?
        .query_map([], |r| Ok(Item { key: r.get(0)?, folder: r.get(1)?, position: r.get(2)? }))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Tree { folders, items })
}

fn write_structure(db: &Connection, prev: &Tree, next: &Tree) -> rusqlite::Result<()> {
    let now = crate::js::now_iso();
    for f in &next.folders {
        if prev.folder(&f.id).is_some_and(|was| was.parent == f.parent && was.position == f.position) {
            continue;
        }
        db.execute("UPDATE sidebar_folders SET parent_id = ?, position = ?, updated_at = ? WHERE id = ?", params![f.parent, f.position, now, f.id])?;
    }
    for f in prev.folders.iter().filter(|f| next.folder(&f.id).is_none()) {
        db.execute("DELETE FROM sidebar_folders WHERE id = ?", [&f.id])?;
    }
    for i in prev.items.iter().filter(|i| !next.items.iter().any(|n| n.key == i.key)) {
        db.execute("DELETE FROM sidebar_folder_items WHERE item_key = ?", [&i.key])?;
    }
    for i in next.items.iter().filter(|i| !prev.items.contains(i)) {
        db.execute("INSERT OR REPLACE INTO sidebar_folder_items (item_key, folder_id, position) VALUES (?, ?, ?)", params![i.key, i.folder, i.position])?;
    }
    Ok(())
}

/// A chat with no project, not archived.
fn loose_chat(db: &Connection, id: &str) -> rusqlite::Result<bool> {
    db.prepare("SELECT 1 FROM topics WHERE id = ? AND (project_path IS NULL OR project_path = '')")?.exists([id])
}

fn can_be_filed(db: &Connection, key: &str) -> rusqlite::Result<bool> {
    match key.strip_prefix("project:") {
        Some(path) => Ok(!path.is_empty()),
        None => loose_chat(db, key),
    }
}

/// `shownTree`: the rows the caller can see; the others stay stored.
fn shown(db: &Connection, request: &Request) -> rusqlite::Result<Value> {
    let tree = load(db)?;
    let viewer = visibility::viewer(db, request.device_id)?;
    let mut items = Vec::new();
    for item in &tree.items {
        let seen = match item.key.strip_prefix("project:") {
            Some(path) => by_column(db, "path", path)?.is_none_or(|p| p["archived"] != true && viewer.sees(&p)),
            None => db
                .prepare("SELECT 1 FROM topics WHERE id = ? AND archived = 0 AND (project_path IS NULL OR project_path = '')")?
                .exists([&item.key])?,
        };
        if seen {
            items.push(json!({ "key": item.key, "folderId": item.folder, "position": item.position }));
        }
    }
    let folders: Vec<Value> = tree
        .folders
        .iter()
        .map(|f| json!({ "id": f.id, "name": f.name, "color": f.color, "icon": f.icon, "parentId": f.parent, "open": f.open, "position": f.position }))
        .collect();
    Ok(json!({ "folders": folders, "items": items }))
}

fn changed(db: &Connection, request: &Request, status: u16, folder_id: Option<&str>) -> rusqlite::Result<Outcome> {
    let mut body = shown(db, request)?;
    if let Some(id) = folder_id {
        body["folderId"] = json!(id);
    }
    let frames = vec![json!({ "type": "sidebar-folders:updated" })];
    Ok(Outcome { frames, ..Reply::json(status, body).into() })
}

fn refuse(status: u16, message: &str) -> rusqlite::Result<Outcome> {
    Ok(Reply::error(status, message).into())
}

fn refused(reason: &str) -> rusqlite::Result<Outcome> {
    refuse(if reason == "unknown_folder" { 404 } else { 409 }, &format!("cannot move the folder: {reason}"))
}

/// The cosmetic fields of a create or a patch.
#[derive(Default)]
struct Looks {
    name: Option<String>,
    color: Option<Option<String>>,
    icon: Option<Option<String>>,
    open: Option<bool>,
}

fn looks(body: &Value) -> Result<Looks, String> {
    let mut patch = Looks::default();
    if let Some(name) = body.get("name") {
        let name = strip_ctrl(name).filter(|n| !n.is_empty()).ok_or("name required")?;
        if name.encode_utf16().count() > NAME_MAX {
            return Err(format!("name too long (max {NAME_MAX})"));
        }
        patch.name = Some(name);
    }
    if let Some(color) = body.get("color") {
        let value = strip_ctrl(color);
        let valid = value.as_deref().is_some_and(|c| c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit()));
        if !color.is_null() && !valid {
            return Err("color must be #RRGGBB or null".to_owned());
        }
        patch.color = Some(value.filter(|_| !color.is_null()));
    }
    if let Some(icon) = body.get("icon") {
        let value = strip_ctrl(icon).filter(|v| !v.is_empty());
        if !icon.is_null() && value.is_none() {
            return Err("icon cannot be empty (use null to clear)".to_owned());
        }
        if value.as_ref().is_some_and(|v| v.encode_utf16().count() > ICON_MAX) {
            return Err(format!("icon too long (max {ICON_MAX})"));
        }
        patch.icon = Some(value.filter(|_| !icon.is_null()));
    }
    if let Some(open) = body.get("open") {
        patch.open = Some(open.as_bool().ok_or("open must be a boolean")?);
    }
    Ok(patch)
}

fn entry(raw: Option<&Value>) -> Option<Entry> {
    let raw = raw?;
    let text = |key: &str| raw.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
    text("folder")
        .map(|id| Entry::Folder(id.to_owned()))
        .or_else(|| text("item").filter(|k| k.len() <= KEY_MAX).map(|k| Entry::Item(k.to_owned())))
}

/// `Ok(None)` for a parent that is named but is not a string.
fn parent_of(body: &Value, key: &str) -> Option<Option<String>> {
    match body.get(key) {
        None | Some(Value::Null) => Some(None),
        Some(value) => value.as_str().map(|s| Some(s.to_owned())),
    }
}

fn create(db: &Connection, request: &Request, body: &Value) -> rusqlite::Result<Outcome> {
    let patch = match looks(body) {
        Ok(patch) => patch,
        Err(error) => return refuse(400, &error),
    };
    let Some(name) = patch.name else { return refuse(400, "name required") };
    let Some(parent) = parent_of(body, "parentId") else { return refuse(400, "parentId must be a folder id or null") };
    let wanted = body.get("items").cloned().unwrap_or_else(|| json!([]));
    let mut items = Vec::new();
    let Some(list) = wanted.as_array().filter(|l| l.len() <= ITEMS_MAX) else { return refuse(400, "items must be projects or chats with no project") };
    for key in list {
        match key.as_str().filter(|k| k.len() <= KEY_MAX) {
            Some(key) if can_be_filed(db, key)? => items.push(key.to_owned()),
            _ => return refuse(400, "items must be projects or chats with no project"),
        }
    }
    let tree = load(db)?;
    if let Some(reason) = tree.refuse_parent(None, parent.as_deref()) {
        return refused(reason);
    }
    let id: String = db.query_row("SELECT lower(hex(randomblob(16)))", [], |r| r.get(0))?;
    let now = crate::js::now_iso();
    // «New folder» on a filed row: the folder takes the row's place among its siblings.
    let takes_place_of = items
        .first()
        .filter(|key| parent.is_some() && tree.items.iter().any(|i| i.key == **key && Some(&i.folder) == parent.as_ref()))
        .map(|key| Entry::Item(key.clone()));
    db.execute_batch("SAVEPOINT folder")?;
    let write = || -> rusqlite::Result<()> {
        db.execute(
            "INSERT INTO sidebar_folders (id, name, color, icon, parent_id, is_open, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)",
            params![id, name, patch.color.clone().flatten(), patch.icon.clone().flatten(), parent, now, now],
        )?;
        let made = load(db)?;
        let mut next = made.moved(&Entry::Folder(id.clone()), parent.as_deref(), takes_place_of.as_ref()).map_err(|_| rusqlite::Error::InvalidQuery)?;
        for key in &items {
            next = next.moved(&Entry::Item(key.clone()), Some(&id), None).map_err(|_| rusqlite::Error::InvalidQuery)?;
        }
        write_structure(db, &made, &next)
    };
    match write() {
        Ok(()) => db.execute_batch("RELEASE folder")?,
        Err(error) => {
            db.execute_batch("ROLLBACK TO folder; RELEASE folder")?;
            return Err(error);
        }
    }
    changed(db, request, 201, Some(&id))
}

fn update(db: &Connection, request: &Request, id: &str, body: &Value) -> rusqlite::Result<Outcome> {
    let patch = match looks(body) {
        Ok(patch) => patch,
        Err(error) => return refuse(400, &error),
    };
    let was = db
        .query_row("SELECT name, color, icon, is_open FROM sidebar_folders WHERE id = ?", [id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<String>>(2)?, r.get::<_, i64>(3)? == 1))
        })
        .optional()?;
    let Some(was) = was else { return refuse(404, "Folder not found") };
    db.execute(
        "UPDATE sidebar_folders SET name = ?, color = ?, icon = ?, is_open = ?, updated_at = ? WHERE id = ?",
        params![patch.name.unwrap_or(was.0), patch.color.unwrap_or(was.1), patch.icon.unwrap_or(was.2), patch.open.unwrap_or(was.3), crate::js::now_iso(), id],
    )?;
    changed(db, request, 200, None)
}

/// The routes of `/api/sidebar-folders`; `None` for anything else.
pub(crate) fn handle(db: &Connection, request: &Request) -> Option<rusqlite::Result<Outcome>> {
    let rest = request.path.strip_prefix(BASE)?;
    let body = || -> Value { serde_json::from_slice(request.body).unwrap_or(Value::Null) };
    let with_body = |run: &dyn Fn(Value) -> rusqlite::Result<Outcome>| {
        let body = body();
        if body.is_object() { run(body) } else { refuse(400, "body required") }
    };
    Some(match (request.method, rest) {
        ("GET", "") => shown(db, request).map(|tree| Reply::ok(tree).into()),
        ("POST", "") => with_body(&|body| create(db, request, &body)),
        ("POST", "/move") => with_body(&|body| {
            let Some(moved) = entry(body.get("ref")) else { return refuse(400, "ref must be {folder} or {item}") };
            if let Entry::Item(key) = &moved {
                if !can_be_filed(db, key)? {
                    return refuse(400, "only projects and chats with no project go in a folder");
                }
            }
            let Some(folder) = parent_of(&body, "folderId") else { return refuse(400, "folderId must be a folder id or null") };
            let tree = load(db)?;
            match tree.moved(&moved, folder.as_deref(), entry(body.get("before")).as_ref()) {
                Ok(next) => {
                    write_structure(db, &tree, &next)?;
                    changed(db, request, 200, None)
                }
                Err(reason) => refused(reason),
            }
        }),
        (method, rest) => {
            let id = rest.strip_prefix('/').filter(|id| !id.is_empty() && !id.contains('/'))?;
            let id = crate::decode(id)?;
            match method {
                "PATCH" => with_body(&|body| update(db, request, &id, &body)),
                "DELETE" => (|| {
                    let tree = load(db)?;
                    if tree.folder(&id).is_none() {
                        return refuse(404, "Folder not found");
                    }
                    write_structure(db, &tree, &tree.without(&id))?;
                    changed(db, request, 200, None)
                })(),
                _ => return None,
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(id: &str, parent: Option<&str>, position: i64) -> Folder {
        Folder { id: id.to_owned(), name: id.to_owned(), color: None, icon: None, parent: parent.map(str::to_owned), open: true, position }
    }

    fn item(key: &str, folder: &str, position: i64) -> Item {
        Item { key: key.to_owned(), folder: folder.to_owned(), position }
    }

    fn tree() -> Tree {
        Tree {
            folders: vec![folder("a", None, 0), folder("sub", Some("a"), 1), folder("b", None, 1)],
            items: vec![item("project:/one", "a", 0), item("project:/two", "a", 2), item("chat", "sub", 0)],
        }
    }

    #[test]
    fn two_levels_and_no_cycle() {
        let tree = tree();
        assert_eq!(tree.refuse_parent(None, Some("a")), None);
        assert_eq!(tree.refuse_parent(None, Some("sub")), Some("too_deep"));
        assert_eq!(tree.refuse_parent(Some("b"), Some("a")), None);
        assert_eq!(tree.refuse_parent(Some("a"), Some("b")), Some("too_deep"));
        assert_eq!(tree.refuse_parent(Some("a"), Some("sub")), Some("cycle"));
        assert_eq!(tree.refuse_parent(Some("a"), Some("nope")), Some("unknown_folder"));
    }

    #[test]
    fn moving_before_an_entry_and_deleting_a_folder() {
        let tree = tree();
        let moved = tree.moved(&Entry::Item("project:/two".into()), Some("a"), Some(&Entry::Item("project:/one".into()))).unwrap();
        assert_eq!(moved.entries(Some("a")), vec![Entry::Item("project:/two".into()), Entry::Item("project:/one".into()), Entry::Folder("sub".into())]);
        let without = tree.without("sub");
        assert_eq!(without.entries(Some("a")), vec![Entry::Item("project:/one".into()), Entry::Item("chat".into()), Entry::Item("project:/two".into())]);
        let flat = tree.without("a");
        assert_eq!(flat.entries(None), vec![Entry::Folder("sub".into()), Entry::Folder("b".into())]);
        assert_eq!(flat.items.len(), 1);
    }
}

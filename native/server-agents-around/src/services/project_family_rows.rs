//! The `projects` table as family rows (`server/services/project-family-rows.ts`).
//! Reads only; a schema without the table or the columns means no family.

use rusqlite::types::Value as Sql;
use rusqlite::Connection;

use crate::ports::MergeModes;

#[derive(Debug, Clone, PartialEq)]
pub struct FamilyRow {
    pub id: String,
    pub name: Option<String>,
    pub path: String,
    pub archived: bool,
    pub parent_id: Option<String>,
    pub merge_mode: String,
}

fn text(v: Sql) -> Option<String> {
    match v {
        Sql::Text(s) => Some(s),
        Sql::Integer(i) => Some(i.to_string()),
        _ => None,
    }
}

pub fn load_family_rows(db: &Connection, modes: &dyn MergeModes) -> Vec<FamilyRow> {
    let read = || -> rusqlite::Result<Vec<FamilyRow>> {
        db.prepare("SELECT id, name, path, archived, parent_id, merge_mode FROM projects")?
            .query_map([], |r| {
                let merge = text(r.get(5)?).filter(|m| modes.is_merge_mode(m));
                Ok(FamilyRow {
                    id: text(r.get(0)?).unwrap_or_default(),
                    name: text(r.get(1)?),
                    path: text(r.get(2)?).unwrap_or_default(),
                    archived: matches!(r.get(3)?, Sql::Integer(1)) || matches!(r.get(3)?, Sql::Real(f) if f == 1.0),
                    parent_id: text(r.get(4)?),
                    merge_mode: merge.unwrap_or_else(|| "accorpa".into()),
                })
            })?
            .collect()
    };
    read().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Modes;
    impl MergeModes for Modes {
        fn is_merge_mode(&self, v: &str) -> bool {
            v == "accorpa" || v == "separa"
        }
    }

    #[test]
    fn tolerant_of_an_old_schema() {
        let db = Connection::open_in_memory().expect("memory db");
        assert!(load_family_rows(&db, &Modes).is_empty());
        db.execute_batch(
            "CREATE TABLE projects(id TEXT, name TEXT, path TEXT, archived INTEGER, parent_id TEXT, merge_mode TEXT);
             INSERT INTO projects VALUES('a',NULL,'/p',1,NULL,'junk')",
        )
        .expect("rows");
        let rows = load_family_rows(&db, &Modes);
        assert_eq!((rows[0].archived, rows[0].merge_mode.as_str(), rows[0].name.clone()), (true, "accorpa", None));
    }
}

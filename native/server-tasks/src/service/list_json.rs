//! Cards straight to JSON text, as `JSON.stringify` writes them: no object is
//! built for a card that only travels to the client.

use serde::ser::{Error as _, Impossible, SerializeMap};
use serde::{Serialize, Serializer};
use serde_json::error::Error;
use serde_json::ser::Formatter;
use topics_server_core::js;

use crate::api::{Result, Task, TaskError};

/// The last integer a JavaScript number tells from the next one.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// The numbers of `JSON.stringify`: `1` for `1.0`, doubles past 2^53.
struct JsNumbers;

impl Formatter for JsNumbers {
    fn write_f64<W: ?Sized + std::io::Write>(&mut self, out: &mut W, n: f64) -> std::io::Result<()> {
        out.write_all(js::number(n).as_bytes())
    }
    fn write_i64<W: ?Sized + std::io::Write>(&mut self, out: &mut W, n: i64) -> std::io::Result<()> {
        if n.unsigned_abs() > MAX_SAFE_INTEGER {
            return self.write_f64(out, n as f64);
        }
        write!(out, "{n}")
    }
    fn write_u64<W: ?Sized + std::io::Write>(&mut self, out: &mut W, n: u64) -> std::io::Result<()> {
        if n > MAX_SAFE_INTEGER {
            return self.write_f64(out, n as f64);
        }
        write!(out, "{n}")
    }
}

fn write_json<T: Serialize + ?Sized>(out: &mut Vec<u8>, value: &T) -> std::result::Result<(), Error> {
    value.serialize(&mut serde_json::Serializer::with_formatter(out, JsNumbers))
}

/// Writes one card without the `omitted` fields. Nothing else is a card.
struct Card<'a> {
    out: &'a mut Vec<u8>,
    omitted: &'a [&'a str],
    first: bool,
    /// The value of the key just read is not written.
    skip: bool,
}

/// `Task` flattens its question fields, so serde writes a card as a map, not as a struct.
impl SerializeMap for Card<'_> {
    type Ok = ();
    type Error = Error;

    fn serialize_key<T: Serialize + ?Sized>(&mut self, key: &T) -> std::result::Result<(), Error> {
        let mark = self.out.len();
        if !self.first {
            self.out.push(b',');
        }
        let quote = self.out.len();
        write_json(self.out, key)?;
        // Between the quotes: a field name of ours, nothing in it is escaped.
        let name = &self.out[quote + 1..self.out.len() - 1];
        self.skip = self.omitted.iter().any(|field| field.as_bytes() == name);
        if self.skip {
            self.out.truncate(mark);
        } else {
            self.first = false;
            self.out.push(b':');
        }
        Ok(())
    }

    fn serialize_value<T: Serialize + ?Sized>(&mut self, value: &T) -> std::result::Result<(), Error> {
        if self.skip {
            return Ok(());
        }
        write_json(self.out, value)
    }

    fn end(self) -> std::result::Result<(), Error> {
        self.out.push(b'}');
        Ok(())
    }
}

fn not_a_card<T>() -> std::result::Result<T, Error> {
    Err(Error::custom("a card is a struct"))
}

macro_rules! refuse_scalars {
    ($($name:ident: $t:ty),*) => { $(fn $name(self, _: $t) -> std::result::Result<(), Error> { not_a_card() })* };
}

impl Serializer for Card<'_> {
    type Ok = ();
    type Error = Error;
    type SerializeSeq = Impossible<(), Error>;
    type SerializeTuple = Impossible<(), Error>;
    type SerializeTupleStruct = Impossible<(), Error>;
    type SerializeTupleVariant = Impossible<(), Error>;
    type SerializeMap = Self;
    type SerializeStruct = Impossible<(), Error>;
    type SerializeStructVariant = Impossible<(), Error>;

    fn serialize_map(self, _: Option<usize>) -> std::result::Result<Self, Error> {
        self.out.push(b'{');
        Ok(self)
    }

    refuse_scalars! {
        serialize_bool: bool, serialize_i8: i8, serialize_i16: i16, serialize_i32: i32, serialize_i64: i64,
        serialize_u8: u8, serialize_u16: u16, serialize_u32: u32, serialize_u64: u64, serialize_f32: f32, serialize_f64: f64,
        serialize_char: char, serialize_str: &str, serialize_bytes: &[u8], serialize_unit_struct: &'static str
    }
    fn serialize_none(self) -> std::result::Result<(), Error> {
        not_a_card()
    }
    fn serialize_some<T: Serialize + ?Sized>(self, _: &T) -> std::result::Result<(), Error> {
        not_a_card()
    }
    fn serialize_unit(self) -> std::result::Result<(), Error> {
        not_a_card()
    }
    fn serialize_unit_variant(self, _: &'static str, _: u32, _: &'static str) -> std::result::Result<(), Error> {
        not_a_card()
    }
    fn serialize_newtype_struct<T: Serialize + ?Sized>(self, _: &'static str, _: &T) -> std::result::Result<(), Error> {
        not_a_card()
    }
    fn serialize_newtype_variant<T: Serialize + ?Sized>(self, _: &'static str, _: u32, _: &'static str, _: &T) -> std::result::Result<(), Error> {
        not_a_card()
    }
    fn serialize_seq(self, _: Option<usize>) -> std::result::Result<Self::SerializeSeq, Error> {
        not_a_card()
    }
    fn serialize_tuple(self, _: usize) -> std::result::Result<Self::SerializeTuple, Error> {
        not_a_card()
    }
    fn serialize_tuple_struct(self, _: &'static str, _: usize) -> std::result::Result<Self::SerializeTupleStruct, Error> {
        not_a_card()
    }
    fn serialize_tuple_variant(self, _: &'static str, _: u32, _: &'static str, _: usize) -> std::result::Result<Self::SerializeTupleVariant, Error> {
        not_a_card()
    }
    fn serialize_struct(self, _: &'static str, _: usize) -> std::result::Result<Self::SerializeStruct, Error> {
        not_a_card()
    }
    fn serialize_struct_variant(self, _: &'static str, _: u32, _: &'static str, _: usize) -> std::result::Result<Self::SerializeStructVariant, Error> {
        not_a_card()
    }
}

/// The JSON array of `tasks`, each without the `omitted` fields.
pub(crate) fn cards_json(tasks: &[Task], omitted: &[&str]) -> Result<String> {
    let mut out = vec![b'['];
    for (i, task) in tasks.iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        task.serialize(Card { out: &mut out, omitted, first: true, skip: false }).map_err(|e| TaskError::new("internal", e.to_string()))?;
    }
    out.push(b']');
    String::from_utf8(out).map_err(|e| TaskError::new("internal", e.to_string()))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::pure::board_feed::{to_project_list_task, PROJECT_LIST_OMITTED_TASK_FIELDS};

    #[test]
    fn the_text_is_that_of_the_objects() {
        let full = Task {
            id: "a".into(),
            text: "quote \" slash \\ line \n unit \u{1} and \u{1f600} \u{2028}".into(),
            kanban_order: 3.0,
            agent_cost_cents: 0.1,
            agent_ms: 9_007_199_254_740_993,
            wait_streak: 4,
            chat_id: Some("omitted".into()),
            human_ask_author: Some("agent".into()),
            ask_fields: serde_json::Map::from_iter([("humanAskShort".to_string(), json!("One table?"))]),
            past_delivery_branches: Some(vec!["omitted".into()]),
            blocked_by: Some(json!({ "id": "b", "archived": false, "n": -0.0, "big": 1e21 })),
            labels: vec![json!({ "label": "bug", "source": null })],
            last_actor_person_name: Some(None),
            ..Default::default()
        };
        let cards = [full, Task::default()];
        let objects: Vec<Value> = cards
            .iter()
            .map(|t| Value::Object(to_project_list_task(serde_json::to_value(t).expect("card").as_object().expect("object"))))
            .collect();
        assert_eq!(cards_json(&cards, &PROJECT_LIST_OMITTED_TASK_FIELDS).expect("text"), js::stringify(&Value::Array(objects)));
        assert_eq!(cards_json(&[], &[]).expect("text"), "[]");
    }
}

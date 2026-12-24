//! Where configured OpenAI-compatible endpoints live
//! (`server/services/direct-endpoint-store.ts`).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use super::api_provider_credentials::make_private_dir;
use super::js;
use crate::ports::{AtomicWrite, EndpointValidation};

const STORE_FILE: &str = "direct-endpoints.json";
const SECRETS_FILE: &str = "direct-endpoint-secrets.json";
/// `runtimeStatePath` of `server/lib/runtime-state.ts`.
const RUNTIME_STATE_FOLDER: &str = ".state";

fn secrets_directory(root: &Path) -> PathBuf {
    root.join(".topics-secrets")
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_str(&String::from_utf8_lossy(&fs::read(path).ok()?)).ok()
}

fn id_of(entry: &Value) -> Option<&str> {
    entry.get("id").and_then(Value::as_str)
}

/// The state file and the tokens beside it. Endpoints travel as the validator
/// of the shared module returns them.
pub struct DirectEndpointStore<'a> {
    pub root: &'a Path,
    pub validation: &'a dyn EndpointValidation,
    pub writer: &'a dyn AtomicWrite,
}

impl DirectEndpointStore<'_> {
    /// Every endpoint the file declares, in file order; invalid entries are dropped one by one.
    pub fn list(&self) -> Vec<Value> {
        let Some(Value::Array(parsed)) = read_json(&self.root.join(RUNTIME_STATE_FOLDER).join(STORE_FILE)) else {
            return Vec::new();
        };
        let mut out: Vec<Value> = Vec::new();
        for entry in &parsed {
            if let Some(endpoint) = self.validation.validate(entry) {
                if !out.iter().any(|seen| id_of(seen) == id_of(&endpoint)) {
                    out.push(endpoint);
                }
            }
        }
        out
    }

    pub fn get(&self, id: &str) -> Option<Value> {
        self.list().into_iter().find(|e| id_of(e) == Some(id))
    }

    fn write_all(&self, endpoints: &[Value]) -> io::Result<()> {
        let folder = self.root.join(RUNTIME_STATE_FOLDER);
        fs::create_dir_all(&folder)?;
        let text = serde_json::to_string_pretty(endpoints).map_err(io::Error::other)?;
        self.writer.write_file_atomic(&folder.join(STORE_FILE), text.as_bytes(), 0o600)
    }

    /// Insert or replace by id, keeping the position of one already there.
    pub fn save(&self, endpoint: Value) -> io::Result<Vec<Value>> {
        let mut endpoints = self.list();
        match endpoints.iter().position(|e| id_of(e) == id_of(&endpoint)) {
            Some(at) => endpoints[at] = endpoint,
            None => endpoints.push(endpoint),
        }
        self.write_all(&endpoints)?;
        Ok(endpoints)
    }

    /// Forget an endpoint and, with it, its token.
    pub fn delete(&self, id: &str) -> io::Result<Vec<Value>> {
        let endpoints: Vec<Value> = self.list().into_iter().filter(|e| id_of(e) != Some(id)).collect();
        self.write_all(&endpoints)?;
        self.delete_secret(id)?;
        Ok(endpoints)
    }

    fn secrets(&self) -> Map<String, Value> {
        let Some(Value::Object(mut parsed)) = read_json(&secrets_directory(self.root).join(SECRETS_FILE)) else {
            return Map::new();
        };
        parsed.retain(|_, token| token.as_str().is_some_and(|t| !js::trim(t).is_empty()));
        parsed
    }

    fn write_secrets(&self, secrets: Map<String, Value>) -> io::Result<()> {
        let dir = secrets_directory(self.root);
        make_private_dir(&dir)?;
        self.writer.write_file_atomic(&dir.join(SECRETS_FILE), Value::Object(secrets).to_string().as_bytes(), 0o600)
    }

    pub fn read_secret(&self, id: &str) -> Option<String> {
        self.secrets().get(id).and_then(Value::as_str).map(str::to_owned)
    }

    pub fn write_secret(&self, id: &str, token: &str) -> io::Result<()> {
        let mut secrets = self.secrets();
        secrets.insert(id.into(), token.into());
        self.write_secrets(secrets)
    }

    pub fn delete_secret(&self, id: &str) -> io::Result<()> {
        let mut secrets = self.secrets();
        if secrets.shift_remove(id).is_none() {
            return Ok(());
        }
        self.write_secrets(secrets)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::mac_bridge::tests::Scratch;
    use serde_json::json;

    struct HasId;
    impl EndpointValidation for HasId {
        fn validate(&self, input: &Value) -> Option<Value> {
            id_of(input).map(|_| input.clone())
        }
    }
    struct Plain;
    impl AtomicWrite for Plain {
        fn write_file_atomic(&self, path: &Path, data: &[u8], _: u32) -> io::Result<()> {
            fs::write(path, data)
        }
    }

    #[test]
    fn save_keeps_position_and_delete_forgets_the_token() {
        let root = Scratch::new("endpoints");
        let store = DirectEndpointStore { root: &root.0, validation: &HasId, writer: &Plain };
        assert!(store.list().is_empty());
        store.save(json!({"id":"a","n":1})).expect("save");
        store.save(json!({"id":"b"})).expect("save");
        store.save(json!({"id":"a","n":2})).expect("save");
        assert_eq!(store.list(), vec![json!({"id":"a","n":2}), json!({"id":"b"})]);
        store.write_secret("a", "t").expect("token");
        store.write_secret("b", "u").expect("token");
        assert_eq!(store.delete("a").expect("delete"), vec![json!({"id":"b"})]);
        assert_eq!((store.read_secret("a"), store.read_secret("b").as_deref()), (None, Some("u")));
        fs::write(root.0.join(".state/direct-endpoints.json"), "{bad").expect("damage");
        assert!(store.list().is_empty());
    }
}

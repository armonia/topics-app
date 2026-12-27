//! `POST|DELETE /api/machines/:id/model-token`: `server/routes/machines.ts` and
//! the two writers of `server/services/model-proxy.ts`. Only a file is written.

use std::fs;
use std::io::Write;
use std::path::Path;

use base64::Engine;
use rusqlite::{Connection, OptionalExtension};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{coded, error_response, json_answer, match_one, Answer, Env, Request};

/// A machine id is a file name here.
fn is_file_name(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(unix)]
fn restrict(path: &Path, mode: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(mode))
}

#[cfg(not(unix))]
fn restrict(_: &Path, _: u32) -> std::io::Result<()> {
    Ok(())
}

/// The plaintext is returned once; the file holds its hash.
fn mint(dir: &Path, file: &Path) -> std::io::Result<String> {
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|e| std::io::Error::other(e.to_string()))?;
    let token = format!("tmt_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(random));
    fs::create_dir_all(dir)?;
    restrict(dir, 0o700)?;
    let hash: String = Sha256::digest(token.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(file)?.write_all(format!("{hash}\n").as_bytes())?;
    restrict(file, 0o600)?;
    Ok(token)
}

pub(crate) fn route(db: &Connection, env: &Env, req: &Request) -> rusqlite::Result<Option<Answer>> {
    let Some(id) = match_one(req.pathname, "/api/machines/:id/model-token") else { return Ok(None) };
    if req.method != "POST" && req.method != "DELETE" {
        return Ok(None);
    }
    if !req.identity.owner {
        return Ok(Some(coded(403, "owner required", "owner_required")));
    }
    let machine = db
        .query_row("SELECT id, base_url FROM machines WHERE id = ?", [&id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()?;
    let Some((id, base_url)) = machine else { return Ok(Some(error_response(404, "Machine not found"))) };
    let delete = req.method == "DELETE";
    if !delete && base_url.is_none_or(|u| u.is_empty()) {
        return Ok(Some(error_response(400, "Only a paired node can have a model token")));
    }
    // Bun throws on such an id: its answer, not ours.
    if !is_file_name(&id) {
        return Ok(None);
    }
    let dir = env.state_dir.join("nodes");
    let file = dir.join(format!("{id}.model-token.sha256"));
    if delete {
        return Ok(match fs::remove_file(&file) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => None,
            _ => Some(json_answer(200, json!({ "ok": true }))),
        });
    }
    Ok(mint(&dir, &file).ok().map(|token| json_answer(200, json!({ "machineId": id, "token": token }))))
}

//! Token files of the machines this one delegates to (`server/services/node-client-token.ts`).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::util::{chmod, js_trim, make_dirs, node_join, write_with_mode};

fn is_file_name(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn node_token_path(state_dir: &str, machine_id: &str) -> Result<PathBuf, String> {
    if !is_file_name(machine_id) {
        return Err(format!("nodeTokenPath: machine id \"{machine_id}\" is not a file name"));
    }
    Ok(node_join(&[state_dir, "nodes", &format!("{machine_id}.token")]).into())
}

pub fn delegated_node_token_path(state_dir: &str, machine_id: &str, capability_id: &str) -> Result<PathBuf, String> {
    if !is_file_name(machine_id) || !is_file_name(capability_id) {
        return Err("delegatedNodeTokenPath: machine and capability ids must be file names".into());
    }
    Ok(node_join(&[state_dir, "nodes", "delegated", machine_id, &format!("{capability_id}.token")]).into())
}

fn read_token(file: &Path) -> Option<String> {
    let text = String::from_utf8_lossy(&fs::read(file).ok()?).into_owned();
    let value = js_trim(&text);
    let valid = (16..=1024).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
    valid.then(|| value.to_string())
}

pub fn read_node_token(state_dir: &str, machine_id: &str) -> Result<Option<String>, String> {
    Ok(read_token(&node_token_path(state_dir, machine_id)?))
}

pub fn read_delegated_node_token(state_dir: &str, machine_id: &str, capability_id: &str) -> Result<Option<String>, String> {
    Ok(read_token(&delegated_node_token_path(state_dir, machine_id, capability_id)?))
}

fn write_token(dir: &Path, file: &Path, token: &str) -> io::Result<()> {
    make_dirs(dir, 0o700)?;
    chmod(dir, 0o700)?;
    write_with_mode(file, format!("{token}\n").as_bytes(), 0o600, false)?;
    chmod(file, 0o600)
}

pub fn write_node_token(state_dir: &str, machine_id: &str, token: &str) -> Result<PathBuf, String> {
    let file = node_token_path(state_dir, machine_id)?;
    write_token(Path::new(&node_join(&[state_dir, "nodes"])), &file, token).map_err(|e| e.to_string())?;
    Ok(file)
}

pub fn write_delegated_node_token(state_dir: &str, machine_id: &str, capability_id: &str, token: &str) -> Result<PathBuf, String> {
    let file = delegated_node_token_path(state_dir, machine_id, capability_id)?;
    write_token(Path::new(&node_join(&[state_dir, "nodes", "delegated", machine_id])), &file, token).map_err(|e| e.to_string())?;
    Ok(file)
}

pub fn remove_delegated_node_token(state_dir: &str, machine_id: &str, capability_id: &str) -> Result<(), String> {
    let _ = fs::remove_file(delegated_node_token_path(state_dir, machine_id, capability_id)?);
    Ok(())
}

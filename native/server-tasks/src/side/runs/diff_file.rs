//! One file of a diff the board shows: its patch, or its bytes at one of the two
//! revisions (`server/services/task-diff-file.ts`).

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use topics_server_core::paths;

use super::diff_range::revs_of_range;
use super::text;
use crate::ports::RunPorts;

/// Per-file cap of a patch.
const DIFF_FILE_PATCH_CAP: usize = 2_000_000;
/// Patch headers with a path's own letters, not git's quoted octal.
pub const UNQUOTED_PATHS: [&str; 2] = ["-c", "core.quotePath=false"];
/// Bytes above this are refused before anything is read.
pub const DIFF_BLOB_CAP: u64 = 10 * 1024 * 1024;
const BLOB_DEADLINE: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct DiffFileTarget {
    pub cwd: String,
    pub range: String,
    pub live: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct FilePatch {
    pub path: String,
    pub patch: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PatchOptions {
    pub include_untracked: bool,
    pub full_context: bool,
    pub orig_path: Option<String>,
}

/// Relative, no `..`, no NUL.
fn is_listable(path: &str) -> bool {
    !path.is_empty() && !path.starts_with('/') && !Path::new(path).is_absolute() && !path.split(['\\', '/']).any(|p| p == "..") && !path.contains('\0')
}

pub fn git_diff_file_patch(ports: &dyn RunPorts, cwd: &str, range: &str, path: &str, options: &PatchOptions) -> Option<FilePatch> {
    let orig = options.orig_path.as_deref();
    if !is_listable(path) || orig.is_some_and(|o| !is_listable(o)) {
        return None;
    }
    let mut args: Vec<&str> = UNQUOTED_PATHS.to_vec();
    args.extend(["--literal-pathspecs", "diff"]);
    if options.full_context {
        args.push("-U100000");
    }
    args.extend([range, "--"]);
    args.extend(orig.filter(|o| !o.is_empty()));
    args.push(path);
    let mut patch = ports.run_git(cwd, &args, None).stdout;
    if patch.is_empty() && options.include_untracked {
        let others = ports.run_git(cwd, &["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", path], None).stdout;
        if others.split('\0').any(|o| o == path) {
            let [a, b] = UNQUOTED_PATHS;
            patch = ports.run_git(cwd, &[a, b, "diff", "--no-index", "--", "/dev/null", path], None).stdout;
        }
    }
    let truncated = text::len(&patch) > DIFF_FILE_PATCH_CAP;
    if truncated {
        patch = text::head(&patch, DIFF_FILE_PATCH_CAP).to_string();
    }
    Some(FilePatch { path: path.into(), patch, truncated })
}

/// What the route answers with. The bytes of a blob are read with [`read_blob`].
#[derive(Debug)]
pub enum BlobReply {
    Refused { status: u16, body: Value },
    /// A file of the worktree.
    File { headers: Vec<(&'static str, String)>, path: std::path::PathBuf, size: u64 },
    /// `git cat-file blob <spec>` in `cwd`.
    Blob { headers: Vec<(&'static str, String)>, cwd: String, spec: String, size: u64 },
}

fn refuse(status: u16, body: Value) -> BlobReply {
    BlobReply::Refused { status, body }
}

fn too_large(size: u64) -> BlobReply {
    refuse(413, json!({ "code": "too_large", "size": size }))
}

/// `blob` is one of the two revisions of the range as resolved now, or `worktree`.
pub fn serve_diff_blob(ports: &dyn RunPorts, target: Option<&DiffFileTarget>, path: &str, blob: &str) -> BlobReply {
    let Some(target) = target else { return refuse(409, json!({ "code": "stale_rev", "revs": null })) };
    if !is_listable(path) {
        return refuse(400, json!({ "code": "invalid_input" }));
    }
    let Some(mime) = ports.preview_mime(path) else { return refuse(415, json!({ "code": "unsupported_type" })) };
    let revs = revs_of_range(ports, &target.cwd, &target.range, target.live);
    let allowed = match &revs {
        Some(r) if blob == "worktree" => target.live && r.head.is_none(),
        Some(r) => blob == r.base || Some(blob) == r.head.as_deref(),
        None => false,
    };
    if !allowed {
        return refuse(409, json!({ "code": "stale_rev", "revs": revs }));
    }
    let size_header = |mut headers: Vec<(&'static str, String)>, size: u64| {
        headers.push(("Content-Length", size.to_string()));
        headers
    };
    let headers = vec![
        ("Content-Type", mime),
        ("X-Content-Type-Options", "nosniff".to_string()),
        // An SVG opened on its own can run script: here it is an inert picture.
        ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox".to_string()),
        ("Cache-Control", if blob == "worktree" { "no-store" } else { "private, max-age=31536000, immutable" }.to_string()),
    ];
    if blob == "worktree" {
        let inside = || {
            let real = paths::real(&paths::join(Path::new(&target.cwd), path)).ok()?;
            let root = paths::real(Path::new(&target.cwd)).ok()?;
            if !paths::is_inside(&real, &root) {
                return None;
            }
            let meta = std::fs::metadata(&real).ok()?;
            meta.is_file().then(|| (real, meta.len()))
        };
        return match inside() {
            None => refuse(404, json!({ "code": "not_found" })),
            Some((_, size)) if size > DIFF_BLOB_CAP => too_large(size),
            Some((path, size)) => BlobReply::File { headers: size_header(headers, size), path, size },
        };
    }
    let spec = format!("{blob}:{path}");
    let sized = ports.run_git(&target.cwd, &["cat-file", "-s", &spec], None);
    match (sized.code, text::trim(&sized.stdout).parse::<u64>()) {
        (0, Ok(size)) if size > DIFF_BLOB_CAP => too_large(size),
        (0, Ok(size)) => BlobReply::Blob { headers: size_header(headers, size), cwd: target.cwd.clone(), spec, size },
        _ => refuse(404, json!({ "code": "not_found" })),
    }
}

/// Exactly `size` bytes, or an error: a short body must not pass for a whole one.
pub fn read_blob(cwd: &str, spec: &str, size: u64) -> Result<Vec<u8>, String> {
    let mut child = Command::new("git")
        .args(["-C", cwd, "cat-file", "blob", spec])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;
    let mut out = child.stdout.take().ok_or("no stdout")?;
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let read = (&mut out).take(size + 1).read_to_end(&mut bytes);
        let _ = send.send(read.map(|_| bytes));
    });
    let read = receive.recv_timeout(BLOB_DEADLINE);
    if read.as_ref().map_or(true, |r| r.as_ref().map_or(true, |b| b.len() as u64 > size)) {
        let _ = child.kill();
    }
    let _ = child.wait();
    let bytes = read.map_err(|_| "git cat-file timed out".to_string())?.map_err(|e| e.to_string())?;
    if bytes.len() as u64 != size {
        return Err(format!("git cat-file delivered {} of {size} bytes", bytes.len()));
    }
    Ok(bytes)
}

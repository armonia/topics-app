//! The local CA that terminates api.anthropic.com. It is the same CA, in the
//! same files, the Bun server built: a new one would lose the trust the person
//! gave it. It carries a name constraint, so even a leaked key signs nothing
//! for any other site. The `openssl` binary builds it.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::INTERCEPTED_HOST;

const CA_DAYS: &str = "3650";
const LEAF_DAYS: &str = "397";
const RENEW_BEFORE_SECONDS: &str = "2592000";

pub struct Leaf {
    pub ca_certificate: PathBuf,
    pub certificate: PathBuf,
    pub key: PathBuf,
}

fn openssl(args: &[&str]) -> Result<(), String> {
    let program = ["/opt/homebrew/bin/openssl", "/usr/bin/openssl", "/usr/local/bin/openssl"]
        .into_iter()
        .find(|p| Path::new(p).exists())
        .unwrap_or("openssl");
    let done = Command::new(program).args(args).stdin(Stdio::null()).output().map_err(|e| format!("openssl: {e}"))?;
    if done.status.success() {
        return Ok(());
    }
    Err(format!("openssl {} failed: {}", args[0], String::from_utf8_lossy(&done.stderr).trim()))
}

fn still_valid(certificate: &Path) -> bool {
    certificate.exists() && openssl(&["x509", "-checkend", RENEW_BEFORE_SECONDS, "-noout", "-in", &text(certificate)]).is_ok()
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(unix)]
fn mode(path: &Path, bits: u32) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(bits))
}

#[cfg(not(unix))]
fn mode(_: &Path, _: u32) -> std::io::Result<()> {
    Ok(())
}

fn key_pair(out: &Path) -> Result<(), String> {
    openssl(&["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", &text(out)])?;
    mode(out, 0o600).map_err(|e| e.to_string())
}

/// The CA and the certificate of the intercepted host in `dir`, rebuilt only
/// when missing, expiring within 30 days, or no longer matching each other.
pub fn ensure_leaf(dir: &Path) -> Result<Leaf, String> {
    let io = |e: std::io::Error| e.to_string();
    fs::create_dir_all(dir).map_err(io)?;
    mode(dir, 0o700).map_err(io)?;
    let ca = dir.join("ca.pem");
    let ca_key = dir.join("ca-key.pem");
    if !still_valid(&ca) || !ca_key.exists() {
        let config = dir.join(".ca.configFile");
        fs::write(&config, format!(
            "[req]\ndistinguished_name = dn\nx509_extensions = v3_ca\nprompt = no\n[dn]\nCN = Topics External Proxy CA\n[v3_ca]\nbasicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\nnameConstraints = critical,permitted;DNS:{INTERCEPTED_HOST}\n"
        ))
        .map_err(io)?;
        let built = key_pair(&ca_key).and_then(|()| {
            openssl(&["req", "-x509", "-new", "-key", &text(&ca_key), "-sha256", "-days", CA_DAYS, "-config", &text(&config), "-out", &text(&ca)])
        });
        let _ = fs::remove_file(&config);
        built?;
        mode(&ca, 0o644).map_err(io)?;
    }
    mode(&ca_key, 0o600).map_err(io)?;
    let certificate = dir.join(format!("leaf-{INTERCEPTED_HOST}.pem"));
    let key = dir.join(format!("leaf-{INTERCEPTED_HOST}-key.pem"));
    let fresh = key.exists() && still_valid(&certificate) && openssl(&["verify", "-CAfile", &text(&ca), &text(&certificate)]).is_ok();
    if !fresh {
        let config = dir.join(".leaf.configFile");
        let request = dir.join(".leaf.requestFile");
        let serial = dir.join("ca.serialFile");
        fs::write(&config, format!(
            "[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = {INTERCEPTED_HOST}\n[v3_leaf]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:{INTERCEPTED_HOST}\nauthorityKeyIdentifier = keyid\nsubjectKeyIdentifier = hash\n"
        ))
        .map_err(io)?;
        let built = key_pair(&key)
            .and_then(|()| openssl(&["req", "-new", "-key", &text(&key), "-config", &text(&config), "-out", &text(&request)]))
            .and_then(|()| {
                openssl(&["x509", "-req", "-in", &text(&request), "-CA", &text(&ca), "-CAkey", &text(&ca_key), "-CAserial", &text(&serial), "-CAcreateserial", "-days", LEAF_DAYS, "-sha256", "-extfile", &text(&config), "-extensions", "v3_leaf", "-out", &text(&certificate)])
            });
        for file in [&config, &request, &serial] {
            let _ = fs::remove_file(file);
        }
        built?;
        mode(&certificate, 0o644).map_err(io)?;
    }
    Ok(Leaf { ca_certificate: ca, certificate, key })
}

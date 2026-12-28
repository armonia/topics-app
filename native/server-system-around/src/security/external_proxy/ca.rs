//! Local CA for the external-sessions proxy.
//!
//! The proxy has to read what a Claude Code session opened OUTSIDE Topics sends
//! to api.anthropic.com, so it terminates the TLS with a certificate signed by a
//! CA of ours. That CA is trusted ONLY by the process that receives it through
//! `NODE_EXTRA_CA_CERTS` (and by the system store if the person adds it), and it
//! carries a name constraint (DNS:api.anthropic.com), so even a leaked key would
//! sign nothing for any other site. The `openssl` binary writes it: a package for
//! a file generated once is not worth its weight.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const CA_NAME: &str = "Topics External Proxy CA";
/// The only host the CA may sign for, and the only one the proxy opens.
pub const INTERCEPTED_HOST: &str = "api.anthropic.com";
const CA_DAYS: u32 = 3650;
const LEAF_DAYS: u32 = 397;
const RENEW_BEFORE_SECS: u32 = 30 * 86_400;
/// A key or certificate takes milliseconds: a hung child must not hold the boot.
const OPENSSL_TIMEOUT: Duration = Duration::from_secs(15);

pub struct Leaf {
    pub ca_certificate: PathBuf,
    pub cert_pem: Vec<u8>,
    pub key_pem: Vec<u8>,
}

/// Inside the Topics home, never in a checkout.
pub fn ca_dir(topics_home: &Path) -> PathBuf {
    topics_home.join("external-proxy-ca")
}

fn openssl_binary() -> &'static str {
    ["/opt/homebrew/bin/openssl", "/usr/bin/openssl", "/usr/local/bin/openssl"].into_iter().find(|p| Path::new(p).exists()).unwrap_or("openssl")
}

fn openssl(args: &[&str], cwd: &Path) -> Result<(), String> {
    let what = args.first().copied().unwrap_or_default();
    let mut child = Command::new(openssl_binary())
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("openssl {what} failed: {e}"))?;
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => {
                let mut said = String::new();
                if let Some(mut stderr) = child.stderr.take() {
                    let _ = std::io::Read::read_to_string(&mut stderr, &mut said);
                }
                let tail: Vec<&str> = said.trim().lines().rev().take(2).collect();
                return Err(format!("openssl {what} failed: {}", tail.into_iter().rev().collect::<Vec<_>>().join(" ")));
            }
            Ok(None) if started.elapsed() > OPENSSL_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("openssl {what} failed: timed out"));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Err(e) => return Err(format!("openssl {what} failed: {e}")),
        }
    }
}

fn mode(path: &Path, bits: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(bits));
    }
    #[cfg(not(unix))]
    let _ = (path, bits);
}

fn text(path: &Path) -> &str {
    path.to_str().unwrap_or_default()
}

/// Present, and valid for more than the renewal margin.
fn still_good(dir: &Path, certificate: &Path) -> bool {
    certificate.exists() && openssl(&["x509", "-checkend", &RENEW_BEFORE_SECS.to_string(), "-noout", "-in", text(certificate)], dir).is_ok()
}

fn ca_config() -> String {
    format!(
        "[req]\ndistinguished_name = dn\nx509_extensions = v3_ca\nprompt = no\n[dn]\nCN = {CA_NAME}\n[v3_ca]\nbasicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\nnameConstraints = critical,permitted;DNS:{INTERCEPTED_HOST}\n"
    )
}

fn leaf_config(host: &str) -> String {
    format!(
        "[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = {host}\n[v3_leaf]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:{host}\nauthorityKeyIdentifier = keyid\nsubjectKeyIdentifier = hash\n"
    )
}

/// The directory (0700) and the CA, made when missing or about to expire. The
/// flag says whether they were made now.
fn ensure_ca(dir: &Path) -> Result<(PathBuf, PathBuf, bool), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    mode(dir, 0o700);
    let certificate = dir.join("ca.pem");
    let key = dir.join("ca-key.pem");
    if key.exists() && still_good(dir, &certificate) {
        mode(&key, 0o600);
        return Ok((certificate, key, false));
    }
    let config = dir.join(".ca.configFile");
    fs::write(&config, ca_config()).map_err(|e| e.to_string())?;
    mode(&config, 0o600);
    let made = openssl(&["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", text(&key)], dir).and_then(|()| {
        mode(&key, 0o600);
        openssl(&["req", "-x509", "-new", "-key", text(&key), "-sha256", "-days", &CA_DAYS.to_string(), "-config", text(&config), "-out", text(&certificate)], dir)
    });
    let _ = fs::remove_file(&config);
    made?;
    mode(&certificate, 0o644); // the app has to read it: it is public
    Ok((certificate, key, true))
}

/// The certificate for api.anthropic.com signed by the CA, rebuilt when it is
/// missing, expires within 30 days, or is no longer a child of this CA.
pub fn ensure_leaf(dir: &Path) -> Result<Leaf, String> {
    let (ca_certificate, ca_key, ca_is_new) = ensure_ca(dir)?;
    let certificate = dir.join(format!("leaf-{INTERCEPTED_HOST}.pem"));
    let key = dir.join(format!("leaf-{INTERCEPTED_HOST}-key.pem"));
    let fresh = !ca_is_new
        && key.exists()
        && still_good(dir, &certificate)
        && openssl(&["verify", "-CAfile", text(&ca_certificate), text(&certificate)], dir).is_ok();
    if !fresh {
        let config = dir.join(".leaf.configFile");
        let request = dir.join(".leaf.requestFile");
        let serial = dir.join("ca.serialFile");
        fs::write(&config, leaf_config(INTERCEPTED_HOST)).map_err(|e| e.to_string())?;
        mode(&config, 0o600);
        let made = openssl(&["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", text(&key)], dir)
            .and_then(|()| {
                mode(&key, 0o600);
                openssl(&["req", "-new", "-key", text(&key), "-config", text(&config), "-out", text(&request)], dir)
            })
            .and_then(|()| {
                openssl(
                    &[
                        "x509", "-req", "-in", text(&request), "-CA", text(&ca_certificate), "-CAkey", text(&ca_key), "-CAcreateserial", "-days",
                        &LEAF_DAYS.to_string(), "-sha256", "-extfile", text(&config), "-extensions", "v3_leaf", "-out", text(&certificate),
                    ],
                    dir,
                )
            });
        for scrap in [&config, &request, &serial, &dir.join("ca.srl")] {
            let _ = fs::remove_file(scrap);
        }
        made?;
        mode(&certificate, 0o644);
    }
    let read = |path: &Path| fs::read(path).map_err(|e| e.to_string());
    Ok(Leaf { cert_pem: read(&certificate)?, key_pem: read(&key)?, ca_certificate })
}

/// Does the system store trust this CA? The Claude desktop app does not hand
/// `NODE_EXTRA_CA_CERTS` down to the `claude` processes it spawns (it sets
/// `NODE_USE_SYSTEM_CA=1`), so terminating TLS with a CA the system does not know
/// would break every session. Only macOS has that app's behaviour.
pub fn system_trusts(ca_certificate: &Path) -> bool {
    if !cfg!(target_os = "macos") {
        return true;
    }
    let Ok(mut child) = Command::new("/usr/bin/security")
        .args(["verify-cert", "-c"])
        .arg(ca_certificate)
        .args(["-p", "ssl"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if started.elapsed() < Duration::from_secs(10) => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

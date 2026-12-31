//! The name of this installation (`server/lib/nome-installazione.ts`).

use std::sync::OnceLock;

fn clean(raw: &str) -> String {
    let spaced: String = raw.chars().map(|c| if c.is_ascii_control() { ' ' } else { c }).collect();
    let compact = spaced.split(crate::js::is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    crate::js::slice_units(&compact, 64)
}

fn from_hostname(raw: &str) -> String {
    let cut = raw.len().checked_sub(6).filter(|&at| raw.is_char_boundary(at) && raw[at..].eq_ignore_ascii_case(".local"));
    clean(cut.map_or(raw, |at| &raw[..at]))
}

/// The name the person gave the computer, which macOS keeps apart from the host name.
#[cfg(target_os = "macos")]
fn computer_name() -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let mut child = Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
    let deadline = Instant::now() + Duration::from_secs(2);
    let status = loop {
        match child.try_wait().ok()? {
            Some(status) => break status,
            None if Instant::now() > deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    };
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    status.success().then(|| clean(&out)).filter(|n| !n.is_empty())
}

#[cfg(not(target_os = "macos"))]
fn computer_name() -> Option<String> {
    None
}

/// Read once, when first asked, and kept: it is asked on every pairing screen.
pub fn name() -> Option<String> {
    static NAME: OnceLock<String> = OnceLock::new();
    if let Some(name) = NAME.get() {
        return Some(name.clone());
    }
    let name = computer_name().or_else(|| Some(from_hostname(&gethostname::gethostname().to_string_lossy())).filter(|n| !n.is_empty()))?;
    Some(NAME.get_or_init(|| name).clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_host_name_loses_the_mdns_suffix_and_the_noise() {
        assert_eq!(from_hostname("Study-PC.LOCAL"), "Study-PC");
        assert_eq!(from_hostname("  a \u{1}\t b "), "a b");
        assert_eq!(from_hostname("é.local"), "é");
    }

    /// The name is the subject of the approval screen: one line, whatever the system answers.
    ///
    /// @covers PAIRING-01
    #[test]
    fn the_name_of_the_installation_fits_one_line() {
        assert_eq!(clean("broken\nline\r\n"), "broken line");
        assert_eq!(clean("a\u{0}b\u{1f}c\u{7f}d"), "a b c d");
        assert_eq!(clean(&"x".repeat(200)), "x".repeat(64));
        assert_eq!(from_hostname(&format!("{}.local", "x".repeat(200))), "x".repeat(64));
        assert_eq!(clean("Study computer"), "Study computer");
        assert_eq!(from_hostname("desk-in-the-study"), "desk-in-the-study");

        let shown = name().expect("a machine has a name");
        assert!(!shown.is_empty() && shown.chars().count() <= 64 && !shown.chars().any(char::is_control), "{shown:?}");
        assert!(!shown.to_lowercase().ends_with(".local"), "{shown:?}");
        assert_eq!(name().as_deref(), Some(shown.as_str()));
    }
}

use std::time::{SystemTime, UNIX_EPOCH};

/// What the TypeScript modules take from the runtime.
pub trait Env {
    /// `Date.now()`: milliseconds since the Unix epoch.
    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
            .unwrap_or(0)
    }

    /// `crypto.randomUUID()`. Fails only if the system has no randomness.
    fn new_id(&self) -> crate::Result<String> {
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).map_err(|e| crate::Error::Other(e.to_string()))?;
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
        Ok(format!(
            "{}-{}-{}-{}-{}",
            &hex[..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..]
        ))
    }

    /// `console.log`.
    fn log(&self, message: &str) {
        println!("{message}");
    }

    /// `console.warn` and `console.error`.
    fn warn(&self, message: &str) {
        eprintln!("{message}");
    }
}

/// The real clock, random ids and the process streams.
pub struct SystemEnv;

impl Env for SystemEnv {}

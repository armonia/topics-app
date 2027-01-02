//! Where an `ssh` lands, read from the whole answer of `ssh -G`: the configuration of
//! the person decides it, not the host on the line (AGENT-PERMIT-01).

/// What a person is shown under the command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Landing {
    pub host: String,
    pub user: String,
    pub port: String,
}

/// As the panel names it in the answer.
impl std::fmt::Display for Landing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}@{}:{}", self.user, self.host, self.port)
    }
}

/// Why nobody can say where it lands: a word the panel has a sentence for.
pub type Diverted = &'static str;

pub const UNREADABLE: Diverted = "unreadable";
pub const CHANGED: Diverted = "changed";

/// The three fields, or what in the configuration leads elsewhere than they say.
pub fn read_landing(output: &str) -> Result<Landing, Diverted> {
    let all = |name: &'static str| output.lines().filter_map(|line| line.split_once(' ')).filter(move |(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.trim());
    let set = |name| all(name).any(|value| !value.is_empty() && !value.eq_ignore_ascii_case("none"));
    if set("proxycommand") || set("proxyjump") {
        return Err("proxy");
    }
    // A connection already open goes where it was opened to, whatever is written now.
    if set("controlpath") {
        return Err("control_path");
    }
    if set("localcommand") && !all("permitlocalcommand").all(|value| value.eq_ignore_ascii_case("no")) {
        return Err("local_command");
    }
    if set("knownhostscommand") {
        return Err("known_hosts_command");
    }
    let one = |name| all(name).next().filter(|value| !value.is_empty() && value.chars().all(|c| c.is_ascii_graphic())).map(str::to_string);
    match (one("hostname"), one("user"), one("port")) {
        (Some(host), Some(user), Some(port)) => Ok(Landing { host, user, port }),
        _ => Err(UNREADABLE),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PLAIN: &str = "host box\nuser root\nhostname 10.0.0.1\nport 2222\npermitlocalcommand no\nclearallforwardings no\n";

    /// @covers AGENT-PERMIT-01
    #[test]
    fn it_says_where_it_lands_or_what_leads_elsewhere() {
        assert_eq!(read_landing(PLAIN), Ok(Landing { host: "10.0.0.1".into(), user: "root".into(), port: "2222".into() }));
        assert_eq!(read_landing(PLAIN).map(|at| at.to_string()).as_deref(), Ok("root@10.0.0.1:2222"));
        for (line, why) in [
            ("proxycommand nc other 22", "proxy"),
            ("proxyjump other", "proxy"),
            ("controlpath /run/x/%C", "control_path"),
            ("knownhostscommand /opt/x", "known_hosts_command"),
            ("permitlocalcommand yes\nlocalcommand /opt/x", "local_command"),
        ] {
            assert_eq!(read_landing(&format!("{PLAIN}{line}\n")), Err(why), "{line}");
        }
        for line in ["proxycommand none", "proxyjump none", "controlpath none", "knownhostscommand none", "localcommand /opt/x"] {
            assert!(read_landing(&format!("{PLAIN}{line}\n")).is_ok(), "{line}");
        }
        for broken in ["", "host box\nuser root\n", "hostname a\u{430}b\nuser root\nport 22\n", "hostname \nuser root\nport 22\n"] {
            assert_eq!(read_landing(broken), Err(UNREADABLE), "{broken:?}");
        }
    }
}

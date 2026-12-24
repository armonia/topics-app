//! The Linux firewall read from text (`machine-firewall.ts`).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use super::re;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    Ip,
    Ip6,
}

type Ranges = Vec<(u64, u64)>;

fn without_comments(line: &str) -> std::borrow::Cow<'_, str> {
    re!(r#"\s-m comment --comment (?:"(?:[^"\\]|\\.)*"|\S+)"#).replace_all(line, "")
}

struct Walk<'a> {
    chains: &'a HashMap<String, Vec<Vec<String>>>,
    seen: HashSet<String>,
}

impl Walk<'_> {
    /// `Some(true)` blocks, `Some(false)` accepts, `None` falls back to the caller.
    fn verdict(&mut self, chain: &str) -> Option<bool> {
        if !self.seen.insert(chain.to_string()) || self.seen.len() > 512 {
            return None;
        }
        for words in self.chains.get(chain)? {
            let Some(jump) = words.iter().position(|w| w == "-j" || w == "-g") else { continue };
            let Some(target) = words.get(jump + 1) else { continue };
            let conditions = words[..jump].join(" ");
            if !(conditions.is_empty() || conditions == "-p tcp") {
                continue;
            }
            match target.as_str() {
                "DROP" | "REJECT" => return Some(true),
                "ACCEPT" => return Some(false),
                "RETURN" => return None,
                _ => {}
            }
            let inner = if self.chains.contains_key(target) { self.verdict(target) } else { None };
            if inner.is_some() || words[jump] == "-g" {
                return inner;
            }
        }
        None
    }
}

pub fn iptables_blocks_input(text: &str) -> bool {
    let mut chains: HashMap<String, Vec<Vec<String>>> = HashMap::new();
    let mut policy = "ACCEPT".to_string();
    for line in text.split('\n') {
        let cleaned = without_comments(line);
        let words: Vec<&str> = cleaned.split_whitespace().collect();
        match words.as_slice() {
            ["-P", "INPUT", target, ..] => policy = (*target).to_string(),
            ["-A", chain, rest @ ..] => chains.entry((*chain).to_string()).or_default().push(rest.iter().map(|w| w.to_string()).collect()),
            _ => {}
        }
    }
    let verdict = Walk { chains: &chains, seen: HashSet::new() }.verdict("INPUT");
    verdict == Some(true) || (verdict.is_none() && (policy == "DROP" || policy == "REJECT"))
}

/// The chains of the `nft` tables of one family (or `inet`).
fn nft_chains(text: &str, family: Family) -> Vec<&str> {
    let wanted = if family == Family::Ip { "ip" } else { "ip6" };
    re!(r"(?m)^table\s+")
        .split(text)
        .skip(1)
        .filter(|table| table.split(char::is_whitespace).next().is_some_and(|kind| kind == wanted || kind == "inet"))
        .flat_map(|table| re!(r"chain\s+\S+\s*\{((?:[^{}]|\{[^{}]*\})*)\}").captures_iter(table).filter_map(|c| c.get(1)).map(|m| m.as_str()))
        .collect()
}

pub fn nft_blocks_input(text: &str, family: Family) -> bool {
    for body in nft_chains(text, family) {
        let lines: Vec<&str> = body.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
        if !lines.iter().any(|l| re!(r"(?-u:\b)hook\s+input(?-u:\b)").is_match(l)) {
            continue;
        }
        if lines.iter().any(|l| re!(r"(?-u:\b)policy\s+drop(?-u:\b)").is_match(l)) {
            return true;
        }
        for line in lines {
            let bare = re!(r"^(?:counter(?:\s+packets\s+[0-9]+\s+bytes\s+[0-9]+)?\s+)?(accept|drop|reject)(?:\s+with\s.*)?$").captures(line);
            match bare.and_then(|c| c.get(1)).map(|m| m.as_str()) {
                Some("accept") => break,
                Some(_) => return true,
                None => {}
            }
        }
    }
    false
}

fn port_list(text: &str) -> Ranges {
    re!(r"[,\s]+")
        .split(text)
        .filter_map(|item| {
            let c = re!(r"^([0-9]+)(?:[:-]([0-9]+))?$").captures(item)?;
            let from = c[1].parse().unwrap_or(u64::MAX);
            let to = c.get(2).map_or(from, |m| m.as_str().parse().unwrap_or(u64::MAX));
            Some((from, to))
        })
        .collect()
}

fn accept_walk(chain: &str, chains: &HashMap<String, Vec<String>>, seen: &mut HashSet<String>, out: &mut Ranges) {
    if !seen.insert(chain.to_string()) || seen.len() > 512 {
        return;
    }
    for rule in chains.get(chain).into_iter().flatten() {
        let Some(c) = re!(r"(?:^|\s)-[jg] (\S+)\s*$").captures(rule) else { continue };
        let (Some(whole), Some(target)) = (c.get(0), c.get(1)) else { continue };
        let conditions = &rule[..whole.start()];
        let target = target.as_str();
        if chains.contains_key(target) {
            accept_walk(target, chains, seen, out);
            continue;
        }
        if target != "ACCEPT" && target != "RETURN" {
            continue;
        }
        if re!(r"(?:^|\s)(?:-s|!|--src-range|-m set|-m iprange|-m geoip)(?:\s|$)").is_match(conditions) {
            continue;
        }
        // `-p (?!tcp\b)`: a protocol that is not tcp narrows the rule away.
        if re!(r"(?:^|\s)-p ").find_iter(conditions).any(|m| !re!(r"^tcp(?-u:\b)").is_match(&conditions[m.end()..])) {
            continue;
        }
        if let Some(ports) = re!(r"--dports?\s+(\S+)").captures(conditions) {
            out.extend(port_list(&ports[1]));
        }
    }
}

fn iptables_accepted(text: &str) -> Ranges {
    let mut chains: HashMap<String, Vec<String>> = HashMap::new();
    for line in text.split('\n') {
        let cleaned = without_comments(line);
        let Some(c) = re!(r"^-A (\S+) (.*)$").captures(cleaned.trim()) else { continue };
        chains.entry(c[1].to_string()).or_default().push(c[2].to_string());
    }
    let mut out = Vec::new();
    accept_walk("INPUT", &chains, &mut HashSet::new(), &mut out);
    out
}

fn nft_accepted(text: &str, family: Family) -> Ranges {
    let mut out = Vec::new();
    for body in nft_chains(text, family) {
        if !re!(r"(?-u:\b)hook\s+input(?-u:\b)").is_match(body) {
            continue;
        }
        for line in body.split('\n').map(str::trim) {
            if !re!(r"(?-u:\b)accept(?-u:\b)").is_match(line) || re!(r"(?-u:\b)saddr(?-u:\b)|@").is_match(line) || re!(r"(?-u:\b)udp(?-u:\b)").is_match(line) {
                continue;
            }
            if let Some(c) = re!(r"(?-u:\b)dport\s+(?:\{([^}]*)\}|(\S+))").captures(line) {
                out.extend(port_list(c.get(1).or_else(|| c.get(2)).map_or("", |m| m.as_str())));
            }
        }
    }
    out
}

fn profile_ports(name: &str) -> Option<&'static str> {
    Some(match name {
        "openssh" => "22",
        "nginx http" | "apache" => "80",
        "nginx https" | "apache secure" => "443",
        "nginx full" | "apache full" => "80,443",
        "postfix" => "25",
        "postfix smtps" => "465",
        "postfix submission" => "587",
        "dovecot imap" => "143",
        "dovecot secure imap" => "993",
        "dovecot pop3" => "110",
        "dovecot secure pop3" => "995",
        _ => return None,
    })
}

fn ufw_accepted(text: &str, family: Family) -> Ranges {
    let mut out = Vec::new();
    for line in text.split('\n') {
        let line = line.trim();
        let Some(c) = re!(r"(?i)^(.+?)(\s+\(v6\))?\s+ALLOW(?:\s+IN)?\s+Anywhere").captures(line) else { continue };
        if c.get(2).is_some() != (family == Family::Ip6) {
            continue;
        }
        if let Some(t) = re!(r"(?i)^([0-9]+(?::[0-9]+)?)(?:/(tcp|udp))?$").captures(&c[1]) {
            if !t.get(2).is_some_and(|m| m.as_str().eq_ignore_ascii_case("udp")) {
                out.extend(port_list(&t[1]));
            }
            continue;
        }
        match profile_ports(&c[1].trim().to_lowercase()) {
            Some(ports) => out.extend(port_list(ports)),
            None => out.push((1, 65_535)),
        }
    }
    out
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct FirewallInputs {
    pub ufw: Option<String>,
    pub iptables4: Option<String>,
    pub iptables6: Option<String>,
    pub nft: Option<String>,
}

struct Guard {
    by: Vec<&'static str>,
    accepted: Ranges,
}

fn guard(family: Family, input: &FirewallInputs) -> Option<Guard> {
    if let Some(ufw) = input.ufw.as_deref().filter(|u| re!(r"(?i)Status:\s*active").is_match(u)) {
        return Some(Guard { by: vec!["ufw"], accepted: ufw_accepted(ufw, family) });
    }
    let iptables = if family == Family::Ip { &input.iptables4 } else { &input.iptables6 };
    let mut found = Guard { by: Vec::new(), accepted: Vec::new() };
    if let Some(text) = iptables.as_deref().filter(|t| iptables_blocks_input(t)) {
        found.by.push("iptables");
        found.accepted.extend(iptables_accepted(text));
    }
    if let Some(text) = input.nft.as_deref().filter(|t| nft_blocks_input(t, family)) {
        found.by.push("nft");
        found.accepted.extend(nft_accepted(text, family));
    }
    (!found.by.is_empty()).then_some(found)
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ListenSocket {
    pub port: u32,
    pub v4: bool,
    pub v6: bool,
}

pub fn listen_sockets(text: &str) -> Vec<ListenSocket> {
    let mut by_port: BTreeMap<u32, ListenSocket> = BTreeMap::new();
    for line in text.split('\n') {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.first() == Some(&"udp") {
            continue;
        }
        let at = usize::from(cols.first() == Some(&"tcp"));
        if cols.get(at) != Some(&"LISTEN") || cols.len() < at + 4 {
            continue;
        }
        let Some(c) = re!(r"^(.*):([0-9]+)$").captures(cols[at + 3]) else { continue };
        let Ok(port) = c[2].parse::<u32>() else { continue };
        let scoped = re!(r"%[^:\]]*$").replace(&c[1], "");
        let host = scoped.strip_prefix('[').unwrap_or(&scoped);
        let host = host.strip_suffix(']').unwrap_or(host);
        if host.starts_with("127.") || host == "::1" || re!(r"(?i)^::ffff:127\.").is_match(host) || re!(r"(?i)^fe80:").is_match(host) {
            continue;
        }
        let any = host == "*";
        let (v4, v6) = (any || !host.contains(':'), any || host.contains(':'));
        let entry = by_port.entry(port).or_insert(ListenSocket { port, v4: false, v6: false });
        entry.v4 |= v4;
        entry.v6 |= v6;
    }
    by_port.into_values().collect()
}

pub fn has_global_ipv6(text: &str) -> bool {
    text.split('\n').any(|line| {
        re!(r"(?i)^\s*inet6\s+([0-9a-f:]+)/[0-9]+\s.*(?-u:\b)scope global(?-u:\b)").captures(line).is_some_and(|c| {
            !re!(r"(?i)^f[cd]").is_match(&c[1]) && !re!(r"(?-u:\b)tentative(?-u:\b)|(?-u:\b)deprecated(?-u:\b)").is_match(line)
        })
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FirewallVerdict {
    pub on: bool,
    pub by: Vec<&'static str>,
    pub ipv6_open: bool,
    pub open4: Vec<u32>,
    pub open6: Vec<u32>,
}

pub fn assess(input: &FirewallInputs, sockets: Option<&[ListenSocket]>, global_v6: Option<bool>) -> FirewallVerdict {
    let g4 = guard(Family::Ip, input);
    let g6 = guard(Family::Ip6, input);
    let v6_readable = input.iptables6.is_some() || input.nft.is_some();
    let reach = |g: &Option<Guard>, port: u32| g.as_ref().is_none_or(|g| g.accepted.iter().any(|(a, b)| u64::from(port) >= *a && u64::from(port) <= *b));
    let sockets = sockets.unwrap_or_default();
    let open4 = sockets.iter().filter(|s| s.v4 && reach(&g4, s.port)).map(|s| s.port).collect();
    let open6 = if global_v6 == Some(false) { Vec::new() } else { sockets.iter().filter(|s| s.v6 && reach(&g6, s.port)).map(|s| s.port).collect() };
    let mut by: Vec<&'static str> = Vec::new();
    for name in g4.iter().chain(g6.iter()).flat_map(|g| g.by.iter()) {
        if !by.contains(name) {
            by.push(name);
        }
    }
    FirewallVerdict { on: g4.is_some(), by, ipv6_open: global_v6 == Some(true) && g6.is_none() && v6_readable, open4, open6 }
}

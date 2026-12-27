//! `server/lib/tcp-watch.ts`: who listens and who is connected, from one `lsof`
//! reading. The closing of unused previews decides on it.

use std::collections::HashSet;

use super::probes::capture_with_deadline;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TcpTable {
    /// Listening sockets: `(pid, port)`.
    pub listeners: Vec<(i64, u16)>,
    /// Established sockets, one per end: `(pid, local, remote)`.
    pub established: Vec<(i64, u16, u16)>,
}

fn port_of(address: &str) -> Option<u16> {
    address.rsplit(':').next()?.parse().ok().filter(|p| *p > 0)
}

/// Parses `lsof -nP -iTCP -FpnT`.
pub fn parse_lsof_tcp(out: &str) -> TcpTable {
    let mut table = TcpTable::default();
    let (mut pid, mut name) = (0i64, "");
    for line in out.split('\n') {
        if let Some(rest) = line.strip_prefix('p') {
            pid = rest.trim().parse().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix('n') {
            name = rest;
        } else if line == "TST=LISTEN" {
            if let Some(port) = port_of(name).filter(|_| pid > 0) {
                table.listeners.push((pid, port));
            }
        } else if line == "TST=ESTABLISHED" {
            if let Some((local, remote)) = name.split_once("->").and_then(|(a, b)| Some((port_of(a)?, port_of(b)?))) {
                if pid > 0 {
                    table.established.push((pid, local, remote));
                }
            }
        }
    }
    table
}

/// Somebody else is connected to `port`: this server's own probes do not count.
pub fn has_visitor(table: &TcpTable, port: u16, self_pid: i64) -> bool {
    let own: HashSet<u16> = table.established.iter().filter(|c| c.0 == self_pid && c.2 == port).map(|c| c.1).collect();
    table.established.iter().any(|c| c.0 != self_pid && c.1 == port && !own.contains(&c.2))
}

/// `None` when it could not be read, which is never "nobody is connected".
pub fn read_tcp_table(timeout_ms: u64) -> Option<TcpTable> {
    if cfg!(windows) {
        return None;
    }
    let on_path = std::env::var_os("PATH").and_then(|path| std::env::split_paths(&path).map(|dir| dir.join("lsof")).find(|p| p.is_file()));
    let lsof = on_path.map_or_else(|| "/usr/sbin/lsof".to_string(), |p| p.to_string_lossy().into_owned());
    let capture = capture_with_deadline(&[&lsof, "-nP", "-iTCP", "-FpnT"], timeout_ms, &[])?;
    // Exit 1 is lsof's "nothing matched": a real empty table.
    matches!(capture.exit_code, Some(0 | 1)).then(|| parse_lsof_tcp(&capture.text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_visitor_is_somebody_else_connected_to_the_port() {
        let table = parse_lsof_tcp(
            "p10\nn127.0.0.1:4000\nTST=LISTEN\nn127.0.0.1:4000->127.0.0.1:50001\nTST=ESTABLISHED\np99\nn127.0.0.1:50001->127.0.0.1:4000\nTST=ESTABLISHED\n",
        );
        assert_eq!(table.listeners, [(10, 4000)]);
        assert!(!has_visitor(&table, 4000, 99), "the server's own probe is not a visitor");
        assert!(has_visitor(&table, 4000, 1));
        assert!(!has_visitor(&table, 5000, 1));
    }
}

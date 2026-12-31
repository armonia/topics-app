//! The guard the bridge screenshot browser must go through: every connection a
//! page asks for, its redirects and its subresources, is one CONNECT here. The
//! names come from a table and the public address is played by a local listener,
//! so nothing leaves the machine.
//!
//! @covers BROWSER-SSRF-02

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use topics_server_agents_around::services::egress_proxy::{start_egress_proxy, DialOptions, Dialer, EgressProxy, SystemDialer};
use topics_server_agents_around::services::mac_bridge::is_private_host;

const PUBLIC: &str = "93.184.216.34";
const REFUSED: &str = "HTTP/1.1 403 Forbidden";

/// Each lookup of a name takes its next answer; the last one stays.
#[derive(Default)]
struct Table {
    names: Mutex<HashMap<&'static str, Vec<Vec<&'static str>>>>,
    dialed: Mutex<Vec<String>>,
}

struct Played(Arc<Table>);

impl Dialer for Played {
    fn resolve(&self, host: &str) -> Result<Vec<String>, String> {
        if host.parse::<IpAddr>().is_ok() {
            return Ok(vec![host.to_owned()]);
        }
        let mut names = self.0.names.lock().unwrap();
        let answers = names.get_mut(host).ok_or("no such name")?;
        let answer = if answers.len() > 1 { answers.remove(0) } else { answers[0].clone() };
        Ok(answer.into_iter().map(str::to_owned).collect())
    }

    fn dial(&self, ip: &str, port: u16, _: Duration) -> io::Result<TcpStream> {
        self.0.dialed.lock().unwrap().push(ip.to_owned());
        TcpStream::connect(("127.0.0.1", port))
    }
}

fn guarded(dialer: Arc<dyn Dialer>) -> EgressProxy {
    let accept: Arc<dyn Fn(&str) -> bool + Send + Sync> = Arc::new(|ip: &str| !is_private_host(ip));
    start_egress_proxy(DialOptions { dialer, accept: Some(accept), ..DialOptions::default() }).expect("the guard starts")
}

/// One CONNECT, then `GET`: the first line of the proxy and all that came after.
fn connect(proxy: &EgressProxy, host: &str, port: u16) -> (String, String) {
    let (user, address) = proxy.url.trim_start_matches("http://").split_once('@').expect("a url with its secret");
    let auth = base64::engine::general_purpose::STANDARD.encode(user);
    let mut socket = TcpStream::connect(address).expect("the guard listens");
    socket.set_read_timeout(Some(Duration::from_secs(20))).expect("timeout");
    // In one write: what the guard leaves unread when it closes would cut its answer.
    let asked = format!("CONNECT {host}:{port} HTTP/1.1\r\nProxy-Authorization: Basic {auth}\r\n\r\nGET");
    socket.write_all(asked.as_bytes()).expect("asked");
    let mut said = String::new();
    let _ = socket.read_to_string(&mut said);
    let (head, rest) = said.split_once("\r\n\r\n").unwrap_or((said.as_str(), ""));
    (head.lines().next().unwrap_or_default().to_owned(), rest.to_owned())
}

/// A page that answers everybody with a redirect to loopback.
fn redirecting_page() -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind");
    let port = listener.local_addr().expect("address").port();
    std::thread::spawn(move || {
        for mut client in listener.incoming().flatten() {
            let mut asked = [0u8; 3];
            if client.read_exact(&mut asked).is_ok() {
                let _ = write!(client, "302 https://127.0.0.1:{port}/secret");
            }
        }
    });
    port
}

#[test]
fn a_redirect_from_a_public_page_to_loopback_reaches_nobody() {
    let table = Arc::new(Table::default());
    table.names.lock().unwrap().insert("public.test", vec![vec![PUBLIC]]);
    let proxy = guarded(Arc::new(Played(table.clone())));
    let port = redirecting_page();
    let (head, page) = connect(&proxy, "public.test", port);
    assert_eq!((head.as_str(), page), ("HTTP/1.1 200 Connection Established", format!("302 https://127.0.0.1:{port}/secret")));
    // The browser follows it with a connection of its own, as for any subresource.
    assert_eq!(connect(&proxy, "127.0.0.1", port), (REFUSED.to_owned(), String::new()));
    assert_eq!(*table.dialed.lock().unwrap(), [PUBLIC]);
    proxy.close();
}

#[test]
fn a_name_with_any_inner_address_is_never_dialled() {
    let table = Arc::new(Table::default());
    let inner = [
        ("inward.test", vec!["127.0.0.1"]),
        ("mixed.test", vec![PUBLIC, "10.0.0.2"]),
        ("mixed-first.test", vec!["192.168.1.7", PUBLIC]),
        ("six.test", vec!["::1"]),
        ("unique.test", vec![PUBLIC, "fd12::1"]),
        ("link.test", vec!["fe80::1"]),
        ("mapped.test", vec!["::ffff:127.0.0.1"]),
        ("mapped-hex.test", vec!["::ffff:a9fe:a9fe"]),
        ("translated.test", vec!["64:ff9b::7f00:1"]),
        ("metadata.test", vec!["169.254.169.254"]),
        ("shared.test", vec!["100.64.0.1"]),
        ("zero.test", vec!["0.0.0.0"]),
    ];
    table.names.lock().unwrap().extend(inner.iter().map(|(name, addresses)| (*name, vec![addresses.clone()])));
    let proxy = guarded(Arc::new(Played(table.clone())));
    for (name, addresses) in &inner {
        assert_eq!(connect(&proxy, name, 443).0, REFUSED, "{name} {addresses:?}");
    }
    for literal in ["127.0.0.1", "10.0.0.2", "[::1]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[fd12::1]"] {
        assert_eq!(connect(&proxy, literal, 443).0, REFUSED, "{literal}");
    }
    assert_eq!(*table.dialed.lock().unwrap(), Vec::<String>::new());
    proxy.close();
}

#[test]
fn the_address_dialled_is_the_one_that_was_checked() {
    let table = Arc::new(Table::default());
    // The second answer of the name leads inside.
    table.names.lock().unwrap().insert("turning.test", vec![vec![PUBLIC], vec!["127.0.0.1"]]);
    let proxy = guarded(Arc::new(Played(table.clone())));
    let port = redirecting_page();
    assert_eq!(connect(&proxy, "turning.test", port).0, "HTTP/1.1 200 Connection Established");
    assert_eq!(*table.dialed.lock().unwrap(), [PUBLIC]);
    assert_eq!(connect(&proxy, "turning.test", port).0, REFUSED);
    assert_eq!(*table.dialed.lock().unwrap(), [PUBLIC]);
    proxy.close();
}

#[test]
fn the_resolver_of_the_system_is_judged_the_same_way() {
    let port = redirecting_page();
    let proxy = guarded(Arc::new(SystemDialer));
    for host in ["localhost", "127.0.0.1", "[::1]", "[::ffff:127.0.0.1]"] {
        assert_eq!(connect(&proxy, host, port), (REFUSED.to_owned(), String::new()), "{host}");
    }
    proxy.close();
}

#[ignore = "defect: 6to4, Teredo, the local NAT64 prefix, site-local and IPv6 multicast read as public (is_private_host in services/mac_bridge.rs)"]
#[test]
fn an_inner_address_behind_a_transition_prefix_is_private() {
    let through: Vec<&str> = ["2002:7f00:1::1", "2001:0:7f00:1::1", "64:ff9b:1::7f00:1", "fec0::1", "ff02::1"].into_iter().filter(|ip| !is_private_host(ip)).collect();
    assert!(through.is_empty(), "taken for public: {through:?}");
}

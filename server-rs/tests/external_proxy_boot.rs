//! The real binary starts the proxy of the outside sessions when its port is set.
#![cfg(unix)]

mod support;

use std::time::{Duration, Instant};

/// @covers RUSTSRV-30
#[test]
fn the_server_listens_for_outside_sessions_when_the_port_is_set() {
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let mut server = support::Server::new("extproxy-boot", false);
    server.env.push(("TOPICS_EXTERNAL_PROXY_PORT".into(), free.to_string()));
    server.start();
    let state = server.root.join("topics/external-proxy.json");
    let until = Instant::now() + support::WAIT;
    while !state.exists() {
        assert!(Instant::now() < until, "no state file:\n{}", server.log());
        std::thread::sleep(Duration::from_millis(100));
    }
    std::net::TcpStream::connect(("127.0.0.1", free)).expect("the proxy listens");
}

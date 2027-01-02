//! The framing probe fetches a URL a client chose: a name that answers a public
//! address to the guard and the loopback to the connection must not reach it.
//!
//! The changing DNS is a `getaddrinfo` preloaded into a copy of this test binary.
//! Nothing is sent to the public address. Linux only, needs `cc`.
#![cfg(target_os = "linux")]

use std::io::{Read, Write};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use topics_server_browser_api::FramingProbe;

const SHIM: &str = r#"
#define _GNU_SOURCE
#include <dlfcn.h>
#include <netdb.h>
#include <string.h>
/* rebind.test answers a public address first, the loopback ever after. */
int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
  static int calls = 0;
  int (*real)(const char *, const char *, const struct addrinfo *, struct addrinfo **) = dlsym(RTLD_NEXT, "getaddrinfo");
  if (node && strcmp(node, "rebind.test") == 0)
    return real(__sync_fetch_and_add(&calls, 1) == 0 ? "93.184.216.34" : "127.0.0.1", service, hints, res);
  return real(node, service, hints, res);
}
"#;

/// @covers BROWSER-SSRF-01
#[test]
fn a_name_that_changes_its_answer_does_not_reach_the_loopback() {
    let dir = std::env::temp_dir().join(format!("topics-rebind-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (source, shim) = (dir.join("shim.c"), dir.join("shim.so"));
    std::fs::write(&source, SHIM).unwrap();
    let built = Command::new("cc").args(["-shared", "-fPIC", "-o"]).arg(&shim).arg(&source).arg("-ldl").status().expect("cc");
    assert!(built.success(), "the shim did not build");
    let child = Command::new(std::env::current_exe().unwrap())
        .args(["probe_under_the_shim", "--exact", "--ignored", "--nocapture"])
        .env("LD_PRELOAD", &shim)
        .output()
        .unwrap();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(child.status.success(), "{}{}", String::from_utf8_lossy(&child.stdout), String::from_utf8_lossy(&child.stderr));
    assert!(String::from_utf8_lossy(&child.stdout).contains("1 passed"), "the probe did not run");
}

#[tokio::test]
#[ignore = "run by the test above, with the shim preloaded"]
async fn probe_under_the_shim() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let seen = hits.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            seen.fetch_add(1, Ordering::SeqCst);
            let _ = stream.read(&mut [0u8; 2048]);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        }
    });
    let framable = FramingProbe::default().probe(&format!("http://rebind.test:{port}/")).await;
    assert_eq!((framable, hits.load(Ordering::SeqCst)), (false, 0), "(framable, requests that reached 127.0.0.1)");
}

//! The exit hook of `bounded-spawn.ts`. In a file of its own: it closes every
//! group the process started, other tests' included.
#![cfg(unix)]

use std::time::{Duration, Instant};

use topics_server_fleet::api::processes::{self as api, SpawnOptions};

#[tokio::test]
async fn whatever_is_still_alive_is_closed_at_shutdown() {
    let argv = ["sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"].map(String::from);
    let result = api::run_bounded(&argv, SpawnOptions { timeout: Duration::from_secs(30), ..Default::default() }).await;
    let daemon: u32 = result.stdout.trim().parse().unwrap();
    assert!(api::is_pid_alive(daemon));
    assert!(tokio::task::spawn_blocking(|| api::reap_bounded_groups(Some(Duration::from_millis(100)))).await.unwrap() >= 1);
    let end = Instant::now() + Duration::from_secs(5);
    while api::is_pid_alive(daemon) {
        assert!(Instant::now() < end, "the daemon outlived the shutdown");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

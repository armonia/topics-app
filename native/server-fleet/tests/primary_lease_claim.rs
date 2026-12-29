//! The claim side of the lease (`server/lib/primary-lease.test.ts`, MACHINE-26):
//! fake bucket, fake clocks.
//!
//! @covers MACHINE-26

use std::sync::Arc;

use topics_server_fleet::primary::lease::{LEASE_MS, WINDOW_MS};
use topics_server_fleet::primary::lease_claim::{adopt_transfer, claim_primary_lease, initialize_lease, LeaseTransfer, Refused};
use topics_server_fleet::primary::store::{LeaseState, LeaseWrite};

mod support;
use support::lease::{Bucket, Machine, Mode};

fn server_at_three() -> (Arc<Bucket>, Arc<Machine>) {
    (Arc::new(Bucket::holding(3, "server", 0)), Machine::new())
}

async fn claimed(bucket: &Arc<Bucket>, mac: &Arc<Machine>) -> LeaseTransfer {
    claim_primary_lease(&bucket.claim_deps(mac, "mac"), false, 0).await.unwrap_or_else(|r| panic!("claim: {r:?}"))
}

#[tokio::test]
async fn waits_a_still_etag_for_the_whole_window_then_takes_the_next_epoch() {
    let (bucket, mac) = server_at_three();
    let transfer = claimed(&bucket, &mac).await;
    assert!(mac.now() as f64 >= WINDOW_MS);
    let held = bucket.object();
    assert_eq!((transfer.epoch(), held.state, held.from.as_deref(), held.seq), (4, LeaseState::InProgress, Some("server"), 1));
}

#[tokio::test]
async fn a_step_of_the_claimers_wall_clock_starts_the_wait_over() {
    let (bucket, mac) = server_at_three();
    let mut deps = bucket.claim_deps(&mac, "mac");
    let stepping = mac.clone();
    deps.sleep = Arc::new(move |ms| {
        stepping.run(ms);
        if stepping.now() == 100_000 {
            stepping.jump_wall(10_000);
        }
        Box::pin(tokio::task::yield_now())
    });
    assert!(claim_primary_lease(&deps, false, 0).await.is_ok());
    assert!(mac.now() as f64 >= 100_000.0 + WINDOW_MS, "{}", mac.now());
}

#[tokio::test]
async fn only_one_of_two_claims_on_one_etag_wins() {
    let (bucket, mac) = server_at_three();
    let (a, b) = (bucket.claim_deps(&mac, "mac"), bucket.claim_deps(&mac, "linux-node"));
    let (a, b) = tokio::join!(claim_primary_lease(&a, true, 0), claim_primary_lease(&b, true, 0));
    let mut outcomes = [a, b].map(|o| o.map_or_else(|r| r.reason(), |_| "won"));
    outcomes.sort_unstable();
    assert_eq!(outcomes, ["lost_race", "won"]);
    assert_eq!(bucket.object().epoch, 4);
}

#[tokio::test]
async fn says_why_it_takes_nothing() {
    let mac = Machine::new();
    let missing = Arc::new(Bucket::default());
    let deps = missing.claim_deps(&mac, "mac");
    assert_eq!(claim_primary_lease(&deps, false, 0).await.err(), Some(Refused::MissingObject));
    // Only by hand, and never over one that exists.
    assert!(matches!(initialize_lease(missing.as_ref(), "server", 0).await, Ok(LeaseWrite::Written { .. })));
    assert_eq!(initialize_lease(missing.as_ref(), "intruder", 0).await, Ok(LeaseWrite::Conflict));
    let own = Arc::new(Bucket::holding(3, "mac", 0));
    assert_eq!(claim_primary_lease(&own.claim_deps(&mac, "mac"), false, 0).await.err(), Some(Refused::AlreadyHolder));
    let mut blind = own.claim_deps(&mac, "mac");
    blind.clocks = None;
    assert_eq!(claim_primary_lease(&blind, false, 0).await.err(), Some(Refused::NoClock));
    // A holder that keeps renewing is never taken over.
    let (bucket, _) = server_at_three();
    let renewing = bucket.clone();
    let mut deps = bucket.claim_deps(&mac, "mac");
    let time = mac.clone();
    deps.sleep = Arc::new(move |ms| {
        time.run(ms);
        renewing.put(Bucket::done(3, "server", time.now() as i64));
        Box::pin(tokio::task::yield_now())
    });
    assert_eq!(claim_primary_lease(&deps, false, 0).await.err(), Some(Refused::GaveUp));
}

#[tokio::test]
async fn renews_in_progress_and_writes_done_last() {
    let (bucket, mac) = server_at_three();
    let mut transfer = claimed(&bucket, &mac).await;
    let first = bucket.etag();
    mac.run(60_000);
    assert!(transfer.renew().await && transfer.is_alive());
    assert_ne!(bucket.etag(), first);
    assert_eq!(bucket.object().state, LeaseState::InProgress);
    let holder = transfer.finish().await.expect("holder");
    assert!(holder.is_primary());
    assert_eq!((bucket.object().epoch, bucket.object().state), (4, LeaseState::Done));
}

#[tokio::test]
async fn an_adopted_transfer_cannot_finish_once_the_etag_moved() {
    let bucket = Arc::new(Bucket::default());
    let mut offered = Bucket::done(4, "mac", 2);
    offered.state = LeaseState::InProgress;
    offered.from = Some("server".into());
    bucket.put(offered);
    let mac = Machine::new();
    let mut adopted = adopt_transfer(&bucket.claim_deps(&mac, "mac")).await.unwrap_or_else(|r| panic!("adopt: {r:?}"));
    assert_eq!(bucket.object().seq, 3);
    bucket.put(Bucket::done(5, "server", 9));
    assert!(adopted.finish().await.is_none());
    assert_eq!(adopt_transfer(&bucket.claim_deps(&mac, "mac")).await.err(), Some(Refused::LostRace));
}

#[tokio::test(start_paused = true)]
async fn a_done_state_that_lands_late_still_makes_the_claimer_the_primary() {
    let (bucket, mac) = server_at_three();
    let mut transfer = claimed(&bucket, &mac).await;
    bucket.network(|op| if op == "write" { Mode::Slow } else { Mode::Ok });
    let sent = mac.now();
    let holder = transfer.finish().await.expect("holder");
    assert_eq!(bucket.object().state, LeaseState::Done);
    // Dated from the send, not from the read that found it.
    assert!(holder.remaining_ms() <= LEASE_MS - (mac.now() - sent) as f64);
}

#[tokio::test]
async fn a_retry_adopts_the_done_state_from_the_first_unanswered_send() {
    let (bucket, mac) = server_at_three();
    let mut transfer = claimed(&bucket, &mac).await;
    let mut reads = 0;
    bucket.network(move |op| match op {
        "write" => Mode::Slow,
        _ => {
            reads += 1;
            if reads == 1 { Mode::Down } else { Mode::Ok }
        }
    });
    let first = mac.now();
    assert!(transfer.finish().await.is_none());
    assert_eq!(bucket.object().state, LeaseState::Done);
    mac.run(20_000);
    let holder = transfer.finish().await.expect("holder");
    assert!(holder.remaining_ms() <= LEASE_MS - (mac.now() - first) as f64);
}

#[tokio::test]
async fn after_a_late_answer_a_body_that_differs_only_in_seq_is_not_adopted() {
    let (bucket, mac) = server_at_three();
    let mut transfer = claimed(&bucket, &mac).await;
    let seq = bucket.object().seq;
    // Our write never lands; somebody else leaves the done state with another seq.
    let other = bucket.clone();
    bucket.network(move |op| {
        if op == "write" {
            other.put(Bucket::done(4, "mac", seq + 2));
            return Mode::Down;
        }
        Mode::Ok
    });
    assert!(transfer.finish().await.is_none());
}

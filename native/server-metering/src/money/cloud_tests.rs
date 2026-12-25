//! The pace of the accounts together (`server/usage/cloud-pace.test.ts`).

use serde_json::json;

use super::*;

const NOW: f64 = 1_795_694_400_000.0; // 2026-11-26T12:00:00Z

/// A seat with a renewal in `hours`, and its history: `burn` points over the last three hours.
struct Part {
    seat: CloudSeat,
    used: f64,
    burn: f64,
    resets_at_ms: f64,
}

fn seat(name: &str, used: f64, hours: f64, burn: f64, live: f64) -> Part {
    let resets_at_ms = NOW + hours * HOUR_MS;
    let seat = CloudSeat {
        name: name.into(),
        account: name.into(),
        blocked: None,
        live,
        young: 0.0,
        seven_day: Some(used),
        week_resets_at_ms: Some(resets_at_ms),
    };
    Part { seat, used, burn, resets_at_ms }
}

fn choose(parts: &[Part]) -> (CloudPace, Vec<CloudSeat>, CloudChoice) {
    let samples: Vec<QuotaSample> = [3.0, 2.0, 1.0, 0.0]
        .iter()
        .filter_map(|h| {
            let (mut s, mut r) = (Map::new(), Map::new());
            for p in parts {
                let key = format!("claude|{}|7d", p.seat.account);
                s.insert(key.clone(), json!(p.used - p.burn + p.burn * (3.0 - h) / 3.0));
                r.insert(key, json!((p.resets_at_ms / 1000.0).floor()));
            }
            QuotaSample::from_value(&json!({ "t": ((NOW - h * HOUR_MS) / 1000.0).floor(), "s": s, "r": r }))
        })
        .collect();
    let pace = cloud_pace(&samples, NOW);
    let seats: Vec<CloudSeat> = parts.iter().map(|p| p.seat.clone()).collect();
    let choice = choose_cloud_seats(Some(&pace), &seats, NOW);
    (pace, seats, choice)
}

fn allowed(pace: &CloudPace, account: &str) -> f64 {
    pace.accounts.iter().find(|a| a.account == account).map_or(-1.0, |a| a.allowed_per_hour)
}

fn total(pace: &CloudPace) -> f64 {
    pace.accounts.iter().map(|a| a.allowed_per_hour).sum()
}

#[test]
fn four_accounts_together_never_burn_past_what_takes_them_to_their_renewals() {
    // The four accounts as they stood on 25/12: one renews in 18.65 h, three in a week.
    let (pace, ..) = choose(&[seat("a", 7.0, 18.65, 0.0, 0.0), seat("b", 7.0, 162.0, 0.0, 0.0), seat("c", 16.0, 162.0, 0.0, 0.0), seat("d", 44.0, 162.0, 0.0, 0.0)]);
    // Only what is about to be lost goes fast: the first account's 93 points in 18.65 h.
    assert!(total(&pace) <= 5.05, "{}", total(&pace));
    assert!(total(&pace) > 4.9, "{}", total(&pace));
    // After that renewal the others and the fresh week still last the remaining 143 h.
    let (after, ..) = choose(&[seat("a", 0.0, 186.65, 0.0, 0.0), seat("b", 7.0, 162.0, 0.0, 0.0), seat("c", 16.0, 162.0, 0.0, 0.0), seat("d", 44.0, 162.0, 0.0, 0.0)]);
    assert!(total(&after) * 162.0 <= 93.0 + 84.0 + 56.0 + 100.0 + 1.0);
}

#[test]
fn a_renewal_close_by_raises_the_share_of_the_account_that_expires() {
    let (far, ..) = choose(&[seat("a", 20.0, 100.0, 0.0, 0.0), seat("b", 20.0, 100.0, 0.0, 0.0)]);
    assert_eq!((allowed(&far, "a"), allowed(&far, "b")), (0.8, 0.8));
    let (near, _, choice) = choose(&[seat("a", 20.0, 10.0, 0.0, 0.0), seat("b", 20.0, 100.0, 0.0, 0.0)]);
    assert_eq!(allowed(&near, "a"), 8.0);
    assert!(allowed(&near, "b") <= 0.8);
    assert_eq!(choice.open[0], "a");
}

#[test]
fn fewer_sessions_as_each_one_burns_more_and_more_again_when_it_burns_less() {
    let two = |burn| choose(&[seat("a", 20.0, 20.0, burn, 4.0), seat("b", 20.0, 20.0, burn, 4.0)]).2.limit.map(|l| l.sessions);
    let sessions = [two(1.5), two(6.0), two(1.5)];
    assert!(sessions[0] > sessions[1], "{sessions:?}");
    assert_eq!(sessions[2], sessions[0]);
}

#[test]
fn with_no_measure_a_session_is_priced_at_the_prudent_value_and_the_number_says_why() {
    let (.., choice) = choose(&[seat("a", 20.0, 20.0, 0.0, 0.0), seat("b", 20.0, 20.0, 0.0, 0.0)]);
    let limit = choice.limit.unwrap_or(CloudSessionLimit { sessions: -1.0, live: -1.0, reason: String::new() });
    assert_eq!((limit.sessions, limit.live), (8.0, 0.0));
    assert!(limit.reason.contains("1 a sessione (valore prudente)"), "{}", limit.reason);
}

#[test]
fn at_the_number_a_normal_card_waits_with_the_reason_and_an_urgent_one_passes() {
    let (pace, seats, _) = choose(&[seat("a", 90.0, 20.0, 0.0, 1.0), seat("b", 90.0, 20.0, 0.0, 0.0)]);
    assert!(cloud_launch_accounts(Some(&pace), &seats, Some(2.0), false, NOW).is_empty());
    let why = cloud_hold_reason(Some(&pace), &seats, NOW, &Utc24);
    assert!(why.as_deref().is_some_and(|w| w.contains("il ritmo regge 1 sessioni")), "{why:?}");
    assert_eq!(cloud_launch_accounts(Some(&pace), &seats, Some(4.0), false, NOW).len(), 2);
}

#[test]
fn an_unlinked_account_is_no_supply() {
    let mut off = seat("b", 0.0, 20.0, 0.0, 0.0);
    off.seat.blocked = Some(Block { why: "GitHub non collegato".into(), until_ms: None, repo: false, unpaid: false, unlinked: true });
    let (.., with) = choose(&[seat("a", 20.0, 20.0, 0.0, 0.0), off]);
    let (.., alone) = choose(&[seat("a", 20.0, 20.0, 0.0, 0.0)]);
    assert_eq!(with.limit.map(|l| l.sessions), alone.limit.map(|l| l.sessions));
}

#[test]
fn the_cloud_row_shows_the_lower_of_the_measured_seats_and_the_paced_ones() {
    let limit = CloudSessionLimit { sessions: 5.0, live: 0.0, reason: "pace".into() };
    let measured = || Some("measured".to_string());
    assert_eq!(paced_slots(Some(32), measured(), Some(&limit)), (Some(5), Some("pace".into())));
    assert_eq!(paced_slots(None, None, Some(&limit)), (Some(5), Some("pace".into())));
    assert_eq!(paced_slots(Some(0), Some("quota".into()), Some(&limit)), (Some(0), Some("quota".into())));
    assert_eq!(paced_slots(Some(32), measured(), None), (Some(32), measured()));
}

struct Utc24;

impl DeviceClock for Utc24 {
    fn device_time_zone(&self) -> String {
        "UTC".into()
    }
}

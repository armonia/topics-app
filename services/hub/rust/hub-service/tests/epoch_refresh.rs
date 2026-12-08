//! Due hub di epoche diverse sugli stessi account non rinnovano mai lo stesso refresh token: il finto endpoint OAuth
//! conta le chiamate. Sono due `Sb` nello stesso processo sulla stessa cartella dello stato, come due hub sulla
//! cartella `accounts/` passata da un nodo all'altro.
mod common;
use common::*;
use hub_service::http;
use hub_service::sb::epoch::{self, LeaseError};
use hub_service::sb::{Config, Sb};

fn hub(state: &std::path::Path, fake: u16, epoch: Option<u64>) -> std::sync::Arc<Sb> {
    let mut cfg = Config::bench(state);
    cfg.oauth_url = format!("http://127.0.0.1:{fake}/v1/oauth/token");
    cfg.epoch = epoch;
    Sb::open(cfg)
}

fn calls(fake: u16) -> u64 {
    serde_json::from_str::<serde_json::Value>(&http(fake, "GET", "/_oauth_calls", None, 5).unwrap().body).unwrap()["calls"].as_u64().unwrap()
}

fn setup(name: &str) -> (std::path::PathBuf, Proc, u16) {
    let tmp = tmp_dir(name);
    let (f, fake) = fake_anthropic();
    // token già scaduto, con refresh token: chi rinnova spende il refresh token
    write(&tmp.join("accounts/acct-a.json"), &creds("tok-old-a", Some("rt-a"), 1));
    (tmp, f, fake)
}

#[tokio::test]
async fn lower_epoch_never_renews_and_the_higher_one_does_it_once() {
    let (tmp, _f, fake) = setup("epoch-two");
    let (old, new) = (hub(&tmp, fake, Some(1)), hub(&tmp, fake, Some(2)));
    let r = new.refresh_account("acct-a", true, None).await;
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(calls(fake), 1);
    let r = old.refresh_account("acct-a", true, None).await;
    assert!(!r.ok && r.error.as_deref().unwrap().contains("superata"), "{:?}", r.error);
    assert_eq!(calls(fake), 1, "l'hub con epoca più bassa non ha chiamato l'endpoint OAuth");
    // anche con il token di nuovo scaduto e più tentativi: mai
    for _ in 0..3 {
        let _ = old.refresh_account("acct-a", true, None).await;
    }
    assert_eq!(calls(fake), 1);
    assert_eq!(epoch::read_epoch(&tmp.join("accounts")), Some(2));
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn a_renewal_in_progress_blocks_the_other_hub() {
    let (tmp, _f, fake) = setup("epoch-busy");
    let (a, b) = (hub(&tmp, fake, Some(1)), hub(&tmp, fake, Some(2)));
    // il rinnovo di `a` (il finto OAuth risponde dopo 300 ms) è in corso quando `b` prova: b non lo duplica
    let (ra, rb) = tokio::join!(a.refresh_account("acct-a", true, None), async {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        b.refresh_account("acct-a", true, None).await
    });
    assert!(ra.ok, "{:?}", ra.error);
    assert!(!rb.ok && rb.error.as_deref().unwrap().contains("sta rinnovando"), "{:?}", rb.error);
    assert_eq!(calls(fake), 1, "un solo rinnovo, due hub");
    let _ = std::fs::remove_dir_all(&tmp);
}

#[tokio::test]
async fn handoff_leaves_the_old_hub_with_nothing_to_renew() {
    let (tmp, _f, fake) = setup("epoch-handoff");
    let old = hub(&tmp, fake, Some(1));
    let dest = tmp_dir("epoch-handoff-dest").join("accounts");
    epoch::handoff_accounts(&tmp, &dest, 2).unwrap();
    assert!(tmp.join("accounts.passato-2/acct-a.json").exists());
    let r = old.refresh_account("acct-a", true, None).await;
    assert!(!r.ok);
    assert_eq!(calls(fake), 0, "il vecchio hub non spende il refresh token nemmeno col file spostato");
    // il nuovo hub, sulla cartella ricevuta, rinnova
    let state2 = dest.parent().unwrap().to_path_buf();
    let new = hub(&state2, fake, Some(2));
    let r = new.refresh_account("acct-a", true, None).await;
    assert!(r.ok, "{:?}", r.error);
    assert_eq!(calls(fake), 1);
    assert_eq!(epoch::acquire(&dest, Some(1)).unwrap_err(), LeaseError::Superseded { mine: 1, current: 2 });
    let _ = std::fs::remove_dir_all(&tmp);
    let _ = std::fs::remove_dir_all(&state2);
}

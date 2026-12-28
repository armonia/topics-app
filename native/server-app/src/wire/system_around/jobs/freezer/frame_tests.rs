use super::*;

#[tokio::test(flavor = "multi_thread")]
async fn what_the_freezer_holds_is_told_to_the_windows() {
    let (app, heard) = crate::wire::nodes::heard_app("freeze-frame").await;
    app.services.get::<SwapFreezeHold>().announce_swap_freeze();
    assert!(heard.first("swap-freeze:state").await["views"].is_array());
}

#[tokio::test(flavor = "multi_thread")]
async fn sustained_swap_is_told_to_the_windows_once_per_change() {
    let (app, heard) = crate::wire::nodes::heard_app("pressure").await;
    tell_pressure(&app, false);
    tell_pressure(&app, true);
    assert_eq!(heard.first("memory:pressure").await["pressure"], true, "the unchanged answer said nothing");
    assert_eq!(app.services.get::<Mutex<MemoryPressureSignal>>().lock().unwrap().frame()["pressure"], true);
}

use super::*;

#[test]
fn the_alarm_is_read_from_the_log_the_variable_names() {
    let log = std::env::temp_dir().join(format!("fseventsd-{}", std::process::id()));
    let now = topics_server_core::js::now_ms() as f64;
    std::fs::write(&log, format!(r#"{{"ts":{},"allarme":"full"}}"#, now / 1000.0)).unwrap();
    std::env::set_var("TOPICS_FSEVENTSD_LOG", &log);
    let named = fseventsd_alarm(now);
    std::env::remove_var("TOPICS_FSEVENTSD_LOG");
    let _ = std::fs::remove_file(log);
    assert_eq!((named, fseventsd_alarm(now)), (true, false));
}

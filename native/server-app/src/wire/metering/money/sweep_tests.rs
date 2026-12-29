//! The quota sweep against the deliveries that wait to write. @covers RUSTSRV-10

use std::sync::mpsc;

use super::*;
use crate::wire::landing::records::record_delivery;
use crate::wire::nodes::test_app;
use crate::wire::tasks::Board;

const SOON: Duration = Duration::from_secs(30);

/// Deliveries hold every reader and wait to write, while the round of the sweep holds
/// the writer and reads the pause it announces.
#[test]
fn the_sweep_reads_a_pause_while_deliveries_wait_to_write() {
    let server = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let answers = server.block_on(async { tokio::time::timeout(4 * SOON, tokio::spawn(sweep_and_deliveries())).await });
    // Not dropped: it would wait for the writes that wait for ever.
    server.shutdown_background();
    let all = [Ok(true); 5];
    assert_eq!(answers.expect("an answer in time").unwrap(), all, "the sweep and the deliveries wait for each other");
}

async fn sweep_and_deliveries() -> [Result<bool, mpsc::RecvTimeoutError>; 5] {
    let app = test_app("sweep-deliveries");
    let host = sweep_host(&app);
    let card = "INSERT INTO tasks (id, project_id, text, status, created_at, updated_at) VALUES ('c1', 'p', 'A card', 'review', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')";
    app.ctx.db.write(|db| db.execute(card, [])).await.unwrap();
    let runtime = tokio::runtime::Handle::current();
    let (inside, began) = mpsc::channel();
    let (go_on, wait) = mpsc::channel::<()>();
    let (told, answers) = mpsc::channel();

    let (db, round, handle) = (app.ctx.db.clone(), told.clone(), runtime.clone());
    std::thread::spawn(move || {
        let _entered = handle.enter();
        let info = db.write_blocking(|_| {
            inside.send(()).unwrap();
            wait.recv().unwrap();
            Ok(host.pause_info("p", None))
        });
        round.send(info.unwrap()["paused"] == json!(false)).unwrap();
    });
    began.recv_timeout(SOON).unwrap();
    for _ in 0..4 {
        let (board, told, handle) = (app.services.get::<Board>(), told.clone(), runtime.clone());
        std::thread::spawn(move || {
            let _entered = handle.enter();
            told.send(record_delivery(&board, "c1", Some("topics/a"), Some("abc"), None).is_ok()).unwrap();
        });
    }
    let free = || {
        let (db, (answer, read)) = (app.ctx.db.clone(), mpsc::channel());
        std::thread::spawn(move || {
            let _ = answer.send(db.read_blocking(|_| Ok(())).is_ok());
        });
        read.recv_timeout(Duration::from_millis(500)).is_ok()
    };
    // Bounded: 200 looks, 20 ms apart.
    let all_held = (0..200).any(|_| {
        std::thread::sleep(Duration::from_millis(20));
        !free()
    });
    assert!(all_held, "the deliveries never held every reader");
    go_on.send(()).unwrap();
    let until = std::time::Instant::now() + SOON;
    std::array::from_fn(|_| answers.recv_timeout(until.saturating_duration_since(std::time::Instant::now())))
}

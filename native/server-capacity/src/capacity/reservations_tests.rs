use super::super::testing::Rules;
use super::*;
use crate::ports::HeldMemory;

struct Board {
    persists: bool,
    task: Mutex<Result<Option<ReservedTask>, PortError>>,
    commands: Mutex<Result<Vec<String>, PortError>>,
    held_gb: Option<f64>,
    in_flight: bool,
    seat_taken: bool,
    table: Mutex<Vec<(String, f64)>>,
    refuses_writes: bool,
    comments: Mutex<Vec<String>>,
    logs: Mutex<Vec<String>>,
}

impl Default for Board {
    fn default() -> Self {
        Self {
            persists: true,
            task: Mutex::new(Ok(Some(card("in_progress", None)))),
            commands: Mutex::new(Ok(vec!["github-ci:unit".into()])),
            held_gb: Some(5.0),
            in_flight: false,
            seat_taken: false,
            table: Mutex::default(),
            refuses_writes: false,
            comments: Mutex::default(),
            logs: Mutex::default(),
        }
    }
}

impl ReservationSource for Board {
    fn persists(&self) -> bool {
        self.persists
    }
    fn set_reservation(&self, task_id: &str, gb: Option<f64>) -> Result<(), PortError> {
        if self.refuses_writes {
            return Err("locked".into());
        }
        let mut table = lock(&self.table);
        table.retain(|(id, _)| id != task_id);
        table.extend(gb.map(|gb| (task_id.to_string(), gb)));
        Ok(())
    }
    fn reservation(&self, task_id: &str) -> Result<Option<f64>, PortError> {
        Ok(lock(&self.table).iter().find(|(id, _)| id == task_id).map(|(_, gb)| *gb))
    }
    fn reserved_task_ids(&self) -> Result<Vec<String>, PortError> {
        Ok(lock(&self.table).iter().map(|(id, _)| id.clone()).collect())
    }
    fn task(&self, _task_id: &str) -> Result<Option<ReservedTask>, PortError> {
        lock(&self.task).clone()
    }
    fn check_commands(&self, _project_id: &str) -> Result<Vec<String>, PortError> {
        lock(&self.commands).clone()
    }
    fn remote_template(&self) -> String {
        String::new()
    }
    fn in_flight(&self, _task_id: &str) -> bool {
        self.in_flight
    }
    fn local_memory_seat_taken(&self) -> bool {
        self.seat_taken
    }
    fn held_memory(&self) -> Result<Option<HeldMemory>, PortError> {
        Ok(Some(HeldMemory { measurable: true, latest_gb: self.held_gb, held_gb: self.held_gb, covered_ms: 120_000.0 }))
    }
    fn is_cli_runtime(&self) -> bool {
        false
    }
    fn comments(&self, _task_id: &str) -> Result<Vec<String>, PortError> {
        Ok(lock(&self.comments).clone())
    }
    fn add_service_comment(&self, _task_id: &str, content: &str) -> Result<(), PortError> {
        lock(&self.comments).push(content.to_string());
        Ok(())
    }
    fn log(&self, message: &str, _error: &str) {
        lock(&self.logs).push(message.to_string());
    }
}

fn card(status: &str, weight: Option<&str>) -> ReservedTask {
    ReservedTask { id: "t".into(), project_id: "p".into(), status: status.into(), dispatch_weight: weight.map(str::to_string) }
}

fn manager(board: Board) -> (NoCheckReservations, Arc<Board>) {
    let board = Arc::new(board);
    (NoCheckReservations::new(Arc::default(), board.clone(), Arc::new(Rules)), board)
}

fn seated(board: Board) -> (NoCheckReservations, Arc<Board>) {
    let (manager, board) = manager(board);
    assert!(lock(&manager.ledger).reserve("t", 1.0));
    (manager, board)
}

fn taken(manager: &NoCheckReservations) -> bool {
    lock(&manager.ledger).has_any()
}

#[test]
fn only_a_light_card_of_a_board_without_local_checks_gets_the_seat() {
    let ask = |board: Board, weight| manager(board).0.reservation_for(&card("todo", weight));
    assert_eq!(ask(Board::default(), None), Some(1.0));
    assert_eq!(ask(Board::default(), Some("heavy")), None);
    assert_eq!(ask(Board { seat_taken: true, ..Board::default() }, None), None);
    assert_eq!(ask(Board { persists: false, ..Board::default() }, None), None);
    assert_eq!(ask(Board { held_gb: Some(2.9), ..Board::default() }, None), None);
    assert_eq!(ask(Board { held_gb: None, ..Board::default() }, None), None);
    assert_eq!(ask(Board { commands: Mutex::new(Ok(vec!["bun test".into()])), ..Board::default() }, None), None);
    assert_eq!(ask(Board { commands: Mutex::new(Err("no board".into())), ..Board::default() }, None), None);
    assert_eq!(seated(Board::default()).0.reservation_for(&card("todo", None)), None);
}

#[test]
fn a_restart_finds_the_seat_or_drops_it() {
    let saved = |gb| Mutex::new(vec![("t".to_string(), gb)]);
    let (kept, _) = manager(Board { table: saved(1.0), ..Board::default() });
    assert!(kept.restore(&card("in_progress", None)) && kept.restore(&card("in_progress", Some("heavy"))));
    assert!(!manager(Board::default()).0.restore(&card("in_progress", None)));
    let (heavy, board) = manager(Board { table: saved(1.0), ..Board::default() });
    assert!(!heavy.restore(&card("in_progress", Some("heavy"))) && lock(&board.table).is_empty());
    let (zero, board) = manager(Board { table: saved(0.0), ..Board::default() });
    assert!(!zero.restore(&card("in_progress", None)) && lock(&board.table).is_empty());
}

#[test]
fn a_running_card_loses_the_seat_when_it_becomes_heavy_or_its_board_checks_here() {
    let running = || Board { in_flight: true, ..Board::default() };
    let (still, _) = seated(running());
    still.release_inactive();
    assert!(taken(&still));
    let (heavy, _) = seated(Board { task: Mutex::new(Ok(Some(card("in_progress", Some("heavy"))))), ..running() });
    heavy.release_invalid();
    assert!(!taken(&heavy));
    let (checks, _) = seated(Board { commands: Mutex::new(Ok(vec!["bun test".into()])), ..running() });
    checks.release_invalid();
    assert!(!taken(&checks));
    for unreadable in [Board { commands: Mutex::new(Err("x".into())), ..running() }, Board { task: Mutex::new(Err("x".into())), ..running() }] {
        let (kept, _) = seated(unreadable);
        kept.release_invalid();
        assert!(taken(&kept));
    }
}

#[test]
fn a_card_no_longer_in_progress_gives_the_seat_back() {
    for (task, stays) in [(Ok(Some(card("in_progress", None))), true), (Ok(Some(card("review", None))), false), (Ok(None), false), (Err("x".to_string()), true)] {
        let (manager, _) = seated(Board { task: Mutex::new(task), ..Board::default() });
        manager.release_inactive();
        assert_eq!(taken(&manager), stays);
    }
    // The seat only the table remembers goes too.
    let (manager, board) = manager(Board { task: Mutex::new(Ok(None)), table: Mutex::new(vec![("old".into(), 1.0)]), ..Board::default() });
    manager.release_inactive();
    assert!(lock(&board.table).is_empty());
}

#[test]
fn the_start_is_said_once_per_attempt_and_a_refused_write_is_logged() {
    let (manager, board) = manager(Board { refuses_writes: true, ..Board::default() });
    manager.note_start("t", "a1", 1.0).unwrap();
    manager.note_start("t", "a1", 1.0).unwrap();
    manager.note_start("t", "a2", 0.42).unwrap();
    assert_eq!(*lock(&board.comments), [
        "Partenza in esenzione senza check locali, tentativo a1: prenotati 1.00 GB (stima nativa).", // allow-italian: the comment under test
        "Partenza in esenzione senza check locali, tentativo a2: prenotati 0.42 GB.", // allow-italian: the comment under test
    ]);
    manager.clear("t");
    assert_eq!(*lock(&board.logs), ["prenotazione senza check non azzerata per t"]); // allow-italian: the log line under test
}

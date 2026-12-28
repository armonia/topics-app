use super::*;
use crate::fake::FakePorts;
use topics_server_core::rusqlite::Connection;

const ORPHAN: &str = "guasto-maint-ci-orfano-box-1";
const NOW_MS: i64 = 1_800_000_000_000;

fn database(folders: &[&str]) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../server/db/migrations");
    let mut files: Vec<_> = std::fs::read_dir(dir).unwrap().map(|f| f.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "sql")).collect();
    files.sort();
    for file in files {
        db.execute_batch(&std::fs::read_to_string(&file).unwrap()).unwrap_or_else(|e| panic!("{}: {e}", file.display()));
    }
    db.execute_batch("PRAGMA foreign_keys = OFF").unwrap();
    for name in folders {
        db.execute(
            "INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES (?1, ?1, ?1, '/code/' || ?1, '2026-01-01', '2026-01-01')",
            [name],
        )
        .unwrap();
    }
    db
}

fn report(project: &str, runner: &str, description: Option<&str>) -> CureRequest {
    CureRequest {
        project_id: project_id_for_path(&format!("/code/{project}")),
        text: format!("CI job orphaned on runner {runner}"),
        description: description.map(str::to_string),
        cure_repo: None,
        created_by: "agent:session".into(),
        fingerprint: Some(format!("guasto-maint-ci-orfano-{runner}")),
        allow_duplicate: false,
    }
}

fn create(svc: &TaskService, req: &CureRequest, project_id: String, fingerprint: Option<String>) -> Task {
    let task = svc
        .create(&CreateTaskInput {
            project_id,
            text: req.text.clone(),
            description: req.description.clone(),
            fingerprint: fingerprint.or_else(|| req.fingerprint.clone()),
            created_by: Some(req.created_by.clone()),
            ..Default::default()
        })
        .unwrap();
    record_reporter(svc, &task.id, &task.id, req.fingerprint.as_deref()).unwrap();
    task
}

#[test]
fn a_fault_two_runners_report_is_one_card_on_the_project_that_cures_it() {
    let db = database(&["webapp", "fleet"]);
    let ports = FakePorts::at("2026-12-26T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    let env = GateEnv::default();
    let cure = Some("The fix is in the fleet scripts.");

    let first = report("webapp", "box-1", cure);
    let CurePlacement::Place { project_id, fingerprint, .. } = place_cure_card(&svc, &first, &env).unwrap() else { panic!("nothing to join yet") };
    assert_eq!(project_id, project_id_for_path("/code/fleet"), "born on the cure's board, not the reporter's");
    let born = create(&svc, &first, project_id.clone(), fingerprint);

    let second = place_cure_card(&svc, &report("webapp", "box-2", cure), &env).unwrap();
    let CurePlacement::Merged { task, answer_id, .. } = second else { panic!("the same fault opened a second card") };
    assert_eq!((task.id.as_str(), answer_id.as_str()), (born.id.as_str(), born.id.as_str()));
    assert!(has_several_reporters(&svc, &born.id).unwrap());
    assert_eq!(db.query_row("SELECT COUNT(*) FROM task_fault_reporters", [], |r| r.get::<_, i64>(0)).unwrap(), 2);

    // One runner back is not the fault cured; the last one is.
    assert!(hold_automated_close(&svc, &born.id, &project_id, &born.id).unwrap());
    assert!(!hold_automated_close(&svc, &born.id, &project_id, &born.id).unwrap());
    assert_eq!(fault_card_target(&svc, &born.id).unwrap().unwrap().project_id, project_id);
}

#[test]
fn a_fault_card_goes_to_its_cure_when_the_description_names_it() {
    let db = database(&["webapp", "fleet"]);
    let ports = FakePorts::at("2026-12-26T00:00:00.000Z");
    let svc = TaskService::new(&db, &ports);
    let env = GateEnv::default();

    let req = report("webapp", "box-1", None);
    let CurePlacement::Place { project_id, fingerprint, pending } = place_cure_card(&svc, &req, &env).unwrap() else { panic!("nothing to join yet") };
    assert!(pending && fingerprint.is_none());
    let born = create(&svc, &req, project_id.clone(), fingerprint);
    assert!(settle_cure_card(&svc, &born.id, &env, NOW_MS).unwrap().is_none(), "no description, no cure");

    db.execute("UPDATE tasks SET description = 'fix it in fleet' WHERE id = ?1", [&born.id]).unwrap();
    let settled = settle_cure_card(&svc, &born.id, &env, NOW_MS).unwrap().unwrap();
    assert_eq!(settled.task.project_id, project_id_for_path("/code/fleet"));
    assert_eq!(settled.moved_from.as_deref(), Some(project_id.as_str()));

    // A second card born before its description folds into the first.
    let late = report("webapp", "box-2", None);
    let late_born = create(&svc, &late, late.project_id.clone(), None);
    db.execute("UPDATE tasks SET description = 'fix it in fleet' WHERE id = ?1", [&late_born.id]).unwrap();
    let folded = settle_cure_card(&svc, &late_born.id, &env, NOW_MS).unwrap().unwrap();
    assert_eq!(folded.task.id, born.id);
    assert_eq!(folded.absorbed.unwrap().id, late_born.id);
    assert_eq!(fault_card_target(&svc, &late_born.id).unwrap().unwrap().task_id, born.id);
}

#[test]
fn work_on_the_cure_and_a_persons_card_stay_where_they_are() {
    assert_eq!(ci_fault_signature("Runner box-1 failing CI", None), ci_fault_signature("runner box-7 failing CI", None));
    assert_eq!(ci_fault_signature("Stop CI jobs being orphaned", Some("cure-work")), None);
    let db = database(&["webapp", "fleet"]);
    let ports = FakePorts::default();
    let svc = TaskService::new(&db, &ports);
    let mut person = report("webapp", "box-1", Some("fleet"));
    person.created_by = "human".into();
    let CurePlacement::Place { project_id, fingerprint, .. } = place_cure_card(&svc, &person, &GateEnv::default()).unwrap() else { panic!() };
    assert_eq!((project_id, fingerprint), (person.project_id, None));
}

//! The cargo folder the working copies of a project share.

use super::*;

#[test]
fn the_shared_cargo_folder_is_only_for_worktrees_of_the_root() {
    let bench = bench();
    let (row, path) = bench.worktree("work");
    let (foreign, _) = bench.foreign(&["-b", "theirs"]);
    let db = rusqlite::Connection::open(bench.base.join("topics.db")).expect("db");
    let topic = "INSERT INTO topics (session_key, worktree_id, project_path) VALUES (?, ?, ?)";
    db.execute(topic, rusqlite::params!["row", row.id, None::<String>]).expect("topic");
    db.execute(topic, rusqlite::params!["loose", None::<String>, path.to_string_lossy()]).expect("topic");
    db.execute(topic, rusqlite::params!["foreign", None::<String>, foreign]).expect("topic");
    let root = bench.base.join("worktrees");
    let roots = CargoRoots { shared: true, root: root.clone(), default_root: root.clone() };
    // On Windows a copy cannot mark its code apart, so nothing is shared.
    let wanted = cfg!(unix).then(|| root.join("_cache").join("cargo").join("proj"));
    let target = |key: &str, roots: &CargoRoots| worktree_cargo_env(&db, key, roots).map(|[(name, dir), ..]| (name, PathBuf::from(dir)));
    let wanted = wanted.map(|dir| ("CARGO_TARGET_DIR", dir));
    assert_eq!(target("row", &roots), wanted);
    assert_eq!(target("loose", &roots), wanted);
    assert_eq!(target("foreign", &roots), None);
    assert_eq!(target("nobody", &roots), None);
    assert_eq!(target("row", &CargoRoots { shared: false, ..roots }), None);
}

/// Two copies of one crate, one cargo folder, and the files of the second older
/// than the build of the first: cargo looks at dates, so without the mark of the
/// copy the second runs the code of the first.
///
/// @covers WORKTREE-STD-04
#[cfg(unix)]
#[test]
fn a_rust_test_runs_the_code_of_its_own_copy() {
    let bench = bench();
    let db = rusqlite::Connection::open(bench.base.join("topics.db")).expect("db");
    let root = bench.base.join("worktrees");
    let roots = CargoRoots { shared: true, root: root.clone(), default_root: root };
    let copies = ["first", "second"].map(|name| {
        let (row, path) = bench.worktree(name);
        db.execute("INSERT INTO topics (session_key, worktree_id) VALUES (?, ?)", [name, &row.id]).expect("topic");
        fs::create_dir(path.join("src")).expect("mkdir");
        fs::write(path.join("Cargo.toml"), "[package]\nname = \"probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n[workspace]\n").expect("write");
        fs::write(path.join("src/lib.rs"), format!("#[test]\nfn whose() {{ println!(\"code of {name}\"); }}\n")).expect("write");
        for file in ["Cargo.toml", "src/lib.rs"] {
            let hour_ago = std::time::SystemTime::now() - Duration::from_secs(3600);
            fs::File::options().write(true).open(path.join(file)).and_then(|f| f.set_modified(hour_ago)).expect("date");
        }
        (name, path)
    });
    for (name, path) in &copies {
        let env = worktree_cargo_env(&db, name, &roots).expect("a worktree of the root");
        let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
        let out = Command::new(cargo).args(["test", "--offline", "--lib", "--", "--nocapture"]).current_dir(path).envs(env).output().expect("cargo");
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(said.contains(&format!("code of {name}")), "{name}: {said}{}", String::from_utf8_lossy(&out.stderr));
        assert!(!sh(path, &["status", "--porcelain"]).contains("cargo"), "the mark is not in the files of the copy");
    }
    // The incremental state of every copy was more than half of the folder.
    let kept = fs::read_dir(bench.base.join("worktrees/_cache/cargo/proj/debug/incremental")).map_or(0, |entries| entries.count());
    assert_eq!(kept, 0, "no incremental state is kept");
}

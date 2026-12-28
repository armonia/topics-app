//! The release after a land, end to end on a checkout of its own.

use topics_server_core::Ctx;

use super::*;

#[test]
fn a_landed_client_change_is_published_in_the_checkout_of_the_settings() {
    let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
    let _entered = runtime.enter();
    let folder = std::env::temp_dir().join(format!("release-after-land-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&folder);
    let checkout = folder.join("checkout");
    std::fs::create_dir_all(checkout.join("scripts")).unwrap();
    std::fs::create_dir_all(checkout.join("client")).unwrap();
    // The build stands in: it writes the page where it was told to.
    std::fs::write(checkout.join("scripts/build-client.ts"), "const out = process.argv[3]; await Bun.write(out + '/assets/app-1.js', '1'); await Bun.write(out + '/index.html', '<!doctype html><html><head><script type=\"module\" src=\"/assets/app-1.js\"></script></head><body>built ' + await Bun.file('client/page').text() + '</body></html>');\n").unwrap();
    std::fs::write(checkout.join("client/page"), "one").unwrap();
    let at = checkout.to_string_lossy().into_owned();
    let git = |args: &[&str]| {
        let who = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
        let done = std::process::Command::new("git").arg("-C").arg(&checkout).args(who).args(args).output().unwrap();
        assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
        String::from_utf8_lossy(&done.stdout).trim().to_string()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["add", "."]);
    git(&["commit", "-qm", "one"]);
    let booted = Releases::read(&checkout);
    git(&["checkout", "-qb", "card"]);
    std::fs::write(checkout.join("client/page"), "two").unwrap();
    git(&["commit", "-qam", "two"]);
    let landed = git(&["rev-parse", "HEAD"]);
    git(&["checkout", "-q", "main"]);

    let data = folder.join("data");
    let options = topics_server_db::OpenOptions { data_dir: data.clone(), migrations: topics_server_db::MigrationSource::Embedded, retired: false, fenced: false };
    drop(topics_server_db::Database::open(&options, &topics_server_db::SystemEnv).unwrap());
    let bun = topics_server_core::Bun::new(1, "test");
    let ctx = Ctx {
        db: topics_server_core::Db::new(Some(topics_server_db::database_file_path(&data, false)), [topics_server_core::SOLE_WRITER.to_string()]),
        home: folder.join("home"),
        data_dir: data,
        caller: topics_server_core::Caller::unknown(),
        events: topics_server_core::Events::new(bun.clone()),
        bun,
    };
    let app = App::build(ctx, folder.clone(), 1);
    app.services.swap(Arc::new(booted));
    let ask = || release(&app, runtime.handle(), folder.join("work"), &at, &landed[..8]);
    assert!(ask().is_none(), "no checkout in the settings: nothing is released");

    let set = at.clone();
    runtime.block_on(app.ctx.db.write(move |db| {
        db.execute("INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES (1, '')", [])?;
        db.execute("UPDATE app_settings SET production_checkout = ?1 WHERE id = 1", [set]).map(|_| ())
    })).unwrap();
    let out = ask().expect("a release").expect("it runs");
    assert_eq!(out["status"], "published-client", "{out}");
    let page = std::fs::read_to_string(checkout.join("public/index.html")).unwrap();
    assert!(page.contains("built two"), "{page}");
    assert_eq!(git(&["rev-parse", "HEAD"]), landed);
    let _ = std::fs::remove_dir_all(&folder);
}

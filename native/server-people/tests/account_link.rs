//! Linking a remote account, on a database migrated as the server migrates it:
//! it lands on the acting person or nowhere, and no branch adds a person. The
//! account service is a local stub.
//!
//! @covers ACCOUNT-01

use std::io::{Read, Write};
use std::net::TcpListener;

use topics_server_core::rusqlite::Connection;
use topics_server_db::{Database, MigrationSource, OpenOptions, SystemEnv};
use topics_server_people::solo::{account, reqwest};

struct Bench {
    db: Connection,
    folder: std::path::PathBuf,
    /// The owner of the installation, the only person of a new database.
    me: String,
}

impl Drop for Bench {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

impl Bench {
    fn new(name: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("topics-account-link-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        let options = OpenOptions { data_dir: folder.clone(), migrations: MigrationSource::default(), retired: false, fenced: false };
        let database = Database::open(&options, &SystemEnv).expect("database");
        let path = database.opened().path.clone();
        database.close(&SystemEnv).expect("close");
        let db = Connection::open(path).expect("connection");
        let me = account::acting_person(&db, None).expect("owner");
        db.execute("UPDATE people SET display_name = 'Local name' WHERE id = ?", [&me]).expect("name");
        Self { db, folder, me }
    }

    fn add(&self, id: &str, email: Option<&str>, remote: Option<&str>, revoked: Option<i64>) {
        self.db
            .execute("INSERT INTO people (id, display_name, email, remote_id, revoked_at, created_at, updated_at) VALUES (?1, ?1, ?2, ?3, ?4, 1, 1)", (id, email, remote, revoked))
            .expect("person");
    }

    fn link(&self, account_id: &str, email: &str, acting: Option<&str>) -> Result<String, &'static str> {
        let identity = account::Identity { account_id: account_id.into(), email: email.into(), display_name: Some("Remote name".into()) };
        account::link(&self.db, &identity, acting, 7000)
    }

    /// Every person as `id|account|address|name`: a branch that adds or moves one shows here.
    fn people(&self) -> Vec<String> {
        let mut read = self.db.prepare("SELECT id || '|' || coalesce(remote_id, '') || '|' || coalesce(email, '') || '|' || display_name FROM people ORDER BY id").expect("query");
        let rows = read.query_map([], |r| r.get::<_, String>(0)).expect("rows");
        rows.map(|r| r.expect("row")).collect()
    }

    fn mine(&self) -> String {
        let start = format!("{}|", self.me);
        let people = self.people();
        let found = people.iter().find_map(|p| p.strip_prefix(start.as_str()));
        found.expect("the owner").to_string()
    }
}

#[test]
fn account_link_lands_on_the_acting_person_and_adds_nobody() {
    // Two installations and one account: each keeps its own person.
    for name in ["first", "second"] {
        let bench = Bench::new(name);
        let before = bench.people().len();
        // Already in the address book with that address, written in another case.
        bench.db.execute("UPDATE people SET email = 'ADA@example.com' WHERE id = ?", [&bench.me]).expect("address");

        assert_eq!(bench.link("acc-1", "ada@example.com", Some(&bench.me)), Ok(bench.me.clone()));
        assert_eq!(bench.mine(), "acc-1|ada@example.com|Local name", "a name chosen here stays");
        // The same account again is the same answer.
        assert_eq!(bench.link("acc-1", "ada@example.com", Some(&bench.me)), Ok(bench.me.clone()));
        assert_eq!(bench.mine(), "acc-1|ada@example.com|Local name");
        assert_eq!(bench.people().len(), before);
    }

    // The remote name only fills an empty one.
    let bench = Bench::new("nameless");
    bench.db.execute("UPDATE people SET display_name = '' WHERE id = ?", [&bench.me]).expect("name");
    assert_eq!(bench.link("acc-1", "ada@example.com", Some(&bench.me)), Ok(bench.me.clone()));
    assert_eq!(bench.mine(), "acc-1|ada@example.com|Remote name");
}

#[test]
fn account_link_refuses_each_case_by_its_name_and_changes_nobody() {
    let bench = Bench::new("refused");
    bench.add("other", Some("other@example.com"), Some("acc-other"), None);
    bench.add("gone", Some("gone@example.com"), Some("acc-gone"), Some(2));
    let me = Some(bench.me.as_str());
    let refused = |account_id: &str, email: &str, acting: Option<&str>, why: &'static str| {
        let before = bench.people();
        assert_eq!(bench.link(account_id, email, acting), Err(why), "{account_id} {email} {acting:?}");
        assert_eq!(bench.people(), before, "{why}: nobody is added, moved or changed");
    };

    refused("acc-other", "new@example.com", me, "belongs_to_other_person");
    refused("acc-new", "other@example.com", me, "belongs_to_other_person");
    refused("acc-gone", "new@example.com", me, "person_revoked");
    refused("acc-new", "gone@example.com", me, "person_revoked");
    // Nobody to link to, and a revoked person does not come back this way.
    for acting in [None, Some(""), Some("nobody"), Some("gone")] {
        refused("acc-new", "new@example.com", acting, "no_person");
    }

    assert_eq!(bench.link("acc-1", "ada@example.com", me), Ok(bench.me.clone()));
    refused("acc-2", "ada@example.com", me, "already_linked_other");
}

#[test]
fn account_link_taken_off_leaves_the_address_and_can_be_repeated() {
    let bench = Bench::new("unlink");
    bench.link("acc-1", "ada@example.com", Some(&bench.me)).expect("linked");
    for _ in 0..2 {
        assert_eq!(account::unlink(&bench.db, Some(&bench.me), 8000), Ok(()));
        assert_eq!(bench.mine(), "|ada@example.com|Local name");
    }
}

/// Answers one request with `body`.
fn stub(body: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("address"));
    std::thread::spawn(move || {
        let Ok((mut socket, _)) = listener.accept() else { return };
        let mut request = Vec::new();
        let mut chunk = [0u8; 4096];
        // The body is one JSON object: it is whole at its closing brace.
        while !request.ends_with(b"}") {
            match socket.read(&mut chunk) {
                Ok(n) if n > 0 => request.extend_from_slice(&chunk[..n]),
                _ => return,
            }
        }
        let _ = write!(socket, "HTTP/1.1 200 X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
    });
    base
}

#[tokio::test]
async fn account_link_reads_no_identity_out_of_an_incomplete_answer() {
    let client = reqwest::Client::builder().no_proxy().build().expect("client");
    // No account; then no address, neither in the answer nor in what was asked.
    for (answer, asked) in [
        (r#"{"email":"ada@example.com"}"#, "ada@example.com"),
        (r#"{"accountId":"  ","email":"ada@example.com"}"#, "ada@example.com"),
        (r#"{"accountId":"acc-1","email":"not an address"}"#, "neither"),
    ] {
        let base = stub(answer);
        assert_eq!(account::verify_code(&client, Some(&base), "inst", asked, "123456").await, Err("bad_response"), "{answer}");
    }
}

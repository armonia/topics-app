//! Checks the browser profiles on real Tauri windows and real WebKit stores, with
//! the pane commands of the app and two made-up sites on loopback (`localhost` and
//! `127.0.0.1`), each writing down the cookie it was sent:
//!   - the person's tabs share a sign-in, an agent's page does not, both ways;
//!   - reading a tab's cookies answers with the open site only, and an agent does
//!     not take it to another one;
//!   - closing a tab leaves the others signed in;
//!   - a saved state laid by itself does not replace a sign-in that is there;
//!   - a tab that had its own store keeps it, and its sign-in is brought over with
//!     the old file untouched;
//!   - "keep this tab separate" starts it empty;
//!   - on all three kinds of store a site is asked as Safari asks it, so it sends its
//!     current page (browser_identity.rs);
//!   - all of it is still so after a restart.
//! Never takes the focus. Exit 0 = all of it.
#[cfg(target_os = "macos")]
fn main() {
    use app_lib::pane_checks as panes;
    use std::io::{Read, Write};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    // The second run is the app started again on the same stores.
    let again = std::env::args().any(|a| a == "--again");

    // (path, cookie) of every request.
    let seen: Arc<Mutex<Vec<(String, String)>>> = Arc::default();
    let server = std::net::TcpListener::bind("127.0.0.1:0").expect("a loopback port");
    let port = server.local_addr().unwrap().port();
    // Path of every request not signed like Safari.
    let unsigned: Arc<Mutex<Vec<String>>> = Arc::default();
    let log = seen.clone();
    let bare = unsigned.clone();
    std::thread::spawn(move || {
        for mut stream in server.incoming().flatten() {
            let (log, bare) = (log.clone(), bare.clone());
            std::thread::spawn(move || {
                let mut buf = vec![0u8; 16384];
                let n = stream.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let cookie = head
                    .lines()
                    .find_map(|l| l.split_once(": ").filter(|(k, _)| k.eq_ignore_ascii_case("cookie")).map(|(_, v)| v.to_string()))
                    .unwrap_or_default();
                let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
                let set = path.strip_prefix("/login/").map(|who| format!("set-cookie: who={who}; Path=/; Max-Age=86400; HttpOnly\r\n")).unwrap_or_default();
                let signed = head.lines().any(|l| {
                    let l = l.to_ascii_lowercase();
                    l.starts_with("user-agent: ") && l.contains(" version/") && l.contains(" safari/")
                });
                if !signed {
                    bare.lock().unwrap().push(path.clone());
                }
                log.lock().unwrap().push((path, cookie));
                let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncache-control: no-store\r\n{set}content-length: 4\r\nconnection: close\r\n\r\npage");
            });
        }
    });

    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "io.armonia.topics.profile-check".into();
    tauri::Builder::default()
        .setup(move |app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            // Beyond any screen, and never focused.
            tauri::window::WindowBuilder::new(app, "main").inner_size(500.0, 400.0).position(-20000.0, -20000.0).focused(false).build()?;
            let app = app.handle().clone();
            std::thread::spawn(move || {
                let mut ok = true;
                let mut check = |what: &str, got: String, want: &str| {
                    let good = got == want;
                    println!("{} {what}: {got:?}{}", if good { "ok " } else { "RED" }, if good { String::new() } else { format!(", wanted {want:?}") });
                    ok &= good;
                };
                let pause = |ms: u64| std::thread::sleep(Duration::from_millis(ms));
                // The cookie a pane sends to a page asked for the first time. The page has to
                // arrive too: WebKit can drop a navigation that starts while another is on
                // its way to a new site.
                let mut turn = 0;
                let mut sends = |id: &str, host: &str, path: &str| {
                    turn += 1;
                    let path = if path.is_empty() { format!("/look/{turn}") } else { path.to_string() };
                    let url = format!("http://{host}:{port}{path}");
                    panes::open(&app, id, "about:blank").and_then(|()| panes::navigate(&app, id, &url)).expect("the pane");
                    for _ in 0..200 {
                        let asked = seen.lock().unwrap().iter().rev().find(|r| r.0 == path).map(|r| r.1.clone());
                        match asked {
                            Some(cookie) if panes::shown(&app, id) == url => return cookie,
                            _ => pause(100),
                        }
                    }
                    println!("RED {id} never showed {url}");
                    std::process::exit(1);
                };
                let (root, old) = panes::store("new-old").expect("the folder of the stores");
                let old_file = root.join(&old).join("Cookies/Cookies.binarycookies");

                if again {
                    check("after a restart the person is still in", sends("new-c", "localhost", ""), "who=ann");
                    check("an agent's page still has its own", sends("chat-1", "localhost", ""), "who=bot");
                    check("a separate tab is still apart", sends("new-b", "localhost", ""), "who=ben");
                    check("every store asks as Safari", unsigned.lock().unwrap().join(" "), "");
                    println!("{}", if ok { "all good" } else { "something is red" });
                    std::process::exit(i32::from(!ok));
                }

                // A tab from before the profiles: a store of its own, signed in to 127.0.0.1.
                panes::keep_separate(&app, "new-old").expect("a store of its own");
                sends("new-old", "127.0.0.1", "/login/old");
                for _ in 0..300 {
                    if old_file.exists() { break; }
                    pause(100);
                }
                let before = std::fs::read(&old_file).expect("the cookies of the old store on disk");
                let _ = std::fs::remove_file(root.with_file_name("browser-profile-import.json"));
                panes::import_sign_ins(&app);
                let list = root.with_file_name("browser-profile-import.json");
                for _ in 0..200 {
                    if list.exists() { break; }
                    pause(100);
                }
                let list = std::fs::read_to_string(&list).unwrap_or_default();
                check("the import names the site", list.contains("\"127.0.0.1\"").to_string(), "true");
                check("and says no value", list.contains("old").to_string(), "false");
                check("a new tab finds the sign-in", sends("new-a", "127.0.0.1", ""), "who=old");
                check("the old store is as it was", (std::fs::read(&old_file).ok().as_ref() == Some(&before)).to_string(), "true");
                sends("new-old", "localhost", "/login/zoe");
                pause(500);
                check("the old tab keeps its store", sends("new-a", "localhost", ""), "");

                sends("new-a", "localhost", "/login/ann");
                pause(500);
                check("the person's tabs share a sign-in", sends("new-b", "localhost", ""), "who=ann");
                check("an agent's page does not get it", sends("chat-1", "localhost", ""), "");
                sends("chat-1", "localhost", "/login/bot");
                pause(500);
                check("nor the person the agent's", sends("new-b", "localhost", ""), "who=ann");
                check("two agent pages share theirs", sends("term-2", "localhost", ""), "who=bot");

                let sites = |id: &str| {
                    let jar: Vec<serde_json::Value> = serde_json::from_str(&panes::cookies(&app, id).unwrap_or_default()).unwrap_or_default();
                    let mut sites: Vec<String> = jar.iter().filter_map(|c| c["domain"].as_str().map(str::to_string)).collect();
                    sites.sort();
                    sites.join(" ")
                };
                check("only the open site's cookies leave a tab", sites("new-b"), "localhost");
                // This one signed in to both sites, in a store of its own.
                check("nor the other site's, from a tab that has both", sites("new-old"), "localhost");

                let may = |id: &str, host: &str| panes::agent_may_open(&app, id, &format!("http://{host}/")).to_string();
                check("an agent stays on the site of the person's tab", may("new-b", "localhost"), "true");
                check("and does not take it elsewhere", may("new-b", "127.0.0.1"), "false");
                check("its own page goes anywhere", may("chat-1", "127.0.0.1"), "true");

                let stale = r#"[{"name":"who","value":"weeks-ago","domain":"localhost","path":"/","expires":4102444800,"httpOnly":true}]"#;
                panes::lay_saved(&app, "new-b", stale).expect("a saved state");
                check("a saved state leaves the sign-in alone", sends("new-b", "localhost", ""), "who=ann");

                panes::close(&app, "new-a").expect("the tab closes");
                pause(1500);
                check("closing a tab signs nobody out", sends("new-b", "localhost", ""), "who=ann");
                let (_, own) = panes::store("new-a").unwrap();
                check("and makes no store of its own", root.join(own).exists().to_string(), "false");

                check("a tab asks to be apart", panes::keep_separate(&app, "new-b").map_or_else(|e| e, |b| b.to_string()), "true");
                panes::close(&app, "new-b").expect("the tab closes");
                pause(1500);
                check("it starts with no sign-in", sends("new-b", "localhost", ""), "");
                sends("new-b", "localhost", "/login/ben");
                pause(500);
                check("and leaves the others theirs", sends("new-c", "localhost", ""), "who=ann");

                // The person's store, the agents' and the two of their own have all asked by now.
                check("every store asks as Safari", unsigned.lock().unwrap().join(" "), "");

                // Time for the network process to write, then the app is started again. The
                // sites are told apart by host, so the new port does not matter.
                pause(12_000);
                let second = std::process::Command::new(std::env::current_exe().unwrap()).arg("--again").status();
                ok &= second.is_ok_and(|s| s.success());
                println!("{}", if ok { "all good" } else { "something is red" });
                std::process::exit(i32::from(!ok));
            });
            Ok(())
        })
        .run(context)
        .expect("the check window opens");
}

#[cfg(not(target_os = "macos"))]
fn main() {}

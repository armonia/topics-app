//! Driver of the parity test of area `security`: one JSON request per line on
//! stdin (`{"op":..,"args":{..}}`), one JSON answer per line on stdout.

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use topics_server_core::rusqlite::Connection;
use topics_server_system_around::security::ports::*;
use topics_server_system_around::security::*;

struct Files;
impl AtomicWrite for Files {
    fn write_atomic(&self, path: &Path, data: &[u8], _mode: u32) -> std::io::Result<()> {
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, data)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(_mode))?;
        }
        std::fs::rename(tmp, path)
    }
}

/// Grants answered from the tables of the request.
struct FakeGrants(Value);
impl Grants for FakeGrants {
    fn principals_rev(&self) -> i64 {
        self.0["rev"].as_i64().unwrap_or(0)
    }
    fn resolve_principals(&self, device: &str) -> Principals {
        let p = &self.0["devices"][device];
        Principals {
            list: p["list"].as_array().into_iter().flatten().map(|s| Principal { kind: s["kind"].as_str().unwrap_or("").into(), id: s["id"].as_str().unwrap_or("").into() }).collect(),
            person_id: p["personId"].as_str().map(str::to_string),
            confined: p["confined"].as_bool().unwrap_or(true),
            rev: self.principals_rev(),
        }
    }
    fn is_guest_safe_frame(&self, kind: &str) -> bool {
        self.0["safe"].as_array().is_some_and(|a| a.iter().any(|k| k == kind))
    }
    fn has_grant(&self, principals: &[Principal], resource: &str, id: &str) -> bool {
        principals.iter().any(|p| self.0["grants"].as_array().is_some_and(|a| a.iter().any(|g| *g == json!([p.kind, p.id, resource, id]))))
    }
}

struct Acting(Connection);
impl Orgs for Acting {
    fn acting_person_id(&self, _device: Option<&str>) -> Option<String> {
        self.0.query_row("SELECT person_id FROM installation_owners ORDER BY is_default DESC LIMIT 1", [], |r| r.get(0)).ok()
    }
}

#[derive(Default)]
struct Recorder {
    revoke_fails: Option<String>,
    board: Value,
    calls: Mutex<Vec<Value>>,
}
impl Recorder {
    fn push(&self, call: Value) {
        self.calls.lock().unwrap_or_else(|p| p.into_inner()).push(call);
    }
}
impl NodeRevoker for Recorder {
    fn revoke_delegated_request(&self, base: &str, id: &str, claim: Option<&str>, capability: Option<&str>) -> Result<(), String> {
        self.push(json!(["revoke", base, id, claim, capability]));
        self.revoke_fails.clone().map_or(Ok(()), Err)
    }
}
impl BoardTasks for Recorder {
    fn delete_task(&self, project: &str, task: &str) -> Result<Option<BoardAnswer>, String> {
        self.push(json!(["delete", project, task]));
        let answer = &self.board[task];
        if let Some(error) = answer["throw"].as_str() {
            return Err(error.into());
        }
        Ok(answer["status"].as_u64().map(|status| BoardAnswer { status: status as u16, body: answer.get("body").cloned() }))
    }
}
impl Notifications for Recorder {
    fn record(&self, notification: Value) {
        self.push(json!(["notify", notification]));
    }
}

struct Profile(Value);
impl ProfileSource for Profile {
    fn app_settings(&self) -> Value {
        self.0["settings"].clone()
    }
    fn profile_stats(&self) -> Result<Value, String> {
        self.0.get("stats").filter(|s| !s.is_null()).cloned().ok_or("no stats".into())
    }
    fn owner_name(&self) -> Option<String> {
        self.0["owner"].as_str().map(str::to_string)
    }
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}

fn opt<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v[key].as_str()
}

fn map(v: &Value) -> HashMap<String, String> {
    v.as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array().into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect()
}

fn outcome<T: serde::Serialize, E: std::fmt::Display>(r: Result<T, E>) -> Value {
    match r {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "error": e.to_string() }),
    }
}

fn db(a: &Value) -> Connection {
    Connection::open(s(a, "db")).expect("test database")
}

#[derive(Default)]
struct State {
    license: Option<license::LicenseService>,
    staging: HashMap<String, Arc<outbound_staging::Staging>>,
    frozen: Vec<outbound_staging::FrozenAttachments>,
    store: Option<Box<dyn secrets::SecretStore>>,
    log: Arc<Mutex<Vec<Value>>>,
    code: Option<person_key::PersonKeyCode>,
    keys: Option<person_key::PersonKeys>,
}

fn run(state: &mut State, op: &str, a: &Value) -> Value {
    let now = a["now"].as_i64().unwrap_or(0);
    match op {
        "hook" => json!({ "loopback": small::is_loopback_host(opt(a, "host")), "bearer": small::bearer_matches(opt(a, "authorization"), opt(a, "token")) }),
        "strip" => json!([small::strip_ctrl(&a["input"]), small::strip_ctrl_or_null(&a["input"])]),
        "jsonBody" => Value::Object(small::read_json_object(s(a, "body").as_bytes())),
        "realPath" => json!(small::real_path_for_new_entry(Path::new(s(a, "cwd")), s(a, "input"))),
        "socket" => {
            let grants = FakeGrants(a["grants"].clone());
            let mut data = access::SocketData { device_id: opt(a, "deviceId").map(str::to_string), principal: None };
            json!([access::socket_may_receive_frame(&grants, &mut data, &a["message"]), access::socket_may_read_topic(&grants, &mut data, s(a, "topicId"))])
        }
        "visibility" => {
            let grants = FakeGrants(a["grants"].clone());
            let who = access::observer_from_device(&grants, opt(a, "deviceId"));
            json!([access::sees_project(&who, &access::visibility_of(&a["project"])), access::project_envelope_for(&who, s(a, "kind"), &a["project"])])
        }
        "parseSender" => match identities::parse_sender(&a["raw"]) {
            None => Value::Null,
            Some(x) if x.owner => json!({ "channel": x.channel, "id": x.id, "name": x.name, "owner": true }),
            Some(x) => json!({ "channel": x.channel, "id": x.id, "name": x.name }),
        },
        "normalizeId" => json!(identities::normalize_external_id(s(a, "channel"), s(a, "id"))),
        "senderAllowed" => json!(identities::sender_allowed(opt(&a["identity"], "role"), opt(&a["identity"], "delegatedAuthorizationId"))),
        "author" => {
            let orgs = Acting(db(a));
            let conn = db(a);
            match identities::parse_sender(&a["sender"]) {
                Some(sender) => outcome(identities::author_for_sender(&conn, &orgs, &sender, now)),
                None => Value::Null,
            }
        }
        "channelOnly" => outcome(identities::channel_only_people(&db(a)).map(|set| {
            let mut ids: Vec<String> = set.into_iter().collect();
            ids.sort();
            ids
        })),
        "merge" => outcome(identities::merge_channel_person(&db(a), s(a, "from"), s(a, "into"), now)),
        "licenseVerify" => {
            let built_in: &[&str] = if a["builtIn"] == true { &license::BUILT_IN_KEYS } else { &[] };
            let keys = license::load_keys(&map(&a["env"]), built_in);
            let e = license::verify_token(s(a, "token"), &keys, s(a, "iid"), now as f64);
            let ask = |r| license::allowed(&e, r);
            json!([
                e.on_the_wire(),
                ask(license::Request::LocalUse),
                ask(license::Request::LanAccess),
                ask(license::Request::RemoteAccess),
                ask(license::Request::AddPersonToGroup { live_members: a["members"].as_f64().unwrap_or(0.0) }),
                license::granted_base_url(Some("wss://relay.test"), &e),
            ])
        }
        "licenseNew" => {
            state.license = Some(license::LicenseService::new(s(a, "stateDir").into(), map(&a["env"]), s(a, "iid").into()));
            Value::Null
        }
        "licenseState" | "licenseInstall" | "licenseRemove" => {
            let Some(service) = &state.license else { return json!("no service") };
            match op {
                "licenseState" => service.state(now as f64),
                "licenseInstall" => service.install(s(a, "token"), now as f64),
                _ => service.remove(now as f64),
            }
            .on_the_wire()
        }
        "licenseSwitch" => {
            let mut switch = license::LicenseSwitch::default();
            let log = std::cell::RefCell::new(Vec::new());
            for step in a["steps"].as_array().into_iter().flatten() {
                let entitled = step["entitled"] == true;
                let state = || {
                    log.borrow_mut().push("asked");
                    license::Entitlement { remote_access: entitled, ..license::Entitlement::free("i", license::Reason::Valid) }
                };
                switch.reconcile(step["available"] == true, state, license::Request::RemoteAccess, || log.borrow_mut().push("start"), || log.borrow_mut().push("stop"));
                log.borrow_mut().push(if switch.is_on() { "on" } else { "off" });
            }
            json!(log.into_inner())
        }
        "socketSequence" => {
            let mut data = access::SocketData { device_id: opt(a, "deviceId").map(str::to_string), principal: None };
            let steps = a["steps"].as_array().into_iter().flatten();
            json!(steps.map(|grants| {
                let may = access::socket_may_receive_frame(&FakeGrants(grants.clone()), &mut data, &a["message"]);
                json!([may, data.principal.as_ref().map(|p| (p.confined, p.rev))])
            }).collect::<Vec<_>>())
        }
        "secretReal" => {
            let opts = secrets::AgeOptions {
                allowlist: secrets::Allowlist::new(strings(&a["names"])),
                identity: opt(a, "identity").map(str::to_string),
                identity_path: opt(a, "identityPath").map(PathBuf::from),
                credentials_dir: opt(a, "credentialsDir").map(PathBuf::from),
                secrets_path: s(a, "secretsPath").into(),
            };
            state.store = Some(Box::new(secrets::AgeStore::new(opts, secrets::system_age_runner(), Arc::new(Files))));
            state.log = Arc::default();
            Value::Null
        }
        "secretConcurrent" => {
            use secrets::SecretStore;
            // Two stores over the same file, packing at once.
            let store = |path: &Value| {
                let opts = secrets::AgeOptions {
                    allowlist: secrets::Allowlist::new(strings(&a["names"])),
                    identity: opt(a, "identity").map(str::to_string),
                    secrets_path: path.as_str().unwrap_or("").into(),
                    ..Default::default()
                };
                secrets::AgeStore::new(opts, secrets::system_age_runner(), Arc::new(Files))
            };
            let (first, second) = (store(&a["paths"][0]), store(&a["paths"][1]));
            let entry = |name: &str, value: &str| vec![(name.to_string(), value.to_string())];
            let names = strings(&a["names"]);
            let (n0, n1) = (names.first().cloned().unwrap_or_default(), names.get(1).cloned().unwrap_or_default());
            let _ = first.pack(&entry(&n0, "seed"));
            std::thread::scope(|scope| {
                scope.spawn(|| first.pack(&entry(&n0, "one")));
                scope.spawn(|| second.pack(&entry(&n1, "two")));
            });
            outcome(store(&a["paths"][0]).unpack().map(|m| m.into_iter().collect::<std::collections::BTreeMap<_, _>>()))
        }
        "mailConfig" => outcome(outbound_config::read_mail_config(&map(&a["env"]))),
        "pickAccount" => outcome(outbound_config::read_mail_config(&map(&a["env"])).and_then(|c| outbound_config::pick_account(&c, opt(a, "account")).cloned())),
        "googleConfig" => outcome(outbound_config::read_google_config(&map(&a["env"]))),
        "googleClient" => outcome(outbound_config::read_google_client(s(a, "file"), |f| std::fs::read_to_string(f))),
        "cliPath" => outcome(outbound_cli::resolve_cli_path(s(a, "value"), s(a, "variable"), s(a, "home"), Some(&strings(&a["searchDirs"])), opt(a, "pathEnv"))),
        "runCli" => {
            let r = outbound_cli::run_cli(
                s(a, "file"),
                &strings(&a["argv"]),
                &map(&a["env"]),
                opt(a, "cwd").map(Path::new),
                Duration::from_millis(a["timeoutMs"].as_u64().unwrap_or(1000)),
                a["cap"].as_u64().map(|c| c as usize),
            );
            let drained = r.drained.map(|d| d.recv_timeout(Duration::from_secs(10)).is_ok());
            // The text of a failed spawn belongs to the runtime.
            let stderr = if r.exit_code.is_none() && !r.timed_out && !r.stderr.is_empty() { "<spawn>".into() } else { r.stderr };
            json!({ "exitCode": r.exit_code, "stdout": r.stdout, "stderr": stderr, "timedOut": r.timed_out, "drained": drained })
        }
        "freeze" => {
            let staging = state.staging.entry(s(a, "root").into()).or_insert_with(|| Arc::new(outbound_staging::Staging::new(s(a, "root").into()))).clone();
            let sources: Vec<(PathBuf, String)> = a["sources"].as_array().into_iter().flatten().map(|x| (s(x, "path").into(), s(x, "name").into())).collect();
            let r = staging.freeze(s(a, "session"), &sources, None);
            if let Ok(frozen) = &r {
                state.frozen.push(frozen.clone());
            }
            outcome(r)
        }
        "verify" | "discard" => {
            let Some(frozen) = a["index"].as_u64().and_then(|i| state.frozen.get(i as usize)) else { return json!("no freeze") };
            if op == "verify" {
                return outcome(outbound_staging::verify_frozen(frozen));
            }
            if let Some(staging) = state.staging.get(s(a, "root")) {
                staging.discard(&frozen.dir);
            }
            json!(frozen.dir.exists())
        }
        "sendsMail" => json!(outbound_summary::gmail_sends_mail(s(a, "service"), s(a, "resource"), opt(a, "subresource"), s(a, "method"))),
        "cut" => json!(outbound_summary::announced_cut(s(a, "text"), a["max"].as_u64().unwrap_or(0) as usize)),
        "decodeMail" => json!(outbound_summary::decode_raw_mail(&a["body"])),
        "summary" => json!(outbound_summary::google_write_summary(s(a, "call"), opt(a, "params"), opt(a, "body"), &a["bodyValue"], a["maxChars"].as_u64().unwrap_or(0) as usize)),
        "secretKeychain" | "secretAge" => {
            state.log = Arc::default();
            let log = state.log.clone();
            let allow = secrets::Allowlist::new(strings(&a["names"]));
            let script = a["script"].clone();
            state.store = Some(if op == "secretKeychain" {
                // A Keychain in memory; the script makes it misbehave.
                let items: Mutex<HashMap<String, String>> = Mutex::new(map(&script["items"]));
                let runner: secrets::CommandRunner = Arc::new(move |cmd, args, stdin| {
                    log.lock().unwrap_or_else(|p| p.into_inner()).push(json!([cmd, args, stdin]));
                    let mut items = items.lock().unwrap_or_else(|p| p.into_inner());
                    if args.first().is_some_and(|a| a == "-i") {
                        let line = stdin.unwrap_or("");
                        let words: Vec<&str> = line.trim_end().split("\" ").collect();
                        let unq = |w: &str| w.split_once('"').map_or("", |x| x.1).trim_end_matches('"').replace("\\\"", "\"").replace("\\\\", "\\");
                        let status = script["writeStatus"].as_i64().unwrap_or(0) as i32;
                        if status == 0 && words.len() == 3 && script["dropWrites"] != true {
                            items.insert(unq(words[1]), unq(words[2]));
                        }
                        return secrets::CommandResult { status, stdout: String::new() };
                    }
                    let name = args.get(4).cloned().unwrap_or_default();
                    if let Some(status) = script["readStatus"].as_i64() {
                        return secrets::CommandResult { status: status as i32, stdout: String::new() };
                    }
                    match items.get(&name) {
                        Some(v) => secrets::CommandResult { status: 0, stdout: format!("{v}\n") },
                        None => secrets::CommandResult { status: 44, stdout: String::new() },
                    }
                });
                Box::new(secrets::KeychainStore::new(allow, runner))
            } else {
                // A fake `age`: the ciphertext is the plaintext behind a mark.
                let runner: secrets::AgeRunner = Arc::new(move |argv, stdin| {
                    log.lock().unwrap_or_else(|p| p.into_inner()).push(json!([argv, stdin]));
                    let ok = |stdout: String| secrets::AgeResult { stdout, exit_code: Some(0) };
                    let fail = |code| secrets::AgeResult { stdout: String::new(), exit_code: Some(code) };
                    if argv.first().is_some_and(|c| c == "age-keygen") {
                        return script["recipient"].as_str().map_or(fail(1), |r| ok(format!("{r}\n")));
                    }
                    if argv.get(1).is_some_and(|c| c == "-d") {
                        let text = argv.last().and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
                        return text.strip_prefix("ENC:").map_or(fail(1), |t| ok(t.to_string()));
                    }
                    if script["encryptFails"] == true {
                        return fail(2);
                    }
                    ok(format!("ENC:{stdin}"))
                });
                let opts = secrets::AgeOptions {
                    allowlist: allow,
                    identity: opt(a, "identity").map(str::to_string),
                    identity_path: opt(a, "identityPath").map(PathBuf::from),
                    credentials_dir: opt(a, "credentialsDir").map(PathBuf::from),
                    secrets_path: s(a, "secretsPath").into(),
                };
                Box::new(secrets::AgeStore::new(opts, runner, Arc::new(Files)))
            });
            Value::Null
        }
        "secretRead" | "secretPack" | "secretUnpack" => {
            let Some(store) = &state.store else { return json!("no store") };
            let result = match op {
                "secretRead" => outcome(store.read(s(a, "name"))),
                "secretPack" => {
                    let entries: Vec<(String, String)> = a["entries"].as_array().into_iter().flatten().map(|e| (s(e, "0").to_string() + e[0].as_str().unwrap_or(""), e[1].as_str().unwrap_or("").to_string())).collect();
                    outcome(store.pack(&entries))
                }
                _ => outcome(store.unpack().map(|m| m.into_iter().collect::<std::collections::BTreeMap<_, _>>())),
            };
            json!({ "result": result, "calls": std::mem::take(&mut *state.log.lock().unwrap_or_else(|p| p.into_inner())) })
        }
        "allowlist" => json!(secrets::Allowlist::load(Path::new(s(a, "dir"))).names),
        "createStore" => {
            let opts = secrets::AgeOptions { allowlist: secrets::Allowlist::default(), ..Default::default() };
            let store = secrets::create_secret_store("linux", Path::new(s(a, "dir")), opts, Arc::new(Files));
            outcome(store.unpack().map(|m| m.len()))
        }
        "publicKey" => json!([person_key::is_public_key(s(a, "raw")), person_key::key_fingerprint(s(a, "raw")), person_key::admin_prompt_text(s(a, "raw"))]),
        "promptScript" => match person_key::admin_prompt_script(s(a, "path"), s(a, "raw"), opt(a, "prompt")) {
            Ok(script) => json!({ "ok": script }),
            Err(e) => json!({ "error": e }),
        },
        "keysNew" => {
            let confirm = a["confirm"].as_bool().unwrap_or(true);
            let installer: person_key::RootInstaller = Arc::new(move |path, content, _prompt| {
                if !confirm {
                    return Err("the administrator prompt was not confirmed".into());
                }
                std::fs::write(path, format!("{content}\n")).map_err(|e| e.to_string())
            });
            let mut keys = person_key::PersonKeys::new(s(a, "home").into(), opt(a, "anchor").map(PathBuf::from), Some(installer));
            #[cfg(unix)]
            {
                // SAFETY: no arguments, cannot fail.
                keys.trusted_owner = unsafe { libc::getuid() };
            }
            if let Some(owner) = a["owner"].as_u64() {
                keys.trusted_owner = owner as u32;
            }
            state.keys = Some(keys);
            Value::Null
        }
        "keyRead" | "keyWrite" | "keyObserve" | "rootRead" | "rootWrite" | "passkeys" | "passkeyRegister" | "passkeyAssert" => {
            let Some(keys) = &state.keys else { return json!("no keys") };
            match op {
                "keyRead" => json!(keys.read()),
                "keyWrite" => json!(keys.write(s(a, "raw"), a["replace"] == true).is_ok()),
                "keyObserve" => {
                    let (fingerprint, change) = keys.observe(opt(a, "raw"));
                    json!([fingerprint, change])
                }
                "rootRead" => json!(keys.read_root_file(s(a, "name"))),
                "rootWrite" => json!(keys.write_root_file(s(a, "name"), s(a, "content"), "prompt").err()),
                "passkeys" => json!(passkey::read_passkeys(keys).iter().map(|k| json!({ "credentialId": k.credential_id, "publicKey": k.public_key, "rpId": k.rp_id })).collect::<Vec<_>>()),
                "passkeyRegister" => passkey::register_passkey(keys, &a["input"]),
                _ => json!(passkey::passkey_assertion_nonce(keys, s(a, "header"), s(a, "payload"), a["ts"].as_f64().unwrap_or(0.0), now as f64).map(|nonce| json!({ "nonce": nonce }))),
            }
        }
        "rootAnchor" => json!(person_key::root_anchor_path(s(a, "platform"))),
        "codeNew" => {
            state.code = Some(person_key::PersonKeyCode::new(opt(a, "command").map(str::to_string)));
            Value::Null
        }
        "codeSend" => state.code.as_ref().map_or(Value::Null, |c| c.send(now)),
        "codeConsume" => json!(state.code.as_ref().map(|c| c.consume(&a["code"], now))),
        "connectionNew" => connections::new_connection(&a["body"], "ID".into()).unwrap_or(Value::Null),
        "connectionsRound" => {
            let script = a["script"].clone();
            let counts: Mutex<HashMap<String, usize>> = Mutex::default();
            let ran: Arc<Mutex<Vec<String>>> = Arc::default();
            let ran_in = ran.clone();
            // Each command answers its scripted results in order, the last one for ever.
            let runner: connections::Runner = Arc::new(move |argv| {
                let key = argv.join(" ");
                ran_in.lock().unwrap_or_else(|p| p.into_inner()).push(key.clone());
                let mut counts = counts.lock().unwrap_or_else(|p| p.into_inner());
                let at = counts.entry(key.clone()).or_default();
                let list = script[&key].as_array().cloned().unwrap_or_default();
                let step = list.get(*at).or(list.last()).cloned().unwrap_or(json!({ "code": 1 }));
                *at += 1;
                if step["throw"] == true {
                    return Err("boom".into());
                }
                Ok(connections::RunResult { code: step["code"].as_i64().unwrap_or(1) as i32, stdout: step["stdout"].as_str().unwrap_or("").into() })
            });
            let (mut needs, mut back) = (vec![], vec![]);
            let rows = connections::run_connections_round(&Files, Path::new(s(a, "file")), &runner, || now, |r| needs.push(r["id"].clone()), |r| back.push(r["id"].clone()));
            let ran = ran.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "rows": outcome(rows), "needs": needs, "back": back, "ran": ran, "file": std::fs::read_to_string(s(a, "file")).ok() })
        }
        "connectionProcess" => {
            let code = a["renewCode"].as_i64().unwrap_or(0) as i32;
            let ran: Arc<Mutex<Vec<String>>> = Arc::default();
            let seen = ran.clone();
            let runner: connections::Runner = Arc::new(move |argv| {
                seen.lock().unwrap_or_else(|p| p.into_inner()).push(argv.join(" "));
                Ok(connections::RunResult { code: if argv.join(" ").starts_with("renew") { code } else { 0 }, stdout: String::new() })
            });
            let row = connections::process_connection(&a["row"], &runner, now, a["force"] == true);
            let ran = ran.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "row": row, "ran": ran })
        }
        "revocationOverlap" => {
            struct Slow(std::sync::atomic::AtomicUsize);
            impl NodeRevoker for Slow {
                fn revoke_delegated_request(&self, _: &str, _: &str, _: Option<&str>, _: Option<&str>) -> Result<(), String> {
                    self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(400));
                    Ok(())
                }
            }
            let (slow, fake, running) = (Slow(Default::default()), Recorder::default(), revocation::Running::default());
            let clock = move || now;
            let tick = |delay: u64| {
                std::thread::sleep(Duration::from_millis(delay));
                let retry = revocation::RevocationRetry { node: Some(&slow), board: None, notify: &fake, now_ms: &clock, backoff_ms: 10_000 };
                outcome(retry.tick(&running, &db(a), None, true))
            };
            // `Recorder` is shared between the two ticks only through its lock.
            let (first, second) = std::thread::scope(|scope| {
                let other = scope.spawn(|| tick(100));
                (tick(0), other.join().unwrap_or_default())
            });
            json!({ "first": first, "second": second, "calls": slow.0.load(std::sync::atomic::Ordering::SeqCst) })
        }
        "connectionsLoad" => json!(connections::load_connections(Path::new(s(a, "file")))),
        "processRunner" => {
            let runner = connections::system_runner(Duration::from_secs(20));
            outcome(runner(&strings(&a["argv"])).map(|r| (r.code, r.stdout)))
        }
        "revocation" => {
            let fake = Recorder { revoke_fails: opt(a, "revokeFails").map(str::to_string), board: a["board"].clone(), ..Default::default() };
            let clock = move || now;
            let retry = revocation::RevocationRetry { node: Some(&fake), board: Some(&fake), notify: &fake, now_ms: &clock, backoff_ms: a["backoffMs"].as_i64().unwrap_or(10_000) };
            let tick = retry.tick(&Default::default(), &db(a), opt(a, "requestId"), a["force"] == true);
            let calls = fake.calls.lock().unwrap_or_else(|p| p.into_inner()).clone();
            json!({ "tick": outcome(tick), "calls": calls })
        }
        "tokenPath" => match model_proxy::model_token_path(Path::new(s(a, "dir")), s(a, "id")) {
            Ok(p) => json!({ "ok": p }),
            Err(e) => json!({ "error": e }),
        },
        "tokenMint" => outcome(model_proxy::mint_model_token(Path::new(s(a, "dir")), s(a, "id"))),
        "tokenRevoke" => outcome(model_proxy::revoke_model_token(Path::new(s(a, "dir")), s(a, "id"))),
        "tokenFor" => json!(model_proxy::machine_for_model_token(Path::new(s(a, "dir")), s(a, "token"))),
        "proxyPort" => json!(model_proxy::model_proxy_port(opt(&a["env"], "TOPICS_MODEL_PROXY_PORT"))),
        "profile" => {
            let answer = public_profile::public_profile(&Profile(a["source"].clone()), s(a, "path"), s(a, "method"));
            json!(answer.map(|r| json!({ "status": r.status, "headers": r.headers.iter().map(|(k, v)| (k.to_lowercase(), v.to_string())).collect::<std::collections::BTreeMap<_, _>>(), "body": r.body })))
        }
        _ => json!({ "unknownOp": op }),
    }
}

#[path = "parity_security_proxy/proxy_op.rs"]
mod proxy_op;

fn main() {
    let mut state = State::default();
    let runtime = tokio::runtime::Runtime::new().expect("runtime");
    let out = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(request) = serde_json::from_str::<Value>(&line) else { break };
        let (op, args) = (request["op"].as_str().unwrap_or(""), &request["args"]);
        let answer = if op == "proxy" { runtime.block_on(proxy_op::run(args)) } else { run(&mut state, op, args) };
        let mut out = out.lock();
        if writeln!(out, "{answer}").and_then(|_| out.flush()).is_err() {
            break;
        }
    }
}

//! A broker for tests: each spawn is a real child process, its stdout kept as
//! an append-only store that can be replayed, as the AI broker does.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, Mutex, PoisonError};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::mpsc;
use topics_server_native_agent::ports::{Attached, Broker, BrokerSession, BrokerSink, SpawnError, SpawnRequest};

#[derive(Default)]
pub struct Entry {
    pub store: Vec<u8>,
    pub alive: bool,
    pub exit_code: Option<i64>,
    pub created_at: i64,
    stdin: Option<mpsc::UnboundedSender<String>>,
    kill: Option<mpsc::UnboundedSender<()>>,
    attached: bool,
}

#[derive(Default)]
pub struct Table {
    pub entries: HashMap<String, Entry>,
    pub sinks: HashMap<String, Arc<dyn BrokerSink>>,
}

pub type OnWrite = Arc<dyn Fn(&str, &str) + Send + Sync>;
type Hooks = Arc<Mutex<Vec<(u64, Arc<dyn Fn() + Send + Sync>)>>>;

#[derive(Default)]
pub struct ProcessBroker {
    pub table: Arc<Mutex<Table>>,
    pub on_write: Option<OnWrite>,
    pub hooks: Hooks,
    next: Mutex<u64>,
    /// `ensure_connected` fails with this.
    pub unreachable: Mutex<Option<String>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

// Each includer uses its own part of it.
#[allow(dead_code)]
impl ProcessBroker {
    pub fn new(on_write: Option<OnWrite>) -> Self {
        Self { on_write, ..Self::default() }
    }

    /// The socket drops: nothing is heard until a reconnect re-attaches.
    pub fn drop_socket(&self) {
        lock(&self.table).entries.values_mut().for_each(|e| e.attached = false);
    }

    pub fn reconnect(&self) {
        let hooks: Vec<_> = lock(&self.hooks).iter().map(|(_, h)| h.clone()).collect();
        hooks.iter().for_each(|h| h());
    }

    /// A new client, as after a server restart: the processes go on.
    pub fn forget_client(&self) {
        let mut table = lock(&self.table);
        table.sinks.clear();
        table.entries.values_mut().for_each(|e| e.attached = false);
        lock(&self.hooks).clear();
    }
}

#[async_trait::async_trait]
impl Broker for ProcessBroker {
    async fn ensure_connected(&self) -> Result<(), String> {
        match lock(&self.unreachable).clone() {
            Some(why) => Err(why),
            None => Ok(()),
        }
    }

    fn register_handlers(&self, id: &str, sink: Arc<dyn BrokerSink>) {
        let mut table = lock(&self.table);
        table.sinks.insert(id.into(), sink);
    }

    fn unregister(&self, id: &str) {
        lock(&self.table).sinks.remove(id);
    }

    async fn spawn(&self, id: &str, request: SpawnRequest) -> Result<Option<u32>, SpawnError> {
        let mut child = Command::new(&request.cli_path)
            .args(&request.args)
            .current_dir(&request.cwd)
            .env_clear()
            .envs(&request.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| SpawnError::Refused(e.to_string()))?;
        let pid = child.id();
        let (input, mut lines) = mpsc::unbounded_channel::<String>();
        let (kill, mut killed) = mpsc::unbounded_channel::<()>();
        lock(&self.table).entries.insert(
            id.into(),
            Entry { alive: true, created_at: topics_server_core::js::now_ms(), stdin: Some(input), kill: Some(kill), attached: true, ..Entry::default() },
        );
        if let Some(mut stdin) = child.stdin.take() {
            tokio::spawn(async move {
                while let Some(line) = lines.recv().await {
                    if stdin.write_all(line.as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
        if let Some(mut stderr) = child.stderr.take() {
            let (table, id) = (self.table.clone(), id.to_string());
            tokio::spawn(async move {
                let mut chunk = [0u8; 4096];
                while let Ok(n @ 1..) = stderr.read(&mut chunk).await {
                    let sink = lock(&table).sinks.get(&id).cloned();
                    if let Some(sink) = sink {
                        sink.on_stderr(chunk.get(..n).unwrap_or_default());
                    }
                }
            });
        }
        let stdout = child.stdout.take();
        let (table, id) = (self.table.clone(), id.to_string());
        tokio::spawn(async move {
            if let Some(mut stdout) = stdout {
                let mut chunk = [0u8; 65536];
                loop {
                    tokio::select! {
                        read = stdout.read(&mut chunk) => {
                            let Ok(n @ 1..) = read else { break };
                            let bytes = chunk.get(..n).unwrap_or_default();
                            let (sink, offset) = {
                                let mut table = lock(&table);
                                let Some(entry) = table.entries.get_mut(&id) else { return };
                                let offset = entry.store.len() as u64;
                                entry.store.extend_from_slice(bytes);
                                let attached = entry.attached;
                                (table.sinks.get(&id).filter(|_| attached).cloned(), offset)
                            };
                            if let Some(sink) = sink {
                                sink.on_data(bytes, offset);
                            }
                        }
                        _ = killed.recv() => break,
                    }
                }
            }
            let _ = child.start_kill();
            let code = child.wait().await.ok().and_then(|s| s.code()).map(i64::from);
            let (sink, end) = {
                let mut table = lock(&table);
                let Some(entry) = table.entries.get_mut(&id) else { return };
                entry.alive = false;
                entry.exit_code = code;
                let (end, attached) = (entry.store.len() as u64, entry.attached);
                (table.sinks.get(&id).filter(|_| attached).cloned(), end)
            };
            if let Some(sink) = sink {
                sink.on_exit(code, Some(end));
            }
        });
        Ok(pid)
    }

    fn write(&self, id: &str, line: &str) -> Result<(), String> {
        if let Some(on_write) = &self.on_write {
            on_write(id, line);
        }
        let table = lock(&self.table);
        match table.entries.get(id).and_then(|e| e.stdin.as_ref()) {
            Some(stdin) => stdin.send(line.into()).map_err(|e| e.to_string()),
            None => Ok(()),
        }
    }

    fn kill(&self, id: &str) {
        let entry = lock(&self.table).entries.remove(id);
        if let Some(kill) = entry.and_then(|e| e.kill) {
            let _ = kill.send(());
        }
    }

    fn detach(&self, id: &str) {
        if let Some(entry) = lock(&self.table).entries.get_mut(id) {
            entry.attached = false;
        }
    }

    async fn attach_whole(&self, id: &str, offset: u64, _tries: Option<u32>) -> Result<Attached, String> {
        let (sink, bytes, attached) = {
            let mut table = lock(&self.table);
            let sink = table.sinks.get(id).cloned();
            let Some(entry) = table.entries.get_mut(id) else { return Ok(Attached { alive: false, missing: true, exit_code: None, end_offset: 0 }) };
            entry.attached = true;
            let bytes = entry.store.get(offset as usize..).unwrap_or_default().to_vec();
            (sink, bytes, Attached { alive: entry.alive, missing: false, exit_code: entry.exit_code, end_offset: entry.store.len() as u64 })
        };
        if let Some(sink) = sink.filter(|_| !bytes.is_empty()) {
            sink.on_data(&bytes, offset);
        }
        Ok(attached)
    }

    async fn has_live_session(&self, id: &str) -> Result<bool, String> {
        Ok(lock(&self.table).entries.get(id).is_some_and(|e| e.alive))
    }

    async fn list(&self) -> Result<Vec<BrokerSession>, String> {
        let table = lock(&self.table);
        Ok(table
            .entries
            .iter()
            .map(|(id, e)| BrokerSession { id: id.clone(), alive: e.alive, end_offset: e.store.len() as u64, created_at: Some(e.created_at) })
            .collect())
    }

    fn on_reconnect(&self, hook: Box<dyn Fn() + Send + Sync>) -> Box<dyn FnOnce() + Send> {
        let id = {
            let mut next = lock(&self.next);
            *next += 1;
            *next
        };
        lock(&self.hooks).push((id, Arc::from(hook)));
        let hooks = self.hooks.clone();
        Box::new(move || lock(&hooks).retain(|(i, _)| *i != id))
    }
}

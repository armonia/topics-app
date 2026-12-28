//! From a worktree to a server that answers, is ours, and has a page to show.

use std::collections::BTreeMap;
use std::sync::{Arc, LazyLock};

use regex::Regex;
use tokio::sync::watch;

use super::abort::AbortSignal;
use super::chat::is_chat_source;
use super::manager::{lock, same_process, LivePreview, Owner, PreviewManager};
use super::text::{js_trim, tail};
use super::types::{PreviewCommand, PreviewWorktree, RegisteredPreview};
use super::view::NO_RELEVANT_PAGE;
use crate::ports::preview::{HostError, HostResult, PreviewHost, PreviewProcess};

/// How long to wait for the deep-link file once the server answers. The wait ends
/// when the file appears, so a wide cap costs nothing on a healthy run.
const DEEP_LINK_WAIT_MS: f64 = 120_000.0;

const CANCELLED: &str = "annullata: la scadenza di chi l'aveva chiesta è passata";

static ANSI_ESCAPE: LazyLock<Regex> = LazyLock::new(|| Regex::new("\x1b\\[[0-9;]*[A-Za-z]").expect("a literal"));

/// The output of a child as a note can carry it: the last lines, about 400 characters.
fn tail_of(raw: &str) -> String {
    let clean = ANSI_ESCAPE.replace_all(raw, "");
    let lines: Vec<&str> = clean.split('\n').map(js_trim).filter(|line| !line.is_empty()).collect();
    if lines.is_empty() {
        return String::new();
    }
    format!(": {}", tail(&lines[lines.len().saturating_sub(4)..].join(" ⏎ "), 400))
}

pub(super) struct Boot {
    /// The url of the preview, or why there is none.
    pub outcome: Result<String, String>,
    /// Something was really started. It tells a project with no interface, where
    /// silence is right, from one that has one and did not come up.
    pub attempted: bool,
}

/// A port taken from the pool, given back on every way out of the boot.
struct Reserved<'a, H: PreviewHost>(&'a PreviewManager<H>, u16);

impl<H: PreviewHost> Drop for Reserved<'_, H> {
    fn drop(&mut self) {
        lock(&self.0 .0.reserved).remove(&self.1);
    }
}

fn aborted(signal: Option<&AbortSignal>) -> bool {
    signal.is_some_and(AbortSignal::is_aborted)
}

fn rounded_seconds(ms: i64) -> i64 {
    (ms as f64 / 1000.0 + 0.5).floor() as i64
}

impl<H: PreviewHost> PreviewManager<H> {
    /// As in Bun the used ports are read before the probes, so two boots at the
    /// same instant can pick the same port: the second server then dies on it.
    async fn pick_port(&self, wanted: Option<u16>) -> HostResult<Option<u16>> {
        let used = self.used_ports();
        // A preview waking up goes back to the port its link points at.
        if let Some(wanted) = wanted.filter(|port| !used.contains(port)) {
            if self.0.host.port_free(wanted).await? {
                lock(&self.0.reserved).insert(wanted);
                return Ok(Some(wanted));
            }
        }
        for port in self.0.range.0..=self.0.range.1 {
            if !used.contains(&port) && self.0.host.port_free(port).await? {
                lock(&self.0.reserved).insert(port);
                return Ok(Some(port));
            }
        }
        Ok(None)
    }

    /// If our child is dead, whoever answers on the port is not it.
    async fn wait_ready(&self, url: &str, process: &Arc<dyn PreviewProcess>, timeout_ms: i64, signal: Option<&AbortSignal>) -> HostResult<bool> {
        let deadline = self.0.host.now_ms() + timeout_ms;
        while self.0.host.now_ms() < deadline && !aborted(signal) {
            if !process.alive() {
                return Ok(false);
            }
            if self.0.host.probe(url).await? {
                return Ok(process.alive());
            }
            self.0.host.sleep(self.0.ready_poll_ms).await;
        }
        Ok(false)
    }

    /// Up to 4 times the base when the machine is loaded.
    fn deep_link_wait_ms(&self) -> i64 {
        let factor = self.0.host.load_per_core().clamp(1.0, 4.0);
        (DEEP_LINK_WAIT_MS * factor + 0.5).floor() as i64
    }

    /// Reuses the live server of `source_id` or starts one. Two boots of the same
    /// source at the same instant start two servers, and `live` keeps the last: a
    /// defect of Bun, kept.
    pub(super) async fn boot_preview(&self, source_id: &str, signal: Option<&AbortSignal>) -> HostResult<Boot> {
        if let Some(existing) = self.live(source_id) {
            if existing.process.alive() {
                return Ok(Boot { outcome: Ok(existing.url), attempted: true });
            }
            self.take_live(source_id);
            self.0.host.unregister_process(source_id).await;
        }
        let no = |reason: String| Ok(Boot { outcome: Err(reason), attempted: false });
        let Some(wt) = self.worktree_for(source_id).await? else {
            return no(if is_chat_source(source_id) {
                "la chat non lavora in un worktree suo (nel checkout vivo l'app vera è già l'anteprima)".into()
            } else {
                "il task non ha un worktree (nessuna cartella da cui avviare un'anteprima)".into()
            });
        };
        if wt.mode != "branch" {
            return no(format!("il worktree del task è in modalità `{}`, non `branch`: non c'è un checkout da avviare", wt.mode));
        }
        let Some(command) = self.0.host.resolve_command(source_id, &wt)?.filter(|command| !command.cmd.is_empty()) else {
            return no("nessun comando di avvio riconosciuto per questo progetto (né script `dev`/`start` né override)".into());
        };
        let was_on = self.release(source_id).await;
        let outcome = self.start(source_id, &wt, &command, was_on, signal).await?;
        Ok(Boot { outcome, attempted: true })
    }

    async fn start(
        &self,
        source_id: &str,
        wt: &PreviewWorktree,
        command: &PreviewCommand,
        was_on: Option<u16>,
        signal: Option<&AbortSignal>,
    ) -> HostResult<Result<String, String>> {
        if aborted(signal) {
            return Ok(Err(CANCELLED.into()));
        }
        let (low, high) = self.0.range;
        let Some(port) = self.pick_port(was_on).await? else {
            self.log(&format!("[preview] no free port in {low}-{high} for {source_id}"));
            return Ok(Err(format!("nessuna porta libera nel pool {low}-{high} (troppe anteprime vive insieme)")));
        };
        let _reserved = Reserved(self, port);
        let with_port = |text: &str| text.replace("{port}", &port.to_string());
        let deep_link_file = command.deep_link_file.as_deref().filter(|file| !file.is_empty()).map(with_port);
        let mut env = BTreeMap::from([("PORT".into(), port.to_string()), ("HOST".into(), "127.0.0.1".into()), ("BROWSER".into(), "none".into())]);
        if let Some(file) = &deep_link_file {
            env.insert("PREVIEW_DEEP_LINK_FILE".into(), file.clone());
        }
        env.extend(command.env.clone());
        let argv: Vec<String> = command.cmd.iter().map(|a| with_port(a)).collect();
        let shown = argv.join(" ");

        let process = match self.launch(source_id, wt, command, &argv, &env, &with_port, signal).await {
            Ok(Ok(process)) => process,
            Ok(Err(reason)) => return Ok(Err(reason)),
            Err(error) => {
                self.log_error(&format!("[preview] spawn failed for {source_id}"), &error);
                return Ok(Err(format!("avvio fallito: `{shown}` non è partito")));
            }
        };

        // From here the process exists, registered or not. An abort kills this one,
        // and never a newer server of the same card.
        if let Some(signal) = signal {
            let (manager, spawned, source_id) = (self.clone(), process.clone(), source_id.to_owned());
            signal.work_on_abort(async move {
                if manager.live(&source_id).is_some_and(|live| same_process(&live.process, &spawned)) {
                    manager.teardown(&source_id).await;
                } else {
                    manager.discard(&spawned, &source_id).await;
                }
            });
        }

        let wait_ms = command.ready_timeout_ms.unwrap_or(self.0.ready_timeout_ms);
        let ready = self.wait_ready(&format!("http://127.0.0.1:{port}/"), &process, wait_ms, signal).await?;
        if aborted(signal) {
            return Ok(Err(CANCELLED.into()));
        }
        if !ready {
            let exited = !process.alive();
            let tail = tail_of(&process.tail());
            self.log(&format!("[preview] server for {source_id} never became ready on :{port} — killing"));
            self.discard(&process, source_id).await;
            return Ok(Err(if exited {
                format!("`{shown}` è uscito prima di rispondere su :{port}{tail}")
            } else {
                format!("`{shown}` non ha risposto su :{port} entro {}s{tail}", rounded_seconds(wait_ms))
            }));
        }

        match self.ownership(port, process.pid(), Some(&wt.abs_path)).await {
            Owner::Own => {}
            Owner::Foreign => {
                self.log(&format!("[preview] :{port} answers but belongs to another process — refusing to adopt it for {source_id}"));
                self.discard(&process, source_id).await;
                return Ok(Err(format!("su :{port} risponde un processo che non è di questo worktree, e non lo adotto come anteprima")));
            }
            Owner::Unknown => self.log(&format!("[preview] owner of :{port} unverified for {source_id} (child alive — accepting)")),
        }

        let page = match self.page_to_show(source_id, port, command, deep_link_file.as_deref(), &process, signal).await {
            Ok(page) => page,
            Err(reason) => return Ok(Err(reason)),
        };
        let url = format!("http://localhost:{port}{page}");
        {
            // Checked and registered under one lock: an abort either comes before, and
            // nothing is registered, or finds the preview here and closes it.
            let mut live = lock(&self.0.live);
            if aborted(signal) {
                return Ok(Err(CANCELLED.into()));
            }
            let preview = LivePreview { source_id: source_id.to_owned(), port, url: url.clone(), process: process.clone() };
            match live.iter_mut().find(|p| p.source_id == source_id) {
                Some(older) => *older = preview,
                None => live.push(preview),
            }
        }
        let entry = RegisteredPreview {
            source_id: source_id.to_owned(),
            port,
            pid: process.pid(),
            command: command.cmd.join(" "),
            cwd: wt.abs_path.clone(),
        };
        self.0.host.register_process(&entry).await;
        Ok(Ok(url))
    }

    /// The preparation steps, outside the readiness wait, then the server. The
    /// inner error is the reason of a "no"; the outer one is a spawn that failed.
    #[allow(clippy::too_many_arguments)]
    async fn launch(
        &self,
        source_id: &str,
        wt: &PreviewWorktree,
        command: &PreviewCommand,
        argv: &[String],
        env: &BTreeMap<String, String>,
        with_port: &(dyn Fn(&str) -> String + Sync),
        signal: Option<&AbortSignal>,
    ) -> HostResult<Result<Arc<dyn PreviewProcess>, String>> {
        self.0.host.ensure_media_dir()?;
        for step in &command.prepare {
            let step: Vec<String> = step.iter().map(|a| with_port(a)).collect();
            let outcome = self.run_step(&step, &wt.abs_path, env, command.prepare_timeout_ms.unwrap_or(300_000), signal).await?;
            if aborted(signal) {
                return Ok(Err(CANCELLED.into()));
            }
            if !outcome.ok {
                self.log(&format!("[preview] prepare step failed for {source_id}: {}", step.join(" ")));
                return Ok(Err(format!("il passo `{}` non è riuscito{}", step.join(" "), tail_of(&outcome.tail))));
            }
        }
        if aborted(signal) {
            return Ok(Err(CANCELLED.into()));
        }
        self.0.host.spawn(argv, &wt.abs_path, env).map(Ok)
    }

    /// The host kills the child of the step through the signal: the abort waits
    /// here for it to be gone.
    async fn run_step(
        &self,
        argv: &[String],
        cwd: &str,
        env: &BTreeMap<String, String>,
        timeout_ms: i64,
        signal: Option<&AbortSignal>,
    ) -> HostResult<super::types::StepOutcome> {
        let run = self.0.host.run_step(argv, cwd, env, timeout_ms, signal);
        let Some(signal) = signal else { return run.await };
        let (ended, mut end) = watch::channel(None::<HostError>);
        let manager = self.clone();
        let listener = signal.work_on_abort(async move {
            while end.changed().await.is_ok() {}
            let error = end.borrow().clone();
            if let Some(error) = error {
                manager.log_error("[preview] abort", &error);
            }
        });
        let outcome = run.await;
        signal.off(listener);
        if let Err(error) = &outcome {
            ended.send_replace(Some(error.clone()));
        }
        outcome
    }

    /// The path to photograph, or the reason the boot fails.
    async fn page_to_show(
        &self,
        source_id: &str,
        port: u16,
        command: &PreviewCommand,
        deep_link_file: Option<&str>,
        process: &Arc<dyn PreviewProcess>,
        signal: Option<&AbortSignal>,
    ) -> Result<String, String> {
        let host = &self.0.host;
        let fallback = if command.deep_link_path.starts_with('/') { command.deep_link_path.as_str() } else { "/" };
        let mut announced = None;
        let wait_ms = self.deep_link_wait_ms();
        if let Some(file) = deep_link_file {
            // The command writes the file once its data is seeded: that is the real
            // "ready to be photographed", an answer only says the port is open.
            let until = host.now_ms() + wait_ms;
            loop {
                match host.read_deep_link(file).ok().flatten() {
                    Some(found) if found == NO_RELEVANT_PAGE => {
                        if aborted(signal) {
                            return Err(CANCELLED.into());
                        }
                        self.discard(process, source_id).await;
                        return Err("nessuna foto pertinente: i file toccati dal diff non indicano una vista dell'app da aprire (barra laterale, tab, board, chat)".into());
                    }
                    Some(found) if found.starts_with('/') => {
                        announced = Some(found);
                        break;
                    }
                    _ => {}
                }
                if !process.alive() || host.now_ms() >= until || aborted(signal) {
                    break;
                }
                host.sleep(self.0.ready_poll_ms).await;
            }
        }
        if aborted(signal) {
            return Err(CANCELLED.into());
        }
        let page = announced.as_deref().unwrap_or(fallback);
        let chosen_by = match (&announced, deep_link_file) {
            (Some(_), _) => "announced by the command",
            (None, Some(_)) => "fallback, never announced",
            (None, None) => "declared by the project",
        };
        self.log(&format!("[preview] deep link for {source_id} on :{port}: {page} ({chosen_by})"));
        // A command that promised a page and never named one has nothing to show: the
        // bare `/` is the app with no topic open. The next attempt seeds again.
        if deep_link_file.is_some() && announced.is_none() && fallback == "/" {
            self.log(&format!("[preview] no page announced for {source_id} on :{port} — refusing to photograph the bare home"));
            self.discard(process, source_id).await;
            return Err(format!(
                "l'anteprima è partita su :{port} ma non ha mai annunciato la pagina da fotografare entro {}s \
                 (i dati di esempio non sono stati creati): fotografare la `/` nuda darebbe l'app senza nessun topic aperto, cioè un'evidenza falsa",
                rounded_seconds(wait_ms),
            ));
        }
        Ok(page.to_owned())
    }
}

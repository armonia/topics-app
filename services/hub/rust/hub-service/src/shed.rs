//! Il freno del Mac (R5), portato da `src/shed.mjs` con le stesse soglie, le stesse leve e lo stesso registro
//! (`~/.cache/claude-usage-hub/paused.json`, `brake.jsonl`, note alle sessioni). Ferma i LAVORI pesanti di chi nessuno
//! guarda, mai le persone: chi è di chi lo dice ancora owner.mjs (via `bin/hub-tick.mjs analyze`), qui arriva già deciso.
//!
//! Le leve, in breve (il dettaglio e il perché stanno in testa a shed.mjs):
//!  1. CODA: oltre `pressLoad` per core da 60 s (o sforzo) si fermano i lavori pesanti fuori coda; ripartono uno per giro
//!     a Mac tranquillo con un posto libero; al più 10 minuti, poi chiusi se il Mac è sotto sforzo; terza fermata = chiusura.
//!  2. PAUSA BREVE di chi è in coda se lo sforzo dura e i lavori in coda sommano almeno 3 core (2 min, due volte).
//!  3. MEMORIA (`mem_tick`, ogni 5 s): un proprietario in background oltre 8 GB con la memoria che scappa si ferma un
//!     minuto, poi riparte sotto osservazione; ricresce di 1 GB, supera 12 GB o lo rifà = chiuso.
//!  4. APPESI: un test in corsa da 3 ore di chi non guarda = chiuso.
//! Ogni segnale passa dall'identità (pid + ora di partenza); ps muto = «non so» = nessun STOP né TERM, il CONT sì.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct Limits {
    pub strain_load: f64,
    pub press_load: f64,
    pub calm_load: f64,
    pub strain_for_ms: f64,
    pub press_for_ms: f64,
    pub calm_for_ms: f64,
    pub queue_max_ms: f64,
    pub queue_stops_per_job: u32,
    pub shed_max_ms: f64,
    pub shed_min_ms: f64,
    pub shed_spacing_ms: f64,
    pub shed_per_job: u32,
    pub shed_min_cores: f64,
    pub shed_after_ms: f64,
    pub mem_window_ms: f64,
    pub mem_alarm_gb_per_min: f64,
    pub mem_alarm_swapin_per_s: f64,
    pub mem_stop_mb: f64,
    pub mem_kill_mb: f64,
    pub mem_grow_mb: f64,
    pub mem_stop_ms: f64,
    pub mem_watch_ms: f64,
    pub mem_runaway_ms: f64,
    pub stuck_s: f64,
    pub kill_grace_ms: f64,
    pub kill_again_ms: f64,
    pub touch_human: bool,
    pub queue_min_cores: f64,
}

/// BRAKE di shed.mjs.
impl Default for Limits {
    fn default() -> Self {
        Limits {
            strain_load: 3.0,
            press_load: 1.5,
            calm_load: 1.0,
            strain_for_ms: 60000.0,
            press_for_ms: 60000.0,
            calm_for_ms: 60000.0,
            queue_max_ms: 600000.0,
            queue_stops_per_job: 2,
            shed_max_ms: 120000.0,
            shed_min_ms: 60000.0,
            shed_spacing_ms: 120000.0,
            shed_per_job: 2,
            shed_min_cores: 3.0,
            shed_after_ms: 60000.0,
            mem_window_ms: 15000.0,
            mem_alarm_gb_per_min: 1.0,
            mem_alarm_swapin_per_s: 200.0,
            mem_stop_mb: 8192.0,
            mem_kill_mb: 12288.0,
            mem_grow_mb: 1024.0,
            mem_stop_ms: 60000.0,
            mem_watch_ms: 60000.0,
            mem_runaway_ms: 3600000.0,
            stuck_s: 3.0 * 3600.0,
            kill_grace_ms: 5000.0,
            kill_again_ms: 60000.0,
            touch_human: false,
            queue_min_cores: 0.0,
        }
    }
}

impl Limits {
    /// `config.shed.limits` dell'hub (stessi nomi di BRAKE) sopra i valori di partenza.
    pub fn with(mut self, v: &Value) -> Self {
        let n = |k: &str| v.get(k).and_then(Value::as_f64);
        macro_rules! set {
            ($($f:ident = $k:literal),*) => { $( if let Some(x) = n($k) { self.$f = x; } )* };
        }
        set!(strain_load = "strainLoad", press_load = "pressLoad", calm_load = "calmLoad", strain_for_ms = "strainForMs", press_for_ms = "pressForMs",
            calm_for_ms = "calmForMs", queue_max_ms = "queueMaxMs", shed_max_ms = "shedMaxMs", shed_min_ms = "shedMinMs", shed_spacing_ms = "shedSpacingMs",
            shed_min_cores = "shedMinCores", shed_after_ms = "shedAfterMs", mem_window_ms = "memWindowMs", mem_alarm_gb_per_min = "memAlarmGBPerMin",
            mem_alarm_swapin_per_s = "memAlarmSwapinPerS", mem_stop_mb = "memStopMB", mem_kill_mb = "memKillMB", mem_grow_mb = "memGrowMB",
            mem_stop_ms = "memStopMs", mem_watch_ms = "memWatchMs", mem_runaway_ms = "memRunawayMs", stuck_s = "stuckS", kill_grace_ms = "killGraceMs",
            kill_again_ms = "killAgainMs", queue_min_cores = "queueMinCores");
        if let Some(x) = n("queueStopsPerJob") {
            self.queue_stops_per_job = x as u32;
        }
        if let Some(x) = n("shedPerJob") {
            self.shed_per_job = x as u32;
        }
        if let Some(b) = v.get("touchHuman").and_then(Value::as_bool) {
            self.touch_human = b;
        }
        self
    }
}

/// Un campione del Mac (readMac di mac.mjs).
#[derive(Debug, Clone, Default)]
pub struct Mac {
    pub at: f64,
    pub cores: f64,
    pub load1: f64,
    pub load_per_core: f64,
    pub avail_gb: Option<f64>,
    pub page_size: f64,
    pub swapins: Option<f64>,
    pub compressor_pages: Option<f64>,
    pub swap_used_mb: Option<f64>,
    pub swap_total_mb: Option<f64>,
}

#[derive(Debug, Clone, Default)]
pub struct Verdict {
    pub sustained: bool,
    pub pages_read_back_per_s: Option<f64>,
    pub debt_gb_per_min: Option<f64>,
}

/// swapVerdict di mac.mjs: pagine rilette da disco e debito di memoria sull'ultima finestra di 60 s.
pub fn swap_verdict(samples: &[Mac], now: f64) -> Verdict {
    let Some(last) = samples.last() else { return Verdict::default() };
    let Some(base) = samples.iter().rev().find(|s| s.at <= now - 60000.0) else { return Verdict::default() };
    if std::ptr::eq(last, base) {
        return Verdict::default();
    }
    let seconds = (last.at - base.at) / 1000.0;
    let (Some(bs), Some(ls), Some(bc), Some(lc), Some(bu), Some(lu)) = (base.swapins, last.swapins, base.compressor_pages, last.compressor_pages, base.swap_used_mb, last.swap_used_mb) else {
        return Verdict::default();
    };
    if seconds <= 0.0 || ls < bs {
        return Verdict::default();
    }
    let pages = (ls - bs) / seconds;
    let debt_gb = ((lc - bc) * last.page_size) / 1e9 + (lu - bu) / 1000.0;
    let debt = (debt_gb * 60.0) / seconds;
    Verdict { sustained: (pages >= 10.0 && debt >= 0.5) || (pages >= 200.0 && debt >= 0.0), pages_read_back_per_s: Some(pages), debt_gb_per_min: Some(debt) }
}

/// Un lavoro come lo vede owner.mjs (jobsOf), letto da `hub-tick.mjs analyze`.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Job {
    pub root_pid: u32,
    pub owner_pid: u32,
    pub pids: Vec<u32>,
    pub attention: String,
    pub session: Option<String>,
    pub owner_label: Option<String>,
    pub what: Option<String>,
    pub cls: Option<String>,
    pub cores: f64,
    pub mem_mb: f64,
    pub heavy: bool,
    pub admitted: bool,
    pub age_s: f64,
    pub heavy_age_s: f64,
}

impl Job {
    fn name(&self) -> String {
        self.owner_label.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "senza nome".into())
    }
}

#[derive(Debug, Clone, Default)]
pub struct Analysis {
    pub live: Vec<u32>,
    pub jobs: Vec<Job>,
    pub cores_by: Value,
    pub top3: Value,
    pub slots: Value,
}

#[derive(Debug, Clone)]
pub struct SlotFile {
    pub i: u32,
}

/// Ciò che il freno legge del Mac. Nei test un Mac finto.
pub trait Probe {
    fn mac(&mut self) -> Option<Mac>;
    fn verdict(&mut self) -> Verdict;
    /// Tabella dei processi + chi è di chi. `None` o `live` vuoto = ps non ha risposto.
    fn analyze(&mut self, mem: bool) -> Option<Analysis>;
    /// pid → ora di partenza; `None` = ps muto («non so»), un pid assente = sparito.
    fn start_times(&mut self, pids: &[u32]) -> Option<HashMap<u32, String>>;
    fn slots(&mut self) -> (u32, Vec<SlotFile>);
    fn take_slot(&mut self, i: u32, pid: u32) -> bool;
    fn release_slot(&mut self, i: u32, pid: u32) -> bool;
    /// vm_stat + sysctl, ogni 5 s; aggiunge anche il campione alla finestra del verdetto.
    fn mem_quick(&mut self) -> Option<MemQuick>;
}

#[derive(Debug, Clone, Default)]
pub struct MemQuick {
    pub at: f64,
    pub avail_gb: Option<f64>,
    pub swap_used_gb: Option<f64>,
    pub compressor_gb: Option<f64>,
    pub swapins: Option<f64>,
}

/// Ciò che il freno fa al mondo. Nei test si registra e basta.
pub trait Effects {
    fn now(&self) -> f64;
    fn signal(&mut self, pid: u32, sig: Sig) -> bool;
    fn record(&mut self, row: Value);
    fn note(&mut self, session: &str, text: &str);
    fn log(&mut self, text: &str);
    fn notify(&mut self, text: &str);
    fn diary(&mut self, row: Value);
    fn event(&mut self, e: Value);
    fn sample(&mut self, s: &SampleIn);
    fn save(&mut self, st: &State);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sig {
    Stop,
    Cont,
    Term,
    Kill,
}

/// Ciò che il giro passa al campione del minuto (macsample.mjs).
pub struct SampleIn<'a> {
    pub t: f64,
    pub mac: Option<&'a Mac>,
    pub verdict: &'a Verdict,
    pub status: &'a Status,
    pub mem: &'a MemRate,
    pub ps_ok: bool,
    pub cores_by: Value,
    pub top3: Value,
    pub actions: u64,
    pub brake: Value,
    pub slots: Value,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub strained: bool,
    pub pressured: bool,
    pub by_load: bool,
    pub by_mem: bool,
    pub by_press: bool,
    pub calm: bool,
    pub load_per_core: f64,
    pub reason: String,
    pub note: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemRate {
    #[serde(rename = "demandGBPerMin")]
    pub demand_gb_per_min: Option<f64>,
    pub swapin_per_s: Option<f64>,
}

/// Una voce del registro dei fermi: stessa forma che scriveva shed.mjs (paused.json resta leggibile da tutti e due).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub key: String,
    pub lever: String,
    pub root_pid: u32,
    pub start: String,
    pub pids: Vec<(u32, String)>,
    pub since: f64,
    #[serde(default)]
    pub owner_pid: u32,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub what: String,
    #[serde(default)]
    pub cls: String,
    #[serde(default)]
    pub cores: f64,
    #[serde(default)]
    pub mb: f64,
    #[serde(default)]
    pub reason: String,
    #[serde(rename = "ownerMB", default, skip_serializing_if = "Option::is_none")]
    pub owner_mb: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct HeldSlot {
    pub i: u32,
    pub pid: u32,
    pub start: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Watch {
    pub owner_pid: u32,
    pub until: f64,
    #[serde(rename = "baseMB")]
    pub base_mb: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Runaway {
    pub n: u32,
    pub at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct State {
    #[serde(default)]
    pub paused: Vec<Entry>,
    #[serde(default)]
    pub counts: BTreeMap<String, BTreeMap<String, u32>>,
    #[serde(default)]
    pub slots: Vec<HeldSlot>,
    #[serde(default)]
    pub watch: Vec<Watch>,
    #[serde(default)]
    pub runaway: BTreeMap<String, Runaway>,
    #[serde(default)]
    pub notified: BTreeMap<String, f64>,
    #[serde(default)]
    pub killed: BTreeMap<String, f64>,
    #[serde(default)]
    pub episode: Option<Value>,
}

impl State {
    /// Il registro di prima (anche quello scritto dal Node): una voce illeggibile non deve far perdere le altre.
    pub fn parse(text: &str) -> State {
        let Ok(v) = serde_json::from_str::<Value>(text) else { return State::default() };
        let mut st: State = serde_json::from_value(json!({
            "counts": v.get("counts").cloned().unwrap_or(json!({})), "slots": v.get("slots").cloned().unwrap_or(json!([])),
            "watch": v.get("watch").cloned().unwrap_or(json!([])), "runaway": v.get("runaway").cloned().unwrap_or(json!({})),
            "notified": v.get("notified").cloned().unwrap_or(json!({})), "killed": v.get("killed").cloned().unwrap_or(json!({})),
            "episode": v.get("episode").cloned().unwrap_or(Value::Null),
        }))
        .unwrap_or_default();
        st.paused = v.get("paused").and_then(Value::as_array).map(|a| a.iter().filter_map(|e| serde_json::from_value(e.clone()).ok()).collect()).unwrap_or_default();
        st
    }
}

/// Un SIGKILL che aspetta i 5 s di grazia dopo il TERM: lo esegue il primo giro dopo la scadenza.
#[derive(Debug, Clone)]
struct PendingKill {
    due: f64,
    ident: Vec<(u32, String)>,
}

pub fn fmt1(x: f64) -> String {
    format!("{:.1}", if x.is_finite() { x } else { 0.0 }).replace('.', ",")
}
fn gb(mb: f64) -> String {
    format!("{} GB", fmt1(mb / 1024.0))
}
/// Math.round di JS (le metà verso +∞).
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

pub struct Shed {
    pub limits: Limits,
    pub enabled: bool,
    pub st: State,
    pub status: Status,
    pub mem: MemRate,
    hi_since: Option<f64>,
    press_since: Option<f64>,
    calm_since: Option<f64>,
    strained_since: Option<f64>,
    last_queue_at: f64,
    last_shed_at: Option<f64>,
    pub actions: u64,
    mem_samples: Vec<MemQuick>,
    resumed_now: HashSet<u32>,
    pending: Vec<PendingKill>,
}

enum Target<'a> {
    Job(&'a Job),
    Entry(Entry),
}

impl Shed {
    pub fn new(limits: Limits, enabled: bool, st: State) -> Shed {
        Shed {
            limits,
            enabled,
            st,
            status: Status::default(),
            mem: MemRate::default(),
            hi_since: None,
            press_since: None,
            calm_since: None,
            strained_since: None,
            last_queue_at: 0.0,
            last_shed_at: None,
            actions: 0,
            mem_samples: Vec::new(),
            resumed_now: HashSet::new(),
            pending: Vec::new(),
        }
    }

    fn key(root: u32, start: &str) -> String {
        format!("{root}@{start}")
    }
    fn count(&self, key: &str, lever: &str) -> u32 {
        self.st.counts.get(key).and_then(|m| m.get(lever)).copied().unwrap_or(0)
    }
    fn bump(&mut self, key: &str, lever: &str) {
        let c = self.count(key, lever) + 1;
        self.st.counts.entry(key.to_string()).or_default().insert(lever.to_string(), c);
    }
    fn sig(fx: &mut dyn Effects, pid: u32, s: Sig) -> bool {
        fx.signal(pid, s)
    }
    fn remove_entry(&mut self, e: &Entry) {
        self.st.paused.retain(|x| x != e);
    }

    fn emit(&mut self, fx: &mut dyn Effects, mut row: Value, text: &str, session: Option<&str>, kill: bool) {
        self.actions += 1;
        let mut full = serde_json::Map::new();
        full.insert("at".into(), json!(fx.now()));
        if let Some(o) = row.as_object_mut() {
            for (k, v) in std::mem::take(o) {
                full.insert(k, v);
            }
        }
        let label = full.get("label").cloned().unwrap_or(Value::Null);
        fx.record(Value::Object(full));
        if let Some(s) = session {
            fx.note(s, text);
        }
        fx.log(text);
        if kill {
            fx.notify(text);
            fx.diary(json!({"source": "freno-mac", "kind": "freno", "text": text, "outcome": "error"}));
            fx.event(json!({"type": "kill", "at": fx.now(), "label": label, "text": text}));
        }
    }

    /// Ferma un lavoro: identità prima di ogni segnale; senza ora di partenza della radice, niente.
    fn stop_job(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects, job: &Job, lever: &str, why: &str, t: f64, owner_mb: Option<f64>) -> bool {
        let Some(starts) = p.start_times(&job.pids) else { return false };
        let Some(start) = starts.get(&job.root_pid).cloned() else { return false };
        let pids: Vec<(u32, String)> = job.pids.iter().filter_map(|x| starts.get(x).map(|s| (*x, s.clone()))).collect();
        for (pid, _) in &pids {
            Self::sig(fx, *pid, Sig::Stop);
        }
        let key = Self::key(job.root_pid, &start);
        self.bump(&key, lever);
        let e = Entry {
            key,
            lever: lever.into(),
            root_pid: job.root_pid,
            start: start.clone(),
            pids: pids.clone(),
            since: t,
            owner_pid: job.owner_pid,
            session: job.session.clone(),
            label: job.name(),
            what: job.what.clone().unwrap_or_default(),
            cls: job.cls.clone().filter(|c| !c.is_empty()).unwrap_or_else(|| "other".into()),
            cores: job.cores,
            mb: job.mem_mb,
            reason: why.into(),
            owner_mb,
        };
        self.st.paused.push(e.clone());
        let lp = fmt1(self.status.load_per_core);
        let text = match lever {
            "queue" => format!(
                "[freno] fermato il giro di «{}» ({}, {} core, fuori coda) col Mac a {lp} per core: se non deve stare qui chiudilo e rilancialo, a Mac carico le suite vanno da sole sul PC; se no riparte quando respira e c'è un posto in coda, al massimo 10 min. Un rosso di tempi di questo giro non vale: rilancialo.",
                e.label, e.what, fmt1(e.cores)
            ),
            "shed" => format!(
                "[freno] pausa breve per il giro di «{}» ({}, {} core, in coda) col Mac a {lp} per core: riparte entro 2 min. Un rosso di tempi di questo giro non vale: rilancialo.",
                e.label, e.what, fmt1(e.cores)
            ),
            _ => format!(
                "[freno] fermato il giro di «{}» ({}): il suo agente tiene {} e la memoria scappa. Riparte tra un minuto; se ricresce si chiude.",
                e.label,
                e.what,
                gb(owner_mb.filter(|x| *x != 0.0).unwrap_or(e.mb))
            ),
        };
        let row = json!({"pid": e.root_pid, "start": start, "owner": e.owner_pid, "session": e.session, "job": e.what, "cls": e.cls, "action": "stop", "lever": lever,
            "why": why, "mb": js_round(e.mb), "cores": js_round(e.cores * 10.0) / 10.0, "pids": pids.iter().map(|x| x.0).collect::<Vec<_>>(), "label": e.label});
        self.emit(fx, row, &text, e.session.as_deref(), false);
        fx.event(json!({"type": "pause", "at": t, "label": e.label, "reason": why}));
        true
    }

    fn free_slot(p: &mut dyn Probe) -> Option<u32> {
        let (count, files) = p.slots();
        let taken: HashSet<u32> = files.iter().map(|f| f.i).collect();
        (0..count).find(|i| !taken.contains(i))
    }

    /// SIGCONT ai pid con la stessa ora di partenza, prima le foglie; ps muto = si riprende lo stesso.
    fn thaw(p: &mut dyn Probe, fx: &mut dyn Effects, e: &Entry) {
        let ids: Vec<u32> = e.pids.iter().map(|x| x.0).collect();
        let starts = p.start_times(&ids);
        for (pid, s0) in e.pids.iter().rev() {
            if starts.as_ref().is_none_or(|m| m.get(pid) == Some(s0)) {
                Self::sig(fx, *pid, Sig::Cont);
            }
        }
    }

    fn resume(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects, e: &Entry, why: &str, slot: bool) -> Option<u32> {
        let mut slot_i = None;
        if slot {
            if let Some(i) = Self::free_slot(p) {
                if p.take_slot(i, e.root_pid) {
                    slot_i = Some(i);
                    self.st.slots.push(HeldSlot { i, pid: e.root_pid, start: e.start.clone() });
                }
            }
        }
        Self::thaw(p, fx, e);
        self.resumed_now.insert(e.root_pid);
        self.remove_entry(e);
        let row = json!({"pid": e.root_pid, "start": e.start, "owner": e.owner_pid, "session": e.session, "job": e.what, "cls": e.cls, "action": "resume", "lever": e.lever,
            "why": why, "slot": slot_i, "pids": e.pids.iter().map(|x| x.0).collect::<Vec<_>>(), "label": e.label});
        let text = format!("[freno] ripreso il giro di «{}» ({why}{}).", e.label, if slot_i.is_some() { ", con un posto in coda" } else { "" });
        self.emit(fx, row, &text, e.session.as_deref(), false);
        fx.event(json!({"type": "resume", "at": fx.now(), "label": e.label}));
        slot_i
    }

    /// Chiude un lavoro: TERM e CONT, KILL dopo la grazia a chi ha ancora la stessa identità.
    fn kill(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects, target: Target, why: &str) -> bool {
        let (pids0, root): (Vec<u32>, u32) = match &target {
            Target::Job(j) => (j.pids.clone(), j.root_pid),
            Target::Entry(e) => (e.pids.iter().map(|x| x.0).collect(), e.root_pid),
        };
        let Some(starts) = p.start_times(&pids0) else {
            // ps muto: senza identità non si chiude niente; una voce del registro si riprende invece di restare ferma
            if let Target::Entry(e) = &target {
                Self::thaw(p, fx, e);
                self.remove_entry(e);
                let row = json!({"pid": e.root_pid, "start": e.start, "owner": e.owner_pid, "session": e.session, "job": e.what, "cls": e.cls, "action": "resume",
                    "lever": e.lever, "why": "ps muto: ripreso senza chiuderlo", "pids": pids0, "label": e.label});
                let text = format!("[freno] ripreso il giro di «{}» (ps non risponde: senza ora di partenza non lo chiudo).", e.label);
                self.emit(fx, row, &text, e.session.as_deref(), false);
                fx.event(json!({"type": "resume", "at": fx.now(), "label": e.label}));
            }
            return false;
        };
        let known: HashMap<u32, String> = match &target {
            Target::Entry(e) => e.pids.iter().cloned().collect(),
            Target::Job(_) => starts.clone(),
        };
        let pids: Vec<u32> = pids0.iter().copied().filter(|x| starts.get(x).is_some() && starts.get(x) == known.get(x)).collect();
        let root_start = starts.get(&root).cloned().or_else(|| match &target {
            Target::Entry(e) => Some(e.start.clone()),
            Target::Job(_) => None,
        });
        let Some(root_start) = root_start.filter(|_| !pids.is_empty()) else {
            if let Target::Entry(e) = &target {
                self.remove_entry(e);
            }
            return false;
        };
        for x in &pids {
            Self::sig(fx, *x, Sig::Term);
        }
        for x in &pids {
            Self::sig(fx, *x, Sig::Cont);
        }
        self.pending.push(PendingKill { due: fx.now() + self.limits.kill_grace_ms, ident: pids.iter().map(|x| (*x, starts[x].clone())).collect() });
        self.st.paused.retain(|x| x.root_pid != root);
        let key = Self::key(root, &root_start);
        self.st.killed.insert(key, fx.now());
        let (label, what, session, owner, cls, mb) = match &target {
            Target::Job(j) => (j.name(), j.what.clone().unwrap_or_default(), j.session.clone(), j.owner_pid, j.cls.clone().unwrap_or_default(), j.mem_mb),
            Target::Entry(e) => (e.label.clone(), e.what.clone(), e.session.clone(), e.owner_pid, e.cls.clone(), e.mb),
        };
        let row = json!({"pid": root, "start": root_start, "owner": owner, "session": session, "job": what, "cls": cls, "action": "kill", "why": why,
            "mb": js_round(mb), "pids": pids, "label": label});
        let text = format!("[freno] chiuso il giro di «{label}» ({what}): {why}. Rilancialo con offload --local -- … (coda condivisa con Topics) o offload -- … (PC).");
        self.emit(fx, row, &text, session.as_deref(), true);
        true
    }

    /// I SIGKILL scaduti: solo a chi ha ancora la stessa ora di partenza.
    pub fn run_due(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects) {
        let now = fx.now();
        let (due, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut self.pending).into_iter().partition(|k| k.due <= now);
        self.pending = keep;
        for k in due {
            let ids: Vec<u32> = k.ident.iter().map(|x| x.0).collect();
            if let Some(again) = p.start_times(&ids) {
                for (pid, s) in &k.ident {
                    if again.get(pid) == Some(s) {
                        Self::sig(fx, *pid, Sig::Kill);
                    }
                }
            }
        }
    }

    pub fn tick(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects) -> Status {
        self.run_due(p, fx);
        let l = self.limits.clone();
        let t = fx.now();
        let mac = p.mac();
        let verdict = p.verdict();
        self.resumed_now.clear();
        let lp = mac.as_ref().map(|m| m.load_per_core).unwrap_or(0.0);
        self.hi_since = if lp > l.strain_load { Some(self.hi_since.unwrap_or(t)) } else { None };
        self.press_since = if lp > l.press_load { Some(self.press_since.unwrap_or(t)) } else { None };
        self.calm_since = if lp < l.calm_load && !verdict.sustained { Some(self.calm_since.unwrap_or(t)) } else { None };
        let by_load = self.hi_since.is_some_and(|h| t - h >= l.strain_for_ms);
        let by_mem = verdict.sustained;
        let by_press = self.press_since.is_some_and(|h| t - h >= l.press_for_ms);
        let strained = by_load || by_mem;
        let pressured = strained || by_press;
        let calm = self.calm_since.is_some_and(|h| t - h >= l.calm_for_ms);
        self.strained_since = if strained { Some(self.strained_since.unwrap_or(t)) } else { None };
        let reason = [if by_load || by_press { format!("Mac a {} per core", fmt1(lp)) } else { String::new() }, if by_mem { "memoria sotto pressione".into() } else { String::new() }]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" e ");
        self.status = Status { strained, pressured, by_load, by_mem, by_press, calm, load_per_core: lp, reason: reason.clone(), note: String::new() };
        let an = p.analyze(false).filter(|a| !a.live.is_empty());
        let Some(an) = an else {
            // ps in timeout: il campione si scrive lo stesso (psOk:false), nessuna azione, chi è fermo resta nel registro
            let s = SampleIn { t, mac: mac.as_ref(), verdict: &verdict, status: &self.status, mem: &self.mem, ps_ok: false, cores_by: Value::Null, top3: json!([]), actions: self.actions, brake: Value::Null, slots: Value::Null };
            fx.sample(&s);
            return self.status.clone();
        };
        let live: HashSet<u32> = an.live.iter().copied().collect();
        let bg: Vec<&Job> = an.jobs.iter().filter(|j| j.attention == "background").collect();
        let brake = json!({
            "paused": self.st.paused.len(), "queued": self.st.paused.iter().filter(|e| e.lever == "queue").count(),
            "admitted": bg.iter().filter(|j| j.heavy && j.admitted).count(),
            "waiting": bg.iter().filter(|j| j.heavy && !j.admitted && !self.st.paused.iter().any(|e| e.root_pid == j.root_pid)).count(),
        });
        {
            let s = SampleIn { t, mac: mac.as_ref(), verdict: &verdict, status: &self.status, mem: &self.mem, ps_ok: true, cores_by: an.cores_by.clone(), top3: an.top3.clone(), actions: self.actions, brake, slots: an.slots.clone() };
            fx.sample(&s);
        }

        // A. radice sparita o pid riusato: i discendenti ancora fermi si riprendono prima di togliere la voce
        let mut roots: Vec<u32> = self.st.paused.iter().map(|e| e.root_pid).chain(self.st.slots.iter().map(|s| s.pid)).collect();
        roots.sort_unstable();
        roots.dedup();
        let rs = if roots.is_empty() { Some(HashMap::new()) } else { p.start_times(&roots) };
        for e in self.st.paused.clone() {
            let gone = !live.contains(&e.root_pid) || rs.as_ref().is_some_and(|m| m.get(&e.root_pid) != Some(&e.start));
            if !gone {
                continue;
            }
            Self::thaw(p, fx, &e);
            self.remove_entry(&e);
            fx.log(&format!("[freno] «{}»: la radice del giro non c'è più, ripresi i processi rimasti.", e.label));
            fx.event(json!({"type": "resume", "at": fx.now(), "label": e.label}));
        }
        for s in self.st.slots.clone() {
            if !live.contains(&s.pid) || rs.as_ref().is_some_and(|m| m.get(&s.pid) != Some(&s.start)) {
                p.release_slot(s.i, s.pid);
                self.st.slots.retain(|x| x != &s);
            }
        }
        // B. limiti e riprese
        for e in self.st.paused.clone().into_iter().filter(|x| x.lever == "queue") {
            if t - e.since < l.queue_max_ms {
                continue;
            }
            if strained {
                self.kill(p, fx, Target::Entry(e), "ancora fermo dopo 10 minuti col Mac sotto sforzo");
            } else {
                self.resume(p, fx, &e, "dopo 10 minuti, il limite", true);
            }
        }
        for e in self.st.paused.clone().into_iter().filter(|x| x.lever == "shed") {
            if t - e.since >= l.shed_max_ms {
                self.resume(p, fx, &e, "dopo 2 minuti, il limite", false);
            } else if calm && t - e.since >= l.shed_min_ms {
                self.resume(p, fx, &e, &format!("Mac a {} per core", fmt1(lp)), false);
            }
        }
        for e in self.st.paused.clone().into_iter().filter(|x| x.lever == "mem") {
            if t - e.since >= l.mem_stop_ms {
                self.resume(p, fx, &e, "un minuto fermo: riparte sotto osservazione", false);
                self.watch_owner(&e, t);
            }
        }
        if calm {
            let first = self.st.paused.iter().filter(|x| x.lever == "queue").min_by(|a, b| a.since.total_cmp(&b.since)).cloned();
            if let Some(first) = first {
                if Self::free_slot(p).is_some() {
                    self.resume(p, fx, &first, &format!("Mac a {} per core e un posto libero in coda", fmt1(lp)), true);
                }
            }
        }
        // C. leve sotto pressione
        if pressured {
            if self.st.episode.is_none() {
                self.st.episode = Some(json!({"from": t}));
            }
            if !self.enabled {
                self.status.note = "freno spento: solo misura".into();
            } else {
                let mut stopped: HashSet<u32> = self.st.paused.iter().map(|e| e.root_pid).collect();
                for (k, at) in &self.st.killed {
                    if t - at < l.kill_again_ms {
                        if let Some(pid) = k.split('@').next().and_then(|x| x.parse().ok()) {
                            stopped.insert(pid);
                        }
                    }
                }
                stopped.extend(self.resumed_now.iter().copied());
                let touch: Vec<&Job> = if l.touch_human { an.jobs.iter().filter(|j| j.attention == "background" || (j.attention == "human" && j.session.is_some())).collect() } else { bg.clone() };
                let out: Vec<&Job> = touch.into_iter().filter(|j| j.heavy && !j.admitted && !stopped.contains(&j.root_pid) && j.cores >= l.queue_min_cores).collect();
                let starts = if out.is_empty() { Some(HashMap::new()) } else { p.start_times(&out.iter().map(|j| j.root_pid).collect::<Vec<_>>()) };
                let mut acted = false;
                for j in &out {
                    let Some(s0) = starts.as_ref().and_then(|m| m.get(&j.root_pid)).cloned() else { continue };
                    if self.count(&Self::key(j.root_pid, &s0), "queue") >= l.queue_stops_per_job {
                        self.kill(p, fx, Target::Job(j), "terza fermata in questo episodio");
                    } else {
                        self.stop_job(p, fx, j, "queue", &format!("fuori coda col {reason}"), t, None);
                    }
                    acted = true;
                }
                if acted {
                    self.last_queue_at = t;
                }
                let in_queue: Vec<&Job> = bg.iter().copied().filter(|j| j.heavy && j.admitted && !stopped.contains(&j.root_pid)).collect();
                let sum: f64 = in_queue.iter().map(|j| j.cores).sum();
                let since = self.strained_since.unwrap_or(t).max(self.last_queue_at);
                if strained && t - since >= l.shed_after_ms && sum >= l.shed_min_cores && self.last_shed_at.is_none_or(|x| t - x >= l.shed_spacing_ms) {
                    if let Some(ss) = p.start_times(&in_queue.iter().map(|j| j.root_pid).collect::<Vec<_>>()) {
                        let mut cand: Vec<&Job> = in_queue.iter().copied().filter(|j| ss.get(&j.root_pid).is_some_and(|s| self.count(&Self::key(j.root_pid, s), "shed") < l.shed_per_job)).collect();
                        cand.sort_by(|a, b| a.age_s.total_cmp(&b.age_s));
                        if let Some(pick) = cand.first() {
                            if self.stop_job(p, fx, pick, "shed", &format!("in coda ma il Mac resta sotto sforzo ({} core in coda)", fmt1(sum)), t, None) {
                                self.last_shed_at = Some(t);
                            }
                        }
                    }
                }
                if out.is_empty() && in_queue.is_empty() {
                    self.status.note = "nessun lavoro in background da fermare: il carico è di sessioni guardate, app o Topics (solo avviso)".into();
                }
            }
        }
        // D. test appesi (≥ 3 h) di chi non guarda o di una sessione chiusa
        if self.enabled {
            for j in &an.jobs {
                if !(j.attention == "background" || j.attention == "abandoned") {
                    continue;
                }
                if j.cls.as_deref() != Some("test") || j.heavy_age_s < l.stuck_s {
                    continue;
                }
                let pre = format!("{}@", j.root_pid);
                if self.st.killed.iter().any(|(k, at)| k.starts_with(&pre) && t - at < l.kill_again_ms) {
                    continue;
                }
                self.kill(p, fx, Target::Job(j), &format!("appeso da {} ore", js_round(j.heavy_age_s / 3600.0)));
            }
        }
        // E. fine episodio
        if !pressured && calm && !self.st.paused.iter().any(|e| e.lever != "mem") {
            self.st.episode = None;
            self.st.counts.clear();
        }
        self.st.killed.retain(|_, at| t - *at <= 6.0 * 3600000.0);
        fx.save(&self.st);
        self.status.clone()
    }

    fn watch_owner(&mut self, e: &Entry, t: f64) {
        self.st.watch.retain(|w| w.owner_pid != e.owner_pid);
        let base = e.owner_mb.filter(|x| *x != 0.0).unwrap_or(e.mb);
        self.st.watch.push(Watch { owner_pid: e.owner_pid, until: t + self.limits.mem_watch_ms, base_mb: base });
    }

    /// Memoria, ogni 5 s: la tabella e i footprint solo quando la memoria scappa o c'è qualcuno sotto osservazione.
    pub fn mem_tick(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects) -> MemRate {
        self.run_due(p, fx);
        let l = self.limits.clone();
        let Some(q) = p.mem_quick() else { return self.mem.clone() };
        let t = q.at;
        self.mem_samples.push(q.clone());
        self.mem_samples.retain(|s| t - s.at <= 60000.0);
        let debt = |s: &MemQuick| s.compressor_gb.unwrap_or(0.0) + s.swap_used_gb.unwrap_or(0.0) - s.avail_gb.unwrap_or(0.0);
        if let Some(base) = self.mem_samples.iter().rev().find(|s| s.at <= t - l.mem_window_ms) {
            if t > base.at {
                let swapin = match (q.swapins, base.swapins) {
                    (Some(a), Some(b)) => Some((a - b) / ((t - base.at) / 1000.0)),
                    _ => None,
                };
                self.mem = MemRate { demand_gb_per_min: Some(((debt(&q) - debt(base)) * 60000.0) / (t - base.at)), swapin_per_s: swapin };
            }
        }
        let alarm = self.mem.demand_gb_per_min.unwrap_or(0.0) >= l.mem_alarm_gb_per_min || self.mem.swapin_per_s.unwrap_or(0.0) >= l.mem_alarm_swapin_per_s;
        if !self.enabled {
            return self.mem.clone();
        }
        self.st.runaway.retain(|_, r| t - r.at <= l.mem_runaway_ms);
        let mem_paused: Vec<Entry> = self.st.paused.iter().filter(|e| e.lever == "mem").cloned().collect();
        if !alarm && self.st.watch.is_empty() && mem_paused.is_empty() {
            return self.mem.clone();
        }
        for e in &mem_paused {
            if t - e.since >= l.mem_stop_ms {
                self.resume(p, fx, e, "un minuto fermo: riparte sotto osservazione", false);
                self.watch_owner(e, t);
            }
        }
        let Some(an) = p.analyze(true).filter(|a| !a.live.is_empty()) else {
            fx.save(&self.st);
            return self.mem.clone();
        };
        // per proprietario, nell'ordine in cui compaiono (come la Map di JS)
        let mut order: Vec<u32> = Vec::new();
        let mut by: HashMap<u32, Vec<&Job>> = HashMap::new();
        for j in &an.jobs {
            if !by.contains_key(&j.owner_pid) {
                order.push(j.owner_pid);
            }
            by.entry(j.owner_pid).or_default().push(j);
        }
        for owner in order {
            let js = &by[&owner];
            let sum: f64 = js.iter().map(|j| j.mem_mb).sum();
            let a = js[0].attention.as_str();
            let okey = owner.to_string();
            if a == "background" {
                let w = self.st.watch.iter().find(|x| x.owner_pid == owner).cloned();
                let paused_any = js.iter().any(|j| self.st.paused.iter().any(|e| e.root_pid == j.root_pid));
                if sum >= l.mem_kill_mb {
                    for j in js {
                        self.kill(p, fx, Target::Job(j), &format!("{} di memoria, oltre il tetto di {}", gb(sum), gb(l.mem_kill_mb)));
                    }
                    if let Some(w) = &w {
                        self.st.watch.retain(|x| x != w);
                    }
                } else if let Some(w) = w.as_ref().filter(|w| t <= w.until && sum - w.base_mb >= l.mem_grow_mb) {
                    for j in js {
                        self.kill(p, fx, Target::Job(j), &format!("ricresciuto di {} in un minuto dopo la ripresa", gb(sum - w.base_mb)));
                    }
                    self.st.watch.retain(|x| x != w);
                } else if alarm && sum >= l.mem_stop_mb && !paused_any {
                    if self.st.runaway.get(&okey).is_some_and(|r| r.n >= 1) {
                        for j in js {
                            self.kill(p, fx, Target::Job(j), &format!("di nuovo oltre {} con la memoria che scappa", gb(l.mem_stop_mb)));
                        }
                    } else {
                        self.st.runaway.insert(okey.clone(), Runaway { n: 1, at: t });
                        for j in js {
                            self.stop_job(p, fx, j, "mem", &format!("{} con la memoria che scappa", gb(sum)), t, Some(sum));
                        }
                    }
                }
                if let Some(w) = w.filter(|w| t > w.until) {
                    self.st.watch.retain(|x| x != &w);
                }
            } else if (a == "human" || a == "delegated") && alarm && sum >= l.mem_stop_mb && !self.st.notified.get(&okey).is_some_and(|at| t - at < 3600000.0) {
                self.st.notified.insert(okey, t);
                let j = js.iter().max_by(|x, y| x.mem_mb.total_cmp(&y.mem_mb)).copied().unwrap_or(js[0]);
                let text = format!(
                    "[freno] {} tiene {} con la memoria che scappa ({}): non lo tocco, guardalo tu.",
                    if a == "human" { "una sessione guardata" } else { "Topics" },
                    gb(sum),
                    j.what.clone().filter(|w| !w.is_empty()).unwrap_or_else(|| "lavoro".into())
                );
                fx.notify(&text);
                fx.log(&text);
                fx.record(json!({"at": t, "pid": j.root_pid, "owner": owner, "session": j.session, "job": j.what, "cls": j.cls, "action": "notify", "why": "memoria", "mb": js_round(sum), "label": j.name()}));
            }
        }
        fx.save(&self.st);
        self.mem.clone()
    }

    /// Ripresa di tutto, all'avvio e allo spegnimento: un processo fermo per sempre è peggio del carico. I conteggi restano.
    pub fn thaw_all(&mut self, p: &mut dyn Probe, fx: &mut dyn Effects, why: &str) {
        for e in self.st.paused.clone() {
            Self::thaw(p, fx, &e);
            self.remove_entry(&e);
            fx.log(&format!("[freno] ripreso il giro di «{}» ({why})", e.label));
            fx.event(json!({"type": "resume", "at": fx.now(), "label": e.label}));
        }
        fx.save(&self.st);
    }

    /// I fermi per `/api/mac` (stessa forma di macwatch.mjs).
    pub fn paused_view(&self) -> Value {
        Value::Array(
            self.st
                .paused
                .iter()
                .map(|e| json!({"pid": e.root_pid, "project": e.label, "kind": e.lever, "label": if e.what.is_empty() { e.label.clone() } else { format!("{} ({})", e.label, e.what) }, "since": e.since, "reason": e.reason}))
                .collect(),
        )
    }
}

#[cfg(test)]
mod tests {
    //! La barra di R5: con un campione finto sotto sforzo il freno ferma un processo vero (un `sleep` di prova, segnali veri,
    //! ora di partenza letta da ps) e lo riprende a Mac tranquillo. `scripts/shed-rs-mutant.sh` sposta la soglia e
    //! controlla che questi test diventino rossi.
    use super::*;
    use crate::shed_live;
    use std::process::{Child, Command};

    struct FakeMac {
        load: f64,
        job: Job,
        slots_free: bool,
        taken: Vec<u32>,
    }

    impl Probe for FakeMac {
        fn mac(&mut self) -> Option<Mac> {
            Some(Mac { load_per_core: self.load, cores: 10.0, load1: self.load * 10.0, page_size: 16384.0, ..Default::default() })
        }
        fn verdict(&mut self) -> Verdict {
            Verdict::default()
        }
        fn analyze(&mut self, _mem: bool) -> Option<Analysis> {
            Some(Analysis { live: vec![self.job.root_pid, 1], jobs: vec![self.job.clone()], ..Default::default() })
        }
        fn start_times(&mut self, pids: &[u32]) -> Option<HashMap<u32, String>> {
            shed_live::start_times(pids)
        }
        fn slots(&mut self) -> (u32, Vec<SlotFile>) {
            (2, if self.slots_free { vec![] } else { vec![SlotFile { i: 0 }, SlotFile { i: 1 }] })
        }
        fn take_slot(&mut self, i: u32, _pid: u32) -> bool {
            self.taken.push(i);
            true
        }
        fn release_slot(&mut self, _i: u32, _pid: u32) -> bool {
            true
        }
        fn mem_quick(&mut self) -> Option<MemQuick> {
            None
        }
    }

    #[derive(Default)]
    struct Fx {
        t: f64,
        rows: Vec<Value>,
        signals: Vec<(u32, Sig)>,
    }

    impl Effects for Fx {
        fn now(&self) -> f64 {
            self.t
        }
        fn signal(&mut self, pid: u32, sig: Sig) -> bool {
            self.signals.push((pid, sig));
            let n = match sig {
                Sig::Stop => libc::SIGSTOP,
                Sig::Cont => libc::SIGCONT,
                Sig::Term => libc::SIGTERM,
                Sig::Kill => libc::SIGKILL,
            };
            // SAFETY: solo il pid del `sleep` lanciato da questo test
            unsafe { libc::kill(pid as i32, n) == 0 }
        }
        fn record(&mut self, row: Value) {
            self.rows.push(row);
        }
        fn note(&mut self, _: &str, _: &str) {}
        fn log(&mut self, _: &str) {}
        fn notify(&mut self, _: &str) {}
        fn diary(&mut self, _: Value) {}
        fn event(&mut self, _: Value) {}
        fn sample(&mut self, _: &SampleIn) {}
        fn save(&mut self, _: &State) {}
    }

    fn stat(pid: u32) -> String {
        let o = Command::new("/bin/ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    struct Sleeper(Child);
    impl Drop for Sleeper {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    fn setup(load: f64) -> (Sleeper, FakeMac, Fx, Shed) {
        let child = Sleeper(Command::new("/bin/sleep").arg("60").spawn().unwrap());
        let pid = child.0.id();
        let job = Job { root_pid: pid, owner_pid: 1, pids: vec![pid], attention: "background".into(), owner_label: Some("prova".into()), what: Some("sleep".into()), cls: Some("test".into()), cores: 2.0, mem_mb: 10.0, heavy: true, admitted: false, ..Default::default() };
        let fake = FakeMac { load, job, slots_free: false, taken: vec![] };
        (child, fake, Fx { t: 1_000_000.0, ..Default::default() }, Shed::new(Limits::default(), true, State::default()))
    }

    /// Tre giri da 30 s a 2 per core (oltre la linea dell'1,5, sotto lo sforzo del 3): al terzo, dopo 60 s, il lavoro fuori
    /// coda si ferma (stato T in ps); poi un minuto a 0,5 con un posto libero e riparte, con il posto scritto per lui.
    #[test]
    fn stops_under_pressure_and_resumes_when_calm() {
        let (child, mut p, mut fx, mut shed) = setup(2.0);
        let pid = child.0.id();
        for _ in 0..2 {
            shed.tick(&mut p, &mut fx);
            fx.t += 30000.0;
            assert!(!stat(pid).contains('T'), "fermato prima dei 60 s");
        }
        let st = shed.tick(&mut p, &mut fx);
        assert!(st.pressured && !st.strained, "{st:?}");
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(stat(pid).starts_with('T'), "dopo 60 s sopra 1,5 per core il lavoro doveva essere fermo: {}", stat(pid));
        assert_eq!(shed.st.paused.len(), 1);
        assert_eq!(fx.rows.last().unwrap()["action"], "stop");
        assert_eq!(fx.rows.last().unwrap()["lever"], "queue");
        p.load = 0.5;
        p.slots_free = true;
        for _ in 0..3 {
            fx.t += 30000.0;
            shed.tick(&mut p, &mut fx);
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!stat(pid).starts_with('T'), "a Mac tranquillo doveva ripartire: {}", stat(pid));
        assert!(shed.st.paused.is_empty());
        assert_eq!(fx.rows.last().unwrap()["action"], "resume");
        assert_eq!(p.taken, vec![0], "riparte con un posto in coda");
        assert_eq!(shed.st.slots.len(), 1);
    }

    /// Sotto la linea (1,4 per core per tre minuti) non si ferma niente.
    #[test]
    fn below_the_line_nothing_stops() {
        let (child, mut p, mut fx, mut shed) = setup(1.4);
        for _ in 0..6 {
            shed.tick(&mut p, &mut fx);
            fx.t += 30000.0;
        }
        assert!(fx.signals.is_empty(), "{:?}", fx.signals);
        assert!(!stat(child.0.id()).starts_with('T'));
    }

    /// Una sessione guardata non si tocca mai, nemmeno sotto sforzo (touchHuman spento).
    #[test]
    fn a_watched_session_is_never_stopped() {
        let (_child, mut p, mut fx, mut shed) = setup(4.0);
        p.job.attention = "human".into();
        p.job.session = Some("0d7bf654-9202-4ed4-884f-11daa505f311".into());
        for _ in 0..6 {
            shed.tick(&mut p, &mut fx);
            fx.t += 30000.0;
        }
        assert!(fx.signals.is_empty());
    }

    /// Freno spento: misura e basta.
    #[test]
    fn disabled_only_measures() {
        let (_child, mut p, mut fx, _) = setup(4.0);
        let mut shed = Shed::new(Limits::default(), false, State::default());
        for _ in 0..6 {
            shed.tick(&mut p, &mut fx);
            fx.t += 30000.0;
        }
        assert!(fx.signals.is_empty());
        assert_eq!(shed.status.note, "freno spento: solo misura");
    }

    /// Il registro scritto dal Node si rilegge (stessa forma).
    #[test]
    fn reads_the_node_registry() {
        let text = r#"{"paused":[{"key":"7690@Sat Nov 14 18:25:57 2026","lever":"queue","rootPid":7690,"start":"Sat Nov 14 18:25:57 2026","pids":[[7690,"Sat Nov 14 18:25:57 2026"]],"since":1794677000000,"ownerPid":82590,"session":null,"label":"senza nome","what":"zsh","cls":"other","cores":1.2,"mb":30,"reason":"x"}],"counts":{"a@b":{"queue":1}},"slots":[],"watch":[],"runaway":{},"notified":{"77914":1794682306707},"killed":{},"episode":null}"#;
        let st = State::parse(text);
        assert_eq!(st.paused.len(), 1);
        assert_eq!(st.paused[0].pids[0].0, 7690);
        assert_eq!(st.counts["a@b"]["queue"], 1);
        let back: Value = serde_json::from_str(&serde_json::to_string(&st).unwrap()).unwrap();
        assert_eq!(back["paused"][0]["rootPid"], 7690);
        assert_eq!(back["notified"]["77914"], 1794682306707u64 as f64);
    }

    #[test]
    fn config_limits_override() {
        let l = Limits::default().with(&serde_json::json!({"pressLoad": 3, "queueMinCores": 0.5, "touchHuman": false}));
        assert_eq!(l.press_load, 3.0);
        assert_eq!(l.queue_min_cores, 0.5);
        assert_eq!(l.strain_load, 3.0);
    }
}

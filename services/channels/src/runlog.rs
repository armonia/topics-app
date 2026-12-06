//! Run log and delivery target shared by the whole crate: the `cron_runs` table writers, the quiet-hours test and the
//! `Deliver` destination. Split out of `cron` so the rest of the crate no longer depends on the scheduler.
use crate::store::{note, now_ms, Db};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Deliver {
    pub channel: String,
    pub chat: String,
    /// Il thread della chat d'origine (promemoria chiesti in un thread di Discord): senza, i job vecchi restano uguali.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread: Option<String>,
}

/// Un giro di job inizia: resta «in corso» finché `run_end` non lo chiude (per i job con agente, a turno finito).
pub fn run_start(db: &Db, job: &str) -> i64 {
    let c = db.lock().unwrap();
    let _ = c.execute("INSERT INTO cron_runs (job, start, status) VALUES (?1, ?2, 'running')", (job, now_ms()));
    c.last_insert_rowid()
}

/// All'avvio del servizio: un giro rimasto aperto dal processo di prima non finirà mai, lo si chiude come interrotto.
/// Solo lì: un `cron-run` a mano chiuderebbe i giri vivi del servizio (03/11).
/// All'avvio: i giri rimasti aperti da un riavvio. Quelli con agente restano aperti, perché il loro turno riparte
/// dalla coda e li chiude lui; gli altri si chiudono e tornano indietro, per rilanciarli (`resume_interrupted`).
/// Un giro a comando staccato che è ancora vivo (o ha finito mentre il servizio era giù) non si chiude: lo adotta
/// `adopt_interrupted`, e il comando non riparte da capo.
pub fn close_interrupted(db: &Db) -> Vec<String> {
    let c = db.lock().unwrap();
    // un turno fermo per la quota o per un guasto passeggero (`held`) è vivo: lo riprende il servizio, e il giro con lui
    let open = "end IS NULL AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.key = 'cron:' || cron_runs.job AND t.status IN ('pending', 'held'))";
    let rows: Vec<(i64, String, Option<String>)> =
        c.prepare(&format!("SELECT id, job, dir FROM cron_runs WHERE {open}")).unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().filter_map(Result::ok).collect();
    let mut jobs = vec![];
    for (id, job, dir) in rows {
        if dir.as_deref().is_some_and(|d| crate::detach_run::adoptable(std::path::Path::new(d))) {
            continue;
        }
        if let Some(d) = &dir {
            crate::detach_run::forget(std::path::Path::new(d));
        }
        let _ = c.execute("UPDATE cron_runs SET end = start, status = 'error', error = 'interrotto da un riavvio' WHERE id = ?1", [id]);
        if !jobs.contains(&job) {
            jobs.push(job);
        }
    }
    jobs
}

/// Closes the open rounds of one job as interrupted (a `job-fire` stopped halfway). Same wording as a restart cut, so
/// the error counter ignores it too.
pub fn close_open_runs(db: &Db, job: &str) {
    let c = db.lock().unwrap();
    let dirs: Vec<String> = c.prepare("SELECT dir FROM cron_runs WHERE job = ?1 AND end IS NULL AND dir IS NOT NULL").unwrap().query_map([job], |r| r.get(0)).unwrap().filter_map(Result::ok).collect();
    for d in dirs {
        crate::detach_run::forget(std::path::Path::new(&d));
    }
    let _ = c.execute("UPDATE cron_runs SET end = start, status = 'error', error = 'interrotto da un riavvio' WHERE job = ?1 AND end IS NULL", [job]);
}

/// I giri a comando rimasti aperti dal processo di prima e ancora adottabili: (job, cartella).
pub fn adoptable_runs(db: &Db) -> Vec<(String, std::path::PathBuf)> {
    let c = db.lock().unwrap();
    let rows: Vec<(String, String)> =
        c.prepare("SELECT job, dir FROM cron_runs WHERE end IS NULL AND dir IS NOT NULL ORDER BY id").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().filter_map(Result::ok).collect();
    rows.into_iter().map(|(j, d)| (j, std::path::PathBuf::from(d))).filter(|(_, d)| crate::detach_run::adoptable(d)).collect()
}

/// Chiude il giro aperto più recente del job.
/// Tiene l'uscita del giro in corso (i primi 4000 caratteri), letta con `cron-runs`.
pub fn run_output(db: &Db, job: &str, text: &str) {
    let cut: String = text.chars().take(4000).collect();
    let _ = db.lock().unwrap().execute(
        "UPDATE cron_runs SET output = ?2 WHERE id = (SELECT MAX(id) FROM cron_runs WHERE job = ?1 AND end IS NULL)",
        (job, cut),
    );
}

/// Un giro che non parte perché Claude è senza quota (quota.rs): non è un errore del job, quindi non conta per il
/// Punto né per gli avvisi, e il giro dopo parte al suo orario (`every_wait` e `missed` contano da qui).
pub fn run_skipped(db: &Db, job: &str, why: &str, now: i64) {
    let _ = db.lock().unwrap().execute("INSERT INTO cron_runs (job, start, end, status, output) VALUES (?1, ?2, ?2, 'skipped', ?3)", (job, now, why));
}

/// Il giro aperto finito su un errore di quota: saltato, non fallito.
pub fn run_end_skipped(db: &Db, job: &str, why: &str) {
    let _ = db.lock().unwrap().execute(
        "UPDATE cron_runs SET end = ?2, status = 'skipped', output = ?3 WHERE id = (SELECT MAX(id) FROM cron_runs WHERE job = ?1 AND end IS NULL)",
        (job, now_ms(), why),
    );
}

pub fn run_end(db: &Db, job: &str, error: Option<&str>) {
    run_end_in(db, &crate::home_dir(), job, error);
}

/// `run_end` con la cartella dei dati esplicita: i test non toccano il jobs.json vero.
pub fn run_end_in(db: &Db, home: &std::path::Path, job: &str, error: Option<&str>) {
    let _ = db.lock().unwrap().execute(
        "UPDATE cron_runs SET end = ?2, status = ?3, error = ?4 WHERE id = (SELECT MAX(id) FROM cron_runs WHERE job = ?1 AND end IS NULL)",
        (job, now_ms(), if error.is_some() { "error" } else { "ok" }, error),
    );
    // un job a data unica non ha un altro orario: riuscito, si spegne. Un giro fallito lo lascia attivo, visibile al Punto
    // (cron_rotti) e rilanciabile; lo storico dei giri resta, e il job in pausa compare ancora in `cron-list` con enabled false
    if error.is_none() && crate::cron::pause_spent_at(home, job) {
        note(db, "cron_at_in_pausa", job);
    }
}

/// Fra le 22 e le 8, ora locale del dispositivo, un avviso di guasto non parte: il 04/11 ne sono arrivati 19 di notte.
/// La notte è quella del proprietario, ovunque sia.
pub fn is_night(now: DateTime<Utc>) -> bool {
    is_night_in(crate::fuso::Zone::Device, now)
}

pub fn is_night_in(tz: crate::fuso::Zone, now: DateTime<Utc>) -> bool {
    use chrono::Timelike;
    let h = tz.wall(now).hour();
    !(8..22).contains(&h)
}


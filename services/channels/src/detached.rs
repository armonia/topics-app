//! I lavori staccati (nohup, setsid, `&` finale, delegate, museagent): Topics non li vede e nessuno li risveglia.
//! A fine turno si guardano i comandi bash che il turno ha eseguito; chi ne ha lanciato uno senza registrarlo riceve un giro
//! in più. Quelli registrati con `jc bg start --pid` li guarda il tick: a processo finito l'agente rientra con un turno vero.
use crate::store::Db;
use crate::tick::ended_pids;
use crate::turn::{Meta, Submit, TurnQueue};
use serde_json::Value;
use std::sync::Arc;

/// Programmi che per loro natura lasciano un lavoro in giro dopo il comando.
const LAUNCHERS: [&str; 4] = ["nohup", "setsid", "delegate", "museagent"];
/// Parole che stanno davanti al programma vero senza cambiarlo (`sudo nohup x`, `FOO=1 setsid x`).
const WRAPPERS: [&str; 6] = ["sudo", "time", "exec", "command", "nice", "env"];

fn launcher(segment: &str) -> bool {
    segment
        .split_whitespace()
        .map(|w| w.trim_matches(|c| c == '\'' || c == '"'))
        .find(|w| !WRAPPERS.contains(w) && !(w.contains('=') && !w.starts_with('/') && !w.starts_with('-')))
        .is_some_and(|w| LAUNCHERS.contains(&w.rsplit('/').next().unwrap_or(w)))
}

/// Il comando lascia in giro un lavoro che nessuno segue? Vero con un lanciatore a inizio comando (anche dopo `;`, `|`,
/// `&&`) o con un `&` che manda in sfondo, salvo che dopo ci sia un `wait`. Il testo fra virgolette non conta.
pub fn is_detached(cmd: &str) -> bool {
    let chars: Vec<char> = cmd.chars().collect();
    let (mut segment, mut quote, mut prev) = (String::new(), None::<char>, ' ');
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied().unwrap_or(' ');
        match quote {
            Some(q) => {
                segment.push(c);
                if c == '\\' && q == '"' {
                    segment.extend(chars.get(i + 1));
                    i += 1;
                } else if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    segment.push(c);
                }
                '\\' => {
                    segment.push(c);
                    segment.extend(chars.get(i + 1));
                    i += 1;
                }
                '&' if next == '&' => {
                    if launcher(&segment) {
                        return true;
                    }
                    segment.clear();
                    i += 1;
                }
                // `2>&1` e `&>file` sono redirezioni, non lo sfondo
                '&' if prev == '>' || prev == '<' || next == '>' => segment.push(c),
                '&' => {
                    let rest: String = chars[i + 1..].iter().collect();
                    return launcher(&segment) || !rest.split(|c: char| !c.is_alphanumeric()).any(|w| w == "wait");
                }
                ';' | '|' | '\n' | '(' | ')' | '{' | '}' => {
                    if launcher(&segment) {
                        return true;
                    }
                    segment.clear();
                }
                _ => segment.push(c),
            },
        }
        prev = c;
        i += 1;
    }
    launcher(&segment)
}

/// Qualcuno dei comandi lascia un lavoro staccato.
pub fn any_detached(commands: &[String]) -> bool {
    commands.iter().any(|c| is_detached(c))
}

fn is_bash(name: &Value) -> bool {
    name.as_str().is_some_and(|n| n.eq_ignore_ascii_case("bash"))
}

/// I comandi bash delle risposte dell'agente in una chat di Topics (`{messages: […]}`) scritte da `since_ms` in poi.
pub fn commands_from_messages(messages: &Value, since_ms: i64) -> Vec<String> {
    let rows = messages["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
    let mut out = Vec::new();
    for m in rows.iter().filter(|m| m["role"] == "assistant") {
        if crate::launch::instant(&m["timestamp"]).is_none_or(|t| t < since_ms) {
            continue;
        }
        for b in m["blocks"].as_array().into_iter().flatten().filter(|b| b["kind"] == "tool") {
            if let (true, Some(c)) = (is_bash(&b["toolCall"]["name"]), b["toolCall"]["args"]["command"].as_str()) {
                out.push(c.to_string());
            }
        }
    }
    out
}

/// I comandi bash di una sessione `claude -p` (una riga JSON per voce) eseguiti da `since_ms` in poi.
pub fn commands_from_transcript(jsonl: &str, since_ms: i64) -> Vec<String> {
    let mut out = Vec::new();
    for line in jsonl.lines().filter(|l| l.contains("tool_use")) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v["type"] != "assistant" || crate::launch::instant(&v["timestamp"]).is_none_or(|t| t < since_ms) {
            continue;
        }
        for b in v["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "tool_use") {
            if let (true, Some(c)) = (is_bash(&b["name"]), b["input"]["command"].as_str()) {
                out.push(c.to_string());
            }
        }
    }
    out
}

/// Il giro in più per chi ha lanciato un lavoro staccato senza registrarlo. Nel muro il ponte lascia passare solo `send`:
/// lì non si registra niente, e l'unica strada è fare il lavoro dentro il turno o passarlo a Jarvis.
pub fn detached_note(walled: bool, turn_id: i64) -> String {
    if walled {
        "Hai lanciato un lavoro staccato: nel muro non lo segue nessuno. Fallo dentro il turno, o passalo a Jarvis con PER JARVIS.".into()
    } else {
        format!(
            "Hai lanciato un lavoro fuori da run_command: nessuno lo segue. Rilancialo con run_command, oppure registralo con `jc bg start -t {turn_id} --pid <pid> --label …`."
        )
    }
}

/// Il turno ha già lavori nel registro (run_command, agenti o `jc bg start`): allora qualcuno li segue.
pub fn turn_has_jobs(db: &Db, turn_id: i64) -> bool {
    db.lock().unwrap().query_row("SELECT COUNT(*) FROM bg_jobs WHERE turn_id = ?1", [turn_id], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
}

impl TurnQueue {
    /// Un lavoro staccato è finito: l'agente rientra con un turno vero sulla stessa conversazione, col Meta che il lavoro
    /// ha salvato (mai uno di default: un ospite non diventerebbe proprietario). Da lì `jc s -t`, l'invio esplicito e il giro
    /// in più dei gruppi valgono senza codice nuovo. Di notte aspetta le 8 fuori dal privato del proprietario.
    pub(crate) fn bg_returns(self: &Arc<Self>, now: i64) {
        for j in ended_pids(&self.db) {
            if j.waits_for_day(&self.db, now) {
                continue;
            }
            // il lavoro si chiude prima di richiamare l'agente: un tick che arriva nel frattempo non lo richiama una seconda volta
            let claimed = self.db.lock().unwrap().execute("UPDATE bg_jobs SET state = 'closed' WHERE id = ?1 AND state = 'ended'", [j.id]).unwrap_or(0);
            if claimed == 1 {
                // stessa chiave, chat, thread e Meta del lavoro. Del Meta si tiene ciò che è della conversazione (chi, il muro,
                // l'invio esplicito, le regole); allegati, messaggio a cui rispondere e tentativi erano di quel messaggio.
                // Il testo porta l'etichetta: l'agente sa quale lavoro è
                let meta = Meta { media: vec![], msg_id: None, retry: 0, internal: true, person: false, ..j.meta.clone() };
                let text = format!("(lavoro finito: {}. Leggi log e codice e scrivi l'esito.)", j.label);
                self.submit(Submit { key: j.key.clone(), channel: &j.channel, chat: &j.chat, thread: j.thread.as_deref(), chat_type: &j.chat_type, text: &text, meta });
            }
        }
    }
}


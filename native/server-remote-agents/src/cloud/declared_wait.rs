//! A cloud session has no `wait_for_condition` tool: it declares a wait with the
//! LAST line of its closing message (KANBAN-CLOUD-WAIT-01). Only the last one, so
//! a summary that quotes the form stays a delivery (`declared-wait.ts`).

use super::js;

pub const WAIT_INSTRUCTIONS: &str = "Se per continuare devi aspettare una condizione esterna (un'altra consegna, una build, un orario), non è una consegna: fai push di quello che hai e chiudi il messaggio con un'ultima riga, da sola, `TOPICS-WAIT <minuti>: <motivo>`. La card torna in attesa e riparte dal tuo ramo. Senza quella riga il lavoro va in review.";

#[derive(Debug, PartialEq)]
pub struct DeclaredWait {
    pub minutes: i64,
    pub reason: String,
    /// The closing message without the declaring line.
    pub rest: String,
}

pub fn declared_wait(result: &str) -> Option<DeclaredWait> {
    let body = result.trim_end();
    let (rest, last) = body.rsplit_once('\n').unwrap_or(("", body));
    let mut line = js::trim(last);
    // The session often formats the line as code or bold.
    let wrapper = &line[..line.len() - line.trim_start_matches(['`', '*']).len()];
    if !wrapper.is_empty() {
        if let Some(inner) = line.strip_prefix(wrapper).and_then(|l| l.strip_suffix(wrapper)) {
            line = js::trim(inner);
        }
    }
    let spaces = [' ', '\t'];
    let after = line.strip_prefix("TOPICS-WAIT")?;
    let numbered = after.trim_start_matches(spaces);
    if numbered.len() == after.len() {
        return None;
    }
    let digits = numbered.len() - numbered.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    if !(1..=4).contains(&digits) {
        return None;
    }
    let reason = js::trim(numbered[digits..].trim_start_matches(spaces).strip_prefix(':')?);
    if reason.is_empty() {
        return None;
    }
    Some(DeclaredWait { minutes: numbered[..digits].parse().ok()?, reason: reason.to_owned(), rest: js::trim(rest).to_owned() })
}

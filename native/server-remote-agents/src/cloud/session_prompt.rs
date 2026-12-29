//! `claude-cloud/session-prompt.ts`: the first message of a cloud session, the
//! card, the branch to push and the delivery rules.

use serde::Deserialize;
use topics_server_core::cloud_visual_proof::proof_instructions;
use topics_server_core::visual_proof_ask::{all_text, asks_visual_proof};

use super::js;

#[derive(Clone, Debug, Default, Deserialize)]
pub struct GitIdentity {
    pub name: Option<String>,
    pub email: Option<String>,
}

/// What the cloud reads of `CreateRunBody` (`services/node-client.ts`).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateRunBody {
    pub origin_task_id: String,
    pub origin_url: String,
    pub text: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// The branch the run starts from, already on origin. Absent = the default one.
    #[serde(default)]
    pub base_branch: Option<String>,
    /// Origin's commit identity.
    #[serde(default)]
    pub git_identity: Option<GitIdentity>,
    /// The card's last delivery or send-back: a session started before it is not resumed.
    #[serde(default)]
    pub round_at: Option<String>,
}

fn quoted(s: Option<&str>) -> String {
    s.and_then(|s| serde_json::to_string(s).ok()).unwrap_or_else(|| "undefined".into())
}

pub fn session_prompt(body: &CreateRunBody, branch: &str, revision: &str, bridge_section: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    if !bridge_section.is_empty() {
        lines.extend([bridge_section.into(), String::new(), "---".into(), String::new()]);
    }
    let description = js::trim(body.description.as_deref().unwrap_or_default());
    lines.extend([
        body.text.clone(),
        if description.is_empty() { String::new() } else { format!("\n{description}") },
        String::new(),
        "---".into(),
        format!("Lavora su un ramo nuovo `{branch}`, creato da `{revision}`. Committa il lavoro e fai push di quel ramo su origin."),
        // The harness may force its own name or a suffix on the branch: that one wins.
        "Se la tua sessione ti impone un altro nome di ramo, o un suffisso, usa quello. In ogni caso, prima di chiudere, fai push del ramo con `git push -u origin HEAD`: il lavoro che resta solo nella sessione si perde.".into(),
        "Non aprire pull request e non toccare altri rami.".into(),
    ]);
    if asks_visual_proof(&all_text(Some(&body.text), body.description.as_deref(), None)) {
        lines.push(proof_instructions());
    }
    lines.extend([
        // The cloud box has no settings file of ours: the attribution is switched off by instruction.
        "Nei messaggi di commit non aggiungere mai righe `Co-Authored-By` né «Generated with Claude Code»: se la tua configurazione le aggiunge, toglile prima del commit.".into(),
    ]);
    if let Some(id) = &body.git_identity {
        let (name, email) = (id.name.as_deref(), id.email.as_deref());
        if name.is_some_and(|n| !n.is_empty()) || email.is_some_and(|e| !e.is_empty()) {
            lines.push(format!(
                "Prima di committare imposta l'identità git: `git config user.name {}` e `git config user.email {}` (oppure GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME e GIT_COMMITTER_EMAIL con gli stessi valori). Ogni commit deve avere quell'autore, mai un altro.",
                quoted(name),
                quoted(email)
            ));
        }
    }
    lines.push("Chiudi con un riassunto breve: cosa hai cambiato e come l'hai verificato.".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use topics_server_core::cloud_visual_proof::PROOF_DIR;

    use super::*;

    /// `dispatch-overflow.visual-return.test.ts`: the session is told how to send the pictures back.
    #[test]
    fn a_card_asking_for_pictures_is_told_how_to_send_them_back() {
        let asking = CreateRunBody { text: "Header".into(), description: Some("Allega le immagini di confronto della pagina sul ramo.".into()), ..Default::default() }; // allow-italian: the words a card is written with
        let prompt = session_prompt(&asking, "b", "main", "");
        assert!(prompt.contains(PROOF_DIR));
        // Before the attribution rule, as Bun orders the lines.
        assert!(prompt.find(PROOF_DIR) < prompt.find("Co-Authored-By"));
        let plain = CreateRunBody { description: Some("Rename".into()), ..asking };
        assert!(!session_prompt(&plain, "b", "main", "").contains(PROOF_DIR));
    }
}

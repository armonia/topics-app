//! The first message of a cloud session: the card, the branch to push and the
//! delivery rules.

use serde::Deserialize;
use topics_server_shared::services::cloud_visual_proof::proof_instructions;
use topics_server_shared::services::visual_proof_ask::{asks_visual_proof, card_words};

use super::declared_wait::WAIT_INSTRUCTIONS;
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
    /// The branch the repository integrates on, when it declares one.
    #[serde(default)]
    pub work_branch: Option<String>,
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
    // The session's request carries no bar: title and description, as in Bun.
    if asks_visual_proof(&card_words(Some(&body.text), body.description.as_deref(), None)) {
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
    lines.push(WAIT_INSTRUCTIONS.into());
    lines.push("Chiudi con un riassunto breve: cosa hai cambiato e come l'hai verificato.".into());
    lines.join("\n")
}

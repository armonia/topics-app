//! The two tray commands that move the primary. The server takes them only with
//! the person's signature over that very request, so the app signs: with the
//! key this computer holds, after the dialog that says what is about to happen.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

use crate::tray_menu_actions::daemon_exchange;
use crate::tray_menu_primary::span;

const TITLE: &str = "Nodo principale";

fn say(app: &tauri::AppHandle, text: impl Into<String>) {
    app.dialog().message(text.into()).title(TITLE).blocking_show();
}

fn ask(app: &tauri::AppHandle, text: &str, yes: &str) -> bool {
    app.dialog().message(text).title(TITLE).buttons(MessageDialogButtons::OkCancelCustom(yes.into(), "Annulla".into())).blocking_show()
}

/// The body as it travels: the signature covers these very bytes.
fn signed(app: &tauri::AppHandle, path: &str, body: &Value, reason: &str) -> Result<(u16, Value), String> {
    let hash: String = Sha256::digest(body.to_string().as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
    let signature = crate::person_key::person_sign(app.clone(), "POST".into(), path.into(), hash, Some(reason.into()))?;
    let headers = format!("x-topics-action-origin: interface\r\nx-topics-person-signature: {signature}\r\n");
    daemon_exchange(path, body, &headers).ok_or_else(|| "il servizio non risponde".to_string())
}

fn refused(answer: Result<(u16, Value), String>) -> Option<String> {
    match answer {
        Ok((status, _)) if (200..300).contains(&status) => None,
        Ok((status, body)) => Some(body["error"].as_str().map_or_else(|| format!("errore {status}"), str::to_string)),
        Err(error) => Some(error),
    }
}

/// `body` with what the server says the order must name; a server that says
/// nothing takes the body as it is.
pub(crate) fn naming(mut body: Value, order: &Value) -> Value {
    for key in ["epoch", "primary", "host"] {
        if !order[key].is_null() {
            body[key] = order[key].clone();
        }
    }
    body
}

/// What a switch or a reclaim would do, as the server says it before the signature.
fn order_of(ask: &Value) -> Value {
    daemon_exchange("/__daemon/primary-order", ask, "").filter(|(status, _)| *status == 200).map_or(Value::Null, |(_, order)| order)
}

pub(crate) fn hand_over(app: &tauri::AppHandle, machine: &str, name: &str, confirm: &str) {
    if !ask(app, confirm, &format!("Passa a {name}")) {
        return;
    }
    let order = order_of(&json!({ "command": "switch", "machine": machine }));
    let answer = signed(app, "/__daemon/primary-switch", &naming(json!({ "machine": machine }), &order), &format!("Passa il principale a {name}"));
    if let Some(why) = refused(answer) {
        say(app, format!("Il passaggio a {name} non è riuscito.\n\n{why}"));
    }
}

/// What the person reads before taking the primary, and whether their yes forces the claim.
pub(crate) fn claim_question(preview: &Value) -> (String, bool) {
    let age = preview["copyAgeMs"].as_i64();
    let written = age.map_or("La copia non dice quando è stata scritta l'ultima volta".to_string(), |ms| {
        format!("L'ultima scrittura nella copia è di {} fa", span(ms / 1000))
    });
    let mut text = format!("Prendi tu il ruolo di principale?\n\n{written}: quello che il principale ha scritto dopo è perso.\nNon arrivano allegati, trascrizioni e token dei nodi.");
    let stale = preview["stale"] == true;
    if stale {
        text.push_str("\n\nLa copia ha più di un giorno.");
    }
    let warning = match preview["code"].as_str() {
        Some("primary_alive") => Some("Il principale ha chiamato da meno di dieci minuti: potrebbe non essere fermo."),
        Some("no_primary_signal") => Some("Da quando questo computer è acceso il principale non ha mai chiamato: controlla che sia spento."),
        _ => None,
    };
    if let Some(warning) = warning {
        text.push_str("\n\n");
        text.push_str(warning);
    }
    (text, stale || warning.is_some())
}

pub(crate) fn take_over(app: &tauri::AppHandle) {
    let Some((status, preview)) = daemon_exchange("/__daemon/primary-claim-preview", &json!({}), "") else {
        return say(app, "Il servizio non risponde.");
    };
    // A switch that stayed uncertain left this computer aside: the way back is another command.
    if preview["code"] == "retired_uncertain" {
        let text = "Il passaggio è rimasto incerto. Riprendi il ruolo solo se hai controllato che l'altro computer NON è diventato principale.";
        if ask(app, text, "Riprendi") {
            let body = naming(json!({}), &order_of(&json!({ "command": "reclaim" })));
            if let Some(why) = refused(signed(app, "/__daemon/primary-reclaim", &body, "Riprendi il ruolo di principale")) {
                say(app, format!("Non è andata.\n\n{why}"));
            }
        }
        return;
    }
    // A server without the preview (the previous one) takes the claim as it always did.
    let (question, force) = match status {
        404 => ("Prendi tu il ruolo di principale?".to_string(), false),
        200 => claim_question(&preview),
        _ => return say(app, preview["error"].as_str().unwrap_or("La copia non si può leggere: il principale resta dov'è.")),
    };
    if !ask(app, &question, "Prendi tu") {
        return;
    }
    let body = naming(if force { json!({ "force": true }) } else { json!({}) }, &preview["order"]);
    if let Some(why) = refused(signed(app, "/__daemon/primary-claim", &body, "Prendi il ruolo di principale")) {
        say(app, format!("Non è andata: il principale resta dov'è.\n\n{why}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_signed_names_the_move_the_server_described() {
        let order = json!({ "epoch": 2, "primary": "node", "host": "node.test", "ok": true });
        assert_eq!(naming(json!({ "force": true }), &order), json!({ "force": true, "epoch": 2, "primary": "node", "host": "node.test" }));
        assert_eq!(naming(json!({ "machine": "m" }), &Value::Null), json!({ "machine": "m" }));
    }

    #[test]
    fn the_question_says_how_old_the_copy_is_and_what_is_missing_before_the_yes() {
        let (text, force) = claim_question(&json!({ "copyAgeMs": 7_200_000, "stale": false }));
        assert!(text.contains("2 h fa") && text.contains("allegati, trascrizioni e token"), "{text}");
        assert!(!force);
        let (text, force) = claim_question(&json!({ "copyAgeMs": 172_800_000, "stale": true, "code": "primary_alive" }));
        assert!(text.contains("più di un giorno") && text.contains("dieci minuti"), "{text}");
        assert!(force);
    }
}

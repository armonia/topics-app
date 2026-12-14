//! Cosa riceve ciascuno nel prompt (audit 11/11): l'ospite nel muro solo IDENTITY (USER no: dati personali, 13/12), mai SOUL, AGENTS e la guida
//! degli strumenti; il lavoro senza muro per un gruppo (`jarvis:`) anche la guida; un solo elenco di cosa chiede il proprietario,
//! con la strada giusta per chiederlo secondo chi lavora; le fonti fuori dal muro solo a chi sta fuori.

use jarvis_channels::engine::{owner_only, AgentCfg, Turn, chat_rules, chat_system, identity, turn_context, work_rules};
use jarvis_channels::turn::Meta;

fn workspace() -> AgentCfg {
    let ws = std::env::temp_dir().join(format!("jc-ruoli-{}", std::process::id()));
    std::fs::create_dir_all(&ws).unwrap();
    for (f, body) in [("IDENTITY.md", "identita-di-jarvis"), ("SOUL.md", "anima-portachiavi"), ("USER.md", "chi-e-owner"), ("AGENTS.md", "manuale-macchina")] {
        std::fs::write(ws.join(f), body).unwrap();
    }
    // la guida degli strumenti si legge da ~: una casa finta, così il test non dipende da questa macchina
    let home = ws.join("casa");
    std::fs::create_dir_all(home.join(".claude/jarvis/agents/_shared")).unwrap();
    std::fs::write(home.join(".claude/jarvis/agents/_shared/TOOLS.md"), "guida-strumenti").unwrap();
    unsafe {
        std::env::set_var("HOME", &home);
        // the persona and memory routes of Topics must not reach a live instance: a dead address
        let data = ws.join("data");
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(data.join("engine.json"), r#"{"topics":"http://127.0.0.1:9"}"#).unwrap();
        std::env::set_var("JARVIS_CHANNELS_HOME", &data);
        std::fs::create_dir_all(data.join("rules")).unwrap();
        std::fs::write(data.join("rules/tools-guide.md"), "guida-strumenti").unwrap();
    }
    AgentCfg { workspace: ws.display().to_string(), memory: None }
}

fn turn<'a>(key: &'a str, chat_type: &'a str, meta: &'a Meta) -> Turn<'a> {
    Turn { id: 7, key, channel: "whatsapp", chat: "g", thread: None, chat_type, text: "", meta }
}

#[test]
fn each_role_gets_its_own_prompt() {
    let ag = workspace();
    let guest = Meta { walled: true, explicit_send_only: true, ..Default::default() };
    let owner = Meta { owner: true, ..Default::default() };
    let work = Meta { ..Default::default() };

    let g = identity(&ag, &turn("whatsapp:g", "group", &guest)).join("\n");
    assert!(g.contains("identita-di-jarvis") && g.contains("<per-chi-lavori>"), "l'ospite sa chi è Jarvis e per chi lavora: {g}");
    // USER.md holds the owner's personal data: never to a guest (13/12)
    for secret in ["anima-portachiavi", "chi-e-owner", "manuale-macchina", "guida-strumenti"] {
        assert!(!g.contains(secret), "{secret} non arriva all'ospite nel muro: {g}");
    }

    let o = identity(&ag, &turn("whatsapp:owner", "dm", &owner)).join("\n");
    for part in ["identita-di-jarvis", "anima-portachiavi", "chi-e-owner", "manuale-macchina", "guida-strumenti"] {
        assert!(o.contains(part), "{part} al proprietario: {o}");
    }

    let w = identity(&ag, &turn("jarvis:whatsapp:g", "group", &work)).join("\n");
    assert!(w.contains("manuale-macchina") && w.contains("guida-strumenti"), "il lavoro senza muro ha la guida degli strumenti: {w}");

    // un solo elenco, ovunque; la strada per chiedere cambia con chi lavora
    let rg = work_rules(&turn("whatsapp:g", "group", &guest), "jc");
    let ro = work_rules(&turn("whatsapp:owner", "dm", &owner), "jc");
    let rw = work_rules(&turn("jarvis:whatsapp:g", "group", &work), "jc");
    let rc = work_rules(&turn("cron:brief", "cron", &owner), "jc");
    for r in [&rg, &ro, &rw, &rc] {
        assert!(r.contains(owner_only()), "l'elenco di cosa chiede Owner: {r}");
        assert!(!r.contains("message(action") && !r.contains("sessions_spawn"), "niente strumenti di OpenClaw: {r}");
    }
    assert!(rg.contains("`PER IL PROPRIETARIO:`"), "dal muro si chiede con PER IL PROPRIETARIO: {rg}");
    assert!(ro.contains("chiediglielo in questa chat"), "in privato gli si chiede e basta: {ro}");
    assert!(rw.contains("/api/attesa") && !rw.contains("`PER IL PROPRIETARIO:`"), "fuori dal muro, nel gruppo, la domanda va in «Ti aspetta», non nel testo che parte: {rw}");
    assert!(rc.contains("AUTOMATION_FAILED") && rc.contains("/api/attesa"), "il cron sa come dire che non ce l'ha fatta: {rc}");
    assert!(ro.contains("mai in coda a un testo"), "NO_REPLY dopo una risposta la cancella: {ro}");
    // la durata (il proprietario, 12/11): prima riga in pochi secondi a chi scrive, il lavoro lungo in background e mai «fino a due ore» nel turno
    for r in [&rg, &ro] {
        assert!(r.contains("Prima riga subito") && r.contains("pochi secondi") && !r.contains("fino a due ore"), "{r}");
    }
    assert!(ro.contains("va in background, mai nel turno"), "{ro}");
    // il lavoro `jarvis:` ha già la presa in carico dell'ospite: nessuna seconda, e in background chiude con NO_REPLY
    assert!(rw.contains("tu non ne mandi") && rw.contains("esattamente NO_REPLY") && !rw.contains("Presa in carico («"), "{rw}");
    // il cron si giudica dal testo finale: dopo un `jc s` verso la destinazione quel testo non parte, e il risveglio non conta
    assert!(rc.contains("tutto in questo turno") && !rc.contains("Presa in carico («") && !rc.contains("retry_of"), "{rc}");
    // un privato che non è il proprietario non registra i lavori in background: il risveglio non gli porterebbe niente
    let rd = work_rules(&turn("whatsapp:mario", "dm", &Meta::default()), "jc");
    assert!(rd.contains("Prima riga subito") && rd.contains("non riporta l'esito") && !rd.contains("retry_of"), "{rd}");
    // l'ospite gira in `claude -p` dentro il muro: gli strumenti di Topics e i cron non li ha, quindi non gli si nominano
    for tool in ["run_command", "spawn_agent", "cron add", "retry_of"] {
        assert!(!rg.contains(tool), "{tool} all'ospite nel muro: {rg}");
        assert!(ro.contains(tool) && rw.contains(tool), "{tool} a chi lavora senza muro");
    }
    assert!(rg.contains("`PER JARVIS:`"), "ciò che va oltre il turno dell'ospite passa a Jarvis: {rg}");
}

#[test]
fn sources_outside_the_wall_reach_only_unwalled_turns() {
    let s = "Gruppo di Moonstone.\n\n<fuori-dal-muro>\nStoria del gruppo: Beeper.\n</fuori-dal-muro>\n\nRisposte corte.";
    assert_eq!(chat_system(s, true), "Gruppo di Moonstone.\n\nRisposte corte.");
    assert_eq!(chat_system(s, false), "Gruppo di Moonstone.\n\nStoria del gruppo: Beeper.\n\nRisposte corte.");
    let guest = Meta { walled: true, system: Some(s.into()), ..Default::default() };
    let rules = chat_rules(&turn("whatsapp:g", "group", &guest)).join("\n");
    assert!(!rules.contains("Beeper") && !rules.contains("fuori-dal-muro"), "{rules}");
}

#[test]
fn a_scheduled_job_is_not_a_group_chat() {
    let owner = Meta { owner: true, ..Default::default() };
    let to_nobody = Turn { id: 1, key: "cron:x", channel: "-", chat: "-", thread: None, chat_type: "cron", text: "", meta: &owner };
    let c = turn_context(&to_nobody);
    assert!(c.contains("lavoro programmato") && c.contains("non va a nessuno") && !c.contains("di gruppo"), "{c}");
    let to_owner = Turn { id: 2, key: "cron:y", channel: "whatsapp", chat: "39@s.whatsapp.net", thread: None, chat_type: "cron", text: "", meta: &owner };
    assert!(turn_context(&to_owner).contains("l'esito va a whatsapp:39@s.whatsapp.net"));
}

//! From why a land landed nothing to where its card goes.

use serde::Serialize;
use topics_server_core::work_branch::name_in;

use super::text::{filled, trim};
use super::types::LandSkipCode as Code;
use super::words::*;
use crate::github::merge_group_verdict::MERGE_GROUP_RED_INSTRUCTION;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CardStatus {
    InProgress,
    Review,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct LandFallout {
    /// `None` = the card stays closed: there was nothing to land.
    pub status: Option<CardStatus>,
    /// For the card's history, which the board shows without opening the card.
    pub reason: String,
    /// What to wake the agent with, when the branch is what is wrong.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FalloutContext {
    /// The outer `None` = the caller did not look; `Some(None)` = no commit was ever delivered.
    pub delivery_commit: Option<Option<String>>,
    pub prior_branch: Option<String>,
    pub reason: Option<String>,
    /// The branch the repository integrates on; `None` = `main`.
    pub work: Option<String>,
}

fn review(reason: &str) -> LandFallout {
    LandFallout { status: Some(CardStatus::Review), reason: reason.to_owned(), resume: None }
}

fn agent(reason: &str, resume: &str) -> LandFallout {
    LandFallout { status: Some(CardStatus::InProgress), reason: reason.to_owned(), resume: Some(resume.to_owned()) }
}

/// Only "there was nothing to land" leaves the card closed. An unknown code sends
/// it back: wrong towards a second look, never towards closing.
pub fn land_fallout(code: Option<Code>, context: &FalloutContext) -> LandFallout {
    let closed = LandFallout { status: None, reason: String::new(), resume: None };
    let work = context.work.as_deref().unwrap_or("main");
    // The instruction names the repository's branch; a log appended to it is left as it is.
    let ejected_log = context.reason.as_deref().unwrap_or_default();
    let ejected = || trim(&format!("{}\n\n{ejected_log}", name_in(EJECTED_INSTRUCTION, work))).to_owned();
    let told = |reason: &str, resume: &str| agent(reason, &name_in(resume, work));
    let Some(code) = code else {
        return review("il land non è riuscito e il codice non è su main"); // allow-italian: the card's history
    };
    match code {
        Code::NoBranch => closed,
        Code::WorkUnclear => review("git non riesce a leggere se il lavoro consegnato è ancora su main"), // allow-italian: the card's history
        Code::BranchMissing => match (filled(context.prior_branch.as_deref()), &context.delivery_commit) {
            (Some(prior), _) => review(&format!("il ramo `{prior}` portato su un'altra macchina non si trova né qui né su origin")), // allow-italian: the card's history
            // No branch and nothing ever delivered as code: said, not assumed.
            (None, Some(None)) => closed,
            _ => review("il ramo consegnato non è più confrontabile con main"), // allow-italian: the card's history
        },
        Code::Unisolable => told("il land non ha saputo isolare i commit della card", REBASE_INSTRUCTION), // allow-italian: the card's history
        Code::ForeignCommits => told("il ramo porta anche commit di un'altra sessione", REBASE_INSTRUCTION), // allow-italian: the card's history
        Code::Attribution => told("un commit del ramo porta un'attribuzione non voluta", ATTRIBUTION_INSTRUCTION), // allow-italian: the card's history
        Code::BaseUnrefreshed => review("base non aggiornata: il fetch di origin/main non è riuscito, il ramo non è stato giudicato e il land si riprova"), // allow-italian: the card's history
        Code::RepoUnresolved => review("non si trova il checkout del progetto su cui atterrare il ramo consegnato"), // allow-italian: the card's history
        Code::DirtyCheckout => review("il checkout condiviso ha lavoro non committato"), // allow-italian: the card's history
        Code::DirtyOverlap => review("il checkout condiviso ha modifiche non committate a file che il land cambia e che non si fondono: il lavoro è salvato in un ref"), // allow-italian: the card's history
        Code::UntrackedCollision => review("il checkout condiviso ha un file non tracciato dove la card ne aggiunge uno"), // allow-italian: the card's history
        Code::WorktreeAddFailed => review("il worktree su cui atterrare non si è potuto creare"), // allow-italian: the card's history
        Code::MainMissing => review("il ramo principale non esiste né in locale né su origin"), // allow-italian: the card's history
        Code::BaseDiverged => review("origin/main non si fonde col main locale: va riconciliato a mano prima del land"), // allow-italian: the card's history
        Code::RealignBlocked => review("il ramo è indietro su main e il riallineamento non si è potuto provare"), // allow-italian: the card's history
        Code::RealignNeeded => review("il ramo è indietro su main: l'atterraggio automatico non lo riallinea"), // allow-italian: the card's history
        Code::RealignGatesUnmeasured => review("i cancelli statici non hanno potuto misurare la fusione con main: niente è stato spinto"), // allow-italian: the card's history
        Code::RealignGatesRed | Code::RealignGatesRedKept => told("la fusione con main fa uscire rosso un cancello statico", REALIGN_GATES_INSTRUCTION), // allow-italian: the card's history
        Code::BranchStale => review("il ramo su origin ha commit che il checkout locale non ha"), // allow-italian: the card's history
        Code::DeliveryAbsent => review("il commit consegnato non è arrivato in questo checkout"), // allow-italian: the card's history
        Code::NotAsMeasured => review("l'atterraggio automatico avrebbe pubblicato un commit diverso da quello misurato"), // allow-italian: the card's history
        Code::NotOnMain => review("il land non ha portato niente e il commit consegnato non è su main"), // allow-italian: the card's history
        Code::MergeGroupRed => told("la merge queue ha scartato la PR per un job rosso della card", MERGE_GROUP_RED_INSTRUCTION), // allow-italian: the card's history
        Code::MergeQueueEjectedRed => agent("GitHub ha tolto la PR dalla merge queue per un job rosso del ramo", &ejected()), // allow-italian: the card's history
        Code::PullRequestWaitingCi => review("la CI della PR è ancora in corso: l'unione automatica resta accesa e il land si riprende al verdetto"), // allow-italian: the card's history
        Code::ChecksOnNewBase => review("main è cambiato negli stessi file dopo i controlli: girano di nuovo sull'insieme e il land si riprende sul verde"), // allow-italian: the card's history
        Code::AutoLandStopped => review("l'atterraggio automatico si è fermato prima del merge"), // allow-italian: the card's history
        Code::RealignDuplicateIdAmbiguous => told("il riallineamento ha trovato un id di spec duplicato che non sa attribuire al ramo", DUPLICATE_ID_INSTRUCTION), // allow-italian: the card's history
        Code::RealignMigrationCollision => told("il riallineamento ha trovato una migration del ramo con lo stesso numero di una già su main", MIGRATION_COLLISION_INSTRUCTION), // allow-italian: the card's history
        Code::RealignSpecIdCollision => told("il ramo prende un id di requisito già preso su main o in una change attiva", SPEC_ID_COLLISION_INSTRUCTION), // allow-italian: the card's history
        Code::MergeFailed => review("git non ha completato il merge, senza file in conflitto: il motivo è nel commento"), // allow-italian: the card's history
        Code::PullRequestLandFailed | Code::InternalError => review("il land non è riuscito e il codice non è su main"), // allow-italian: the card's history
    }
}

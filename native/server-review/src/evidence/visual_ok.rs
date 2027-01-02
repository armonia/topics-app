//! A UI card does not land without a person's sight-ok, or without the verdict
//! of an independent reviewer where the board delegates it.

use serde::{Deserialize, Serialize};

use super::text::{group, is_match, js_regexes, replace_all, trim, units};
use crate::ports::evidence::{CommentAuthors, DeliveryFiles, PortResult};

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VisualOkComment {
    pub id: Option<String>,
    pub content: Option<String>,
    pub media: Option<Vec<String>>,
    pub author: Option<String>,
    pub kind: Option<String>,
    pub created_at: Option<String>,
    pub quiet: Option<bool>,
}

js_regexes! {
    SIGHT_OK = r"\bok a vista\b", "i";
    // The plain yes a person writes under a delivery.
    SIGHT_OK_YES = concat!(
        "^(?:ok(?:ay)?|k|va bene|approva(?:ta|to)?|approvo|s[i\u{ec}]|lgtm|perfetto|ottimo|ok a vista)",
        r"(?:[\s,.!]+(?:ok(?:ay)?|k|va bene|approva(?:ta|to)?|approvo|s[i", "\u{ec}", r"]|lgtm|perfetto|ottimo|ok a vista))*[\s.!]*$"
    ), "i";
    // «No, wait» leaves the card in review: a word of a person, but never the ok.
    REFUSAL = r"^\s*no\b", "i";
    // Quoted text is a citation of an earlier gate, not a request.
    QUOTED = r#"«[^»\n]*»|“[^”\n]*”|"[^"\n]*""#, "";
    // The brief, or a reviewer, asks for a person's own eye.
    HUMAN_EYE = r"scelta di prodotto|decisione di prodotto|product (?:choice|decision)|occhio umano|human eye|(?:tuo|suo) occhio", "i";
    // A verdict is a line that starts with the word.
    VERDICT_LINE = r"^[\s>*_#\-]*(?:verdetto|verdict)\s*[:\-]?\s*[*_]*\s*([\p{L}]+)", "imu";
    VISUAL_PROOF = r"\.(png|jpe?g|webp|gif|webm|mp4|mov)(?:[?#].*)?$", "i";
    FILE_LINE = r"(?<![\w/.-])(?:[\w.-]+\/)*[\w.-]+\.[a-z]{1,5}:\d+(?::\d+)?\b", "i";
    TEST_COMMAND = r"\b(?:bun|npm|pnpm|yarn|npx|bunx|cargo|go|deno)\s+(?:run\s+)?test\b|\b(?:pytest|vitest|jest)\b", "i";
    MUTATION = r"\bmutazion[ei]\b|\bmutations?\b|\bmutant[ie]?\b", "i";
}

const MERGE_WORDS: [&str; 2] = ["unire", "merge"];

/// A question that asks a person for the sight-ok.
pub fn asks_sight_ok(ask: Option<&str>) -> bool {
    is_match(&SIGHT_OK, ask.unwrap_or_default())
}

/// On a card waiting for the sight-ok this word is the ok; anything longer is feedback.
pub fn is_sight_ok_yes(text: Option<&str>) -> bool {
    let text = trim(text.unwrap_or_default());
    !text.is_empty() && units(text) <= 40 && is_match(&SIGHT_OK_YES, text)
}

/// A request carrying an agent's credential: a comment it writes is never the sight-ok.
/// `header` answers a header by its lowercase name.
pub fn carries_agent_credential<'h>(header: impl Fn(&str) -> Option<&'h str>) -> bool {
    ["authorization", "x-daemon-token", "x-gateway-token", "x-agent-token"].iter().any(|name| header(name).is_some_and(|v| !trim(v).is_empty()))
}

/// Any mention outside quotes holds the card.
pub fn brief_asks_sight_ok(brief: &str) -> bool {
    is_match(&SIGHT_OK, &replace_all(&QUOTED, brief, |_| " "))
}

/// True when the card is one a person must look at before it lands.
pub fn needs_sight_ok(brief: &str, files: Option<&[String]>) -> bool {
    brief_asks_sight_ok(brief) || files.unwrap_or_default().iter().any(|f| f.starts_with("client/src/"))
}

/// The list in `TOPICS_SIGHT_OK_APPROVERS`; empty means any person.
pub fn approvers_from(env: Option<&str>) -> Vec<String> {
    env.unwrap_or_default().split(',').map(|a| trim(a).to_lowercase()).filter(|a| !a.is_empty()).collect()
}

fn since(comment: &VisualOkComment, review_at: Option<&str>) -> bool {
    match review_at.filter(|at| !at.is_empty()) {
        None => true,
        Some(at) => comment.created_at.as_deref().is_some_and(|c| !c.is_empty() && c >= at),
    }
}

/// True when a person spoke on the card after the delivery entered review.
pub fn has_sight_ok(authors: &impl CommentAuthors, review_at: Option<&str>, thread: &[VisualOkComment], approvers: &[String]) -> bool {
    thread.iter().any(|c| {
        authors.is_person_speech(c.kind.as_deref(), c.author.as_deref(), c.quiet.unwrap_or(false))
            && (approvers.is_empty() || approvers.contains(&trim(c.author.as_deref().unwrap_or_default()).to_lowercase()))
            && since(c, review_at)
            && !is_match(&REFUSAL, c.content.as_deref().unwrap_or_default())
    })
}

/// The last verdict word a comment carries, lowercased.
fn verdict_word_of(content: Option<&str>) -> Option<String> {
    let text = content.unwrap_or_default();
    VERDICT_LINE.find_iter(text).last().and_then(|m| group(&m, text, 1).map(str::to_lowercase))
}

fn push_new(list: &mut Vec<String>, item: &str) {
    if !list.iter().any(|known| known == item) {
        list.push(item.to_owned());
    }
}

/// The non-visual evidence a verdict names (`file:line`, a test command,
/// mutations), at most five, in order of appearance.
pub fn non_visual_evidence_of(content: Option<&str>) -> Vec<String> {
    let text = content.unwrap_or_default();
    let mut found: Vec<(usize, &str)> =
        [&*FILE_LINE, &*TEST_COMMAND, &*MUTATION].iter().flat_map(|re| re.find_iter(text).map(|m| (m.start(), &text[m.range()]))).collect();
    found.sort_by_key(|(at, _)| *at);
    let mut out = Vec::new();
    found.iter().for_each(|(_, what)| push_new(&mut out, what));
    out.truncate(5);
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegatedSightOk {
    /// The reviewer's comment that carried the verdict.
    pub verdict_id: Option<String>,
    pub reviewer: String,
    pub proofs: Vec<String>,
}

/// Why a board that delegates the sight-ok still has none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MissingSight {
    NoDelivery,
    RedChecks,
    /// The only case that is a person's to settle.
    HumanEye,
    NoVerdict,
    OwnVerdict,
    AgainstIt,
    NoProof,
}

impl MissingSight {
    /// The refusal a reviewer reads: what is missing, and who can add it.
    pub fn refusal(self) -> &'static str {
        match self {
            Self::NoDelivery => "this card needs a sight-ok, and no delivered commit is written on it for a reviewer to judge: deliver it again",
            Self::RedChecks => "this card needs a sight-ok, and the checks are red on the delivered commit: no verdict stands until they are fixed. No person is needed",
            Self::HumanEye => "this card's brief, or its reviewer, asks for a person's own eye: it stays in review until a person writes their ok on it",
            Self::NoVerdict => "this card needs a sight-ok, and no reviewer has written a verdict since it entered review: whoever reviewed it without delivering it writes «Verdetto: unire» with comment_task, with a proof. No person is needed", // allow-italian: the word the gate reads
            Self::OwnVerdict => "this card needs a sight-ok, and its only verdict is unsigned or signed by who delivered it: another agent has to write it, with comment_task, which signs it. No person is needed",
            Self::AgainstIt => "this card needs a sight-ok, and the last verdict of a reviewer is not «unire»: settle what it asks, then that reviewer writes a new verdict. No person is needed", // allow-italian: the word the gate reads
            Self::NoProof => "this card needs a sight-ok, and the verdict carries no proof that counts. Attach an image or a video (an .svg is not one), or name in it a file:line, a test command or a mutation. No person is needed",
        }
    }
}

/// What the gate reads of a card.
#[derive(Debug, Clone, Copy)]
pub struct SightAsk<'a> {
    pub brief: &'a str,
    pub review_at: Option<&'a str>,
    pub thread: &'a [VisualOkComment],
}

/// The merge verdicts standing on this review round, one per independent reviewer.
struct Standing<'a> {
    verdicts: Vec<(String, &'a VisualOkComment)>,
    after: Vec<&'a VisualOkComment>,
}

/// Refused when any reviewer says otherwise, none spoke, or somebody asks for a person's eye.
fn standing_merge_verdicts<'a>(authors: &impl CommentAuthors, ask: SightAsk<'a>, delivery_authors: &[Option<String>]) -> Result<Standing<'a>, MissingSight> {
    if is_match(&HUMAN_EYE, &replace_all(&QUOTED, ask.brief, |_| " ")) {
        return Err(MissingSight::HumanEye);
    }
    let mine: Vec<String> = delivery_authors.iter().filter_map(|a| authors.canonical_agent_author(a.as_deref())).collect();
    let unnamed: Vec<String> = authors.unnamed_agent_ids().iter().map(|id| authors.agent_author(Some(id)).to_lowercase()).collect();
    let after: Vec<&VisualOkComment> = ask.thread.iter().filter(|c| since(c, ask.review_at)).collect();
    let words = || after.iter().filter(|c| !matches!(c.kind.as_deref(), Some("status" | "service")));
    let agent_words: Vec<(&VisualOkComment, String)> = words()
        .filter_map(|c| Some((*c, authors.canonical_agent_author(c.author.as_deref())?)))
        .filter(|(_, who)| !unnamed.contains(&who.to_lowercase()))
        .collect();
    let others = || agent_words.iter().filter(|(_, who)| !mine.contains(who));
    if others().any(|(c, _)| is_match(&HUMAN_EYE, c.content.as_deref().unwrap_or_default())) {
        return Err(MissingSight::HumanEye);
    }
    // Only the last verdict of each reviewer counts. A reviewer keeps the place
    // of their first verdict, as a key of a JavaScript `Map` does.
    let mut standing: Vec<(&str, &VisualOkComment, String)> = Vec::new();
    for (comment, who) in others() {
        let Some(word) = verdict_word_of(comment.content.as_deref()) else { continue };
        match standing.iter_mut().find(|(known, ..)| known == who) {
            Some(slot) => (slot.1, slot.2) = (comment, word),
            None => standing.push((who, comment, word)),
        }
    }
    if standing.is_empty() {
        let unread = words().any(|c| verdict_word_of(c.content.as_deref()).is_some());
        return Err(if unread { MissingSight::OwnVerdict } else { MissingSight::NoVerdict });
    }
    if standing.iter().any(|(.., word)| !MERGE_WORDS.contains(&word.as_str())) {
        return Err(MissingSight::AgainstIt);
    }
    let verdicts = standing.into_iter().map(|(who, comment, _)| (who.to_owned(), comment)).collect();
    Ok(Standing { verdicts, after })
}

/// The sight-ok given by an independent reviewer: a standing merge verdict of an
/// agent that did not write the delivery, with a proof, and nobody asking for a
/// person's eye.
pub fn delegated_sight_ok(
    authors: &impl CommentAuthors,
    ask: SightAsk<'_>,
    delivery_authors: &[Option<String>],
    preview_image: Option<&str>,
) -> Result<DelegatedSightOk, MissingSight> {
    let Standing { verdicts, after } = standing_merge_verdicts(authors, ask, delivery_authors)?;
    let (reviewer, verdict) = verdicts.last().ok_or(MissingSight::NoVerdict)?;
    let mut proofs = Vec::new();
    let media = after.iter().flat_map(|c| c.media.iter().flatten()).map(String::as_str);
    media.chain(preview_image.filter(|p| !p.is_empty())).filter(|m| is_match(&VISUAL_PROOF, m)).for_each(|m| push_new(&mut proofs, m));
    for (_, comment) in &verdicts {
        non_visual_evidence_of(comment.content.as_deref()).iter().for_each(|e| push_new(&mut proofs, e));
    }
    if proofs.is_empty() {
        return Err(MissingSight::NoProof);
    }
    Ok(DelegatedSightOk { verdict_id: verdict.id.clone(), reviewer: reviewer.clone(), proofs })
}

/// The reason to hold the land, or `None` when it may go ahead. With `delegate` the
/// reason is the one condition still missing, so nobody sends a person for a proof.
pub fn visual_ok_hold(
    authors: &impl CommentAuthors,
    ask: SightAsk<'_>,
    files: Option<&[String]>,
    approvers: &[String],
    delegate: Option<&dyn Fn() -> Result<DelegatedSightOk, MissingSight>>,
) -> Option<&'static str> {
    if !needs_sight_ok(ask.brief, files) || has_sight_ok(authors, ask.review_at, ask.thread, approvers) {
        return None;
    }
    if let Some(delegate) = delegate {
        return delegate().err().map(MissingSight::refusal);
    }
    Some("this card touches the interface or asks for a sight-ok: it stays in review until a person writes their ok on it")
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HoldTask {
    pub status: String,
    pub text: String,
    pub assigned_topic_id: Option<String>,
    pub preview_image: Option<String>,
    pub description: Option<String>,
    pub delivery_commit: Option<String>,
    pub checks_state: Option<String>,
    pub checks_commit: Option<String>,
    pub review_at: Option<String>,
    pub land_intent: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct HoldCard {
    pub task: HoldTask,
    pub comments: Vec<VisualOkComment>,
}

impl HoldTask {
    fn brief(&self) -> String {
        format!("{}\n{}", self.text, self.description.as_deref().unwrap_or_default())
    }
}

fn commit_of(raw: Option<&str>) -> String {
    trim(raw.unwrap_or_default()).to_lowercase()
}

fn delivery_authors_of(authors: &impl CommentAuthors, card: &HoldCard) -> Vec<Option<String>> {
    let mut all = vec![Some(authors.agent_author(card.task.assigned_topic_id.as_deref()))];
    all.extend(card.comments.iter().filter(|c| c.kind.as_deref() == Some("delivery")).map(|c| c.author.clone()));
    all
}

/// True when independent reviewers said "unire" on the delivery now in review, and none said otherwise.
pub fn merge_verdict_stands(authors: &impl CommentAuthors, card: &HoldCard) -> bool {
    let task = &card.task;
    if commit_of(task.delivery_commit.as_deref()).is_empty() || task.review_at.as_deref().is_none_or(str::is_empty) {
        return false;
    }
    // A commit delivered after a verdict, in the same review round, was not judged by it.
    let replaced = card.comments.iter().rposition(|c| c.content.as_deref().is_some_and(|t| t.starts_with(NEW_COMMIT_HEAD)));
    let thread = &card.comments[replaced.map_or(0, |at| at + 1)..];
    let ask = SightAsk { brief: &task.brief(), review_at: task.review_at.as_deref(), thread };
    standing_merge_verdicts(authors, ask, &delivery_authors_of(authors, card)).is_ok()
}

/// How the note of a land that found nothing to merge opens.
const NOTHING_TO_LAND_HEAD: &str = "Niente da atterrare:"; // allow-italian: the text a person reads on the card

/// How the line `record_delivery` writes opens, when a commit replaces one already judged.
const NEW_COMMIT_HEAD: &str = "Nuovo commit consegnato:"; // allow-italian: the text a person reads on the card

/// The delivery now in review was judged "unire" and its land found nothing to merge: no other review is owed on it.
pub fn judged_with_nothing_to_land(authors: &impl CommentAuthors, card: &HoldCard) -> bool {
    let since_review = card.task.review_at.as_deref().unwrap_or_default();
    let commit = card.task.delivery_commit.as_deref().unwrap_or_default();
    if commit.is_empty() {
        return false;
    }
    let tag = format!(" (commit `{}`)", commit.chars().take(10).collect::<String>());
    let found = card.comments.iter().any(|c| {
        c.content.as_deref().is_some_and(|t| t.starts_with(NOTHING_TO_LAND_HEAD) && t.contains(&tag)) && c.created_at.as_deref().unwrap_or_default() >= since_review
    });
    found && merge_verdict_stands(authors, card)
}

/// The delegated sight-ok of a card in review, read from the card alone. Checks
/// red on the delivered commit deny it; checks not measured yet do not.
pub fn delegated_sight_of_card(authors: &impl CommentAuthors, card: &HoldCard) -> Result<DelegatedSightOk, MissingSight> {
    let task = &card.task;
    let delivered = commit_of(task.delivery_commit.as_deref());
    if units(&delivered) < 7 {
        return Err(MissingSight::NoDelivery);
    }
    if task.checks_state.as_deref() == Some("fail") {
        let measured = commit_of(task.checks_commit.as_deref());
        if units(&measured) < 7 || delivered.starts_with(&measured) || measured.starts_with(&delivered) {
            return Err(MissingSight::RedChecks);
        }
    }
    let delivery_authors = delivery_authors_of(authors, card);
    let ask = SightAsk { brief: &task.brief(), review_at: task.review_at.as_deref(), thread: &card.comments };
    delegated_sight_ok(authors, ask, &delivery_authors, task.preview_image.as_deref())
}

/// Writes the audit note of a delegated sight-ok.
pub type SightOkTrace<'a> = &'a (dyn Fn(&DelegatedSightOk) -> PortResult<()> + Sync);

/// The board's delegation: `enabled` is the person's switch, `trace` writes the
/// audit note on the card (its failure never blocks the land).
#[derive(Clone, Copy)]
pub struct Delegation<'a> {
    pub enabled: bool,
    pub trace: Option<SightOkTrace<'a>>,
}

/// The hold for a card in review, reading the delivered files itself. Files that
/// cannot be read count as UI until verified.
pub async fn sight_ok_hold_of(
    authors: &(impl CommentAuthors + Sync),
    card: Option<&HoldCard>,
    task_id: &str,
    delivery_files: Option<&impl DeliveryFiles>,
    approvers: &[String],
    delegation: Option<Delegation<'_>>,
) -> Option<&'static str> {
    let card = card.filter(|c| c.task.status == "review")?;
    // A person's decision already passed this gate: not asked twice.
    if card.task.land_intent.as_deref() == Some("human") {
        return None;
    }
    let files = match (card.task.delivery_commit.as_deref().filter(|c| !c.is_empty()), delivery_files) {
        (Some(commit), Some(port)) => port.files(task_id, commit).await.unwrap_or_else(|_| Some(vec!["client/src/(unverified)".into()])),
        _ => None,
    };
    let delegate = || {
        let found = delegated_sight_of_card(authors, card)?;
        if let Some(trace) = delegation.and_then(|d| d.trace) {
            let _ = trace(&found);
        }
        Ok(found)
    };
    let ask = SightAsk { brief: &card.task.brief(), review_at: card.task.review_at.as_deref(), thread: &card.comments };
    visual_ok_hold(authors, ask, files.as_deref(), approvers, delegation.is_some_and(|d| d.enabled).then_some(&delegate as _))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Agents;
    impl CommentAuthors for Agents {
        fn agent_author(&self, id: Option<&str>) -> String {
            format!("agent:{}", id.unwrap_or("unknown"))
        }
        fn canonical_agent_author(&self, author: Option<&str>) -> Option<String> {
            author.filter(|a| a.starts_with("agent:")).map(str::to_owned)
        }
        fn unnamed_agent_ids(&self) -> Vec<String> {
            Vec::new()
        }
        fn is_person_speech(&self, _: Option<&str>, author: Option<&str>, _: bool) -> bool {
            author == Some("user")
        }
    }

    /// OPENQ-16: with «No, wait» the card stays in review, and no agent may land it on that word.
    #[test]
    fn a_no_is_a_word_of_the_person_and_never_the_ok() {
        let says = |content: &str| {
            let c = VisualOkComment { author: Some("user".into()), content: Some(content.into()), created_at: Some("2026-12-31T01:00:00.000Z".into()), ..VisualOkComment::default() };
            has_sight_ok(&Agents, Some("2026-12-31T00:00:00.000Z"), &[c], &[])
        };
        assert!(!says("No, aspetta"));
        assert!(!says(" no"));
        assert!(says("Sì, unisci"));
        assert!(says("Notevole, va bene"));
    }

    /// A UI card delivered by `agent:author` and in review, with the delegation on.
    fn held(change: impl FnOnce(&mut HoldCard)) -> Option<&'static str> {
        let mut card = HoldCard {
            task: HoldTask {
                text: "New button".into(),
                assigned_topic_id: Some("author".into()),
                delivery_commit: Some("abcdef1234".into()),
                review_at: Some("2027-01-01T00:00:00.000Z".into()),
                ..HoldTask::default()
            },
            comments: Vec::new(),
        };
        change(&mut card);
        let ask = SightAsk { brief: &card.task.brief(), review_at: card.task.review_at.as_deref(), thread: &card.comments };
        visual_ok_hold(&Agents, ask, Some(&["client/src/a.tsx".into()]), &[], Some(&|| delegated_sight_of_card(&Agents, &card)))
    }

    fn says(author: &str, content: &str) -> VisualOkComment {
        VisualOkComment { author: Some(author.into()), content: Some(content.into()), created_at: Some("2027-01-01T01:00:00.000Z".into()), ..VisualOkComment::default() }
    }

    /// @covers LAND-25
    #[test]
    fn a_delegated_refusal_names_the_one_condition_missing() {
        let with = |comment: VisualOkComment| held(|card| card.comments.push(comment));
        let approved = || says("agent:reviewer", "Verdetto: unire\nProva: client/src/a.tsx:12");
        assert_eq!(with(approved()), None);

        let refused = |missing: MissingSight| Some(missing.refusal());
        assert_eq!(held(|_| {}), refused(MissingSight::NoVerdict));
        let before = VisualOkComment { created_at: Some("2026-12-31T00:00:00.000Z".into()), ..approved() };
        assert_eq!(with(before), refused(MissingSight::NoVerdict));
        for author in ["agent:author", "someone unsigned"] {
            assert_eq!(with(says(author, "Verdetto: unire\nProva: client/src/a.tsx:12")), refused(MissingSight::OwnVerdict));
        }
        assert_eq!(with(says("agent:reviewer", "Verdetto: rimandare")), refused(MissingSight::AgainstIt));
        assert_eq!(with(says("agent:reviewer", "Verdetto: unire, ma serve occhio umano")), refused(MissingSight::HumanEye));
        let red = held(|card| {
            card.comments.push(approved());
            card.task.checks_state = Some("fail".into());
        });
        assert_eq!(red, refused(MissingSight::RedChecks));
        assert_eq!(held(|card| card.task.delivery_commit = None), refused(MissingSight::NoDelivery));
        let asked = held(|card| {
            card.comments.push(approved());
            card.task.description = Some("Il colore è una scelta di prodotto".into()); // allow-italian: a brief
        });
        assert_eq!(asked, refused(MissingSight::HumanEye));
    }

    /// Card dd1cca51, refused twice with an .svg while the person was asked to press Approve.
    /// @covers LAND-25
    #[test]
    fn a_verdict_with_only_an_svg_is_told_which_proof_counts() {
        let drawn = VisualOkComment { media: Some(vec!["/m/flow.svg".into()]), ..says("agent:reviewer", "Verdetto: unire") };
        let refusal = held(|card| card.comments.push(drawn.clone())).unwrap_or_default();
        assert_eq!(refusal, MissingSight::NoProof.refusal());
        assert!([".svg", "image", "video", "file:line", "test command", "mutation"].iter().all(|word| refusal.contains(word)), "{refusal}");
        let shot = VisualOkComment { media: Some(vec!["/m/after.png".into()]), ..drawn };
        assert_eq!(held(|card| card.comments.push(shot)), None);
    }

    /// @covers LAND-25
    #[test]
    fn only_a_persons_own_eye_sends_to_a_person() {
        use MissingSight::*;
        for missing in [NoDelivery, RedChecks, NoVerdict, OwnVerdict, AgainstIt, NoProof] {
            assert!(!missing.refusal().contains("until a person"), "{missing:?}");
        }
        assert!(HumanEye.refusal().contains("until a person writes their ok"));
        // Without the delegation the sentence is the one of always.
        let ask = SightAsk { brief: "", review_at: None, thread: &[] };
        let hold = visual_ok_hold(&Agents, ask, Some(&["client/src/a.tsx".into()]), &[], None);
        assert_eq!(hold, Some("this card touches the interface or asks for a sight-ok: it stays in review until a person writes their ok on it"));
    }

    /// LAND-35: a verdict stands for the commit it was written about, not for the one delivered after it.
    #[test]
    fn a_new_commit_in_the_same_round_drops_the_verdict() {
        let said = |author: &str, content: &str| VisualOkComment {
            author: Some(author.into()),
            content: Some(content.into()),
            created_at: Some("2026-12-29T01:00:00.000Z".into()),
            ..VisualOkComment::default()
        };
        let mut card = HoldCard {
            task: HoldTask { delivery_commit: Some("abc".into()), review_at: Some("2026-12-29T00:00:00.000Z".into()), ..HoldTask::default() },
            comments: vec![said("agent:reviewer", "Verdetto: unire")],
        };
        assert!(merge_verdict_stands(&Agents, &card));
        card.comments.push(said("system", "Nuovo commit consegnato: (commit `def`)."));
        assert!(!merge_verdict_stands(&Agents, &card));
        card.comments.push(said("agent:reviewer", "Verdetto: unire"));
        assert!(merge_verdict_stands(&Agents, &card));
    }
}

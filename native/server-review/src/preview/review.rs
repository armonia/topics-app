//! The delivery of a card: its preview, the photo on the card, the visual proof.

use topics_server_core::paths;

use super::abort::AbortSignal;
use super::gates::{is_evidence_page, is_local_url, names_no_page, port_of};
use super::manager::{Owner, PreviewManager};
use super::text::head;
use super::types::{
    NoteKind, PrepareOptions, PreviewWorktree, ReviewNote, VisualProofRequest, PREVIEW_NOTE_PREFIX, PREVIEW_NOTE_SLOT,
    VISUAL_PROOF_NOTE_PREFIX, VISUAL_PROOF_NOTE_SLOT,
};
use crate::ports::preview::{HostResult, PreviewHost};

const EMPTY_APP: &str = "lo scatto mostra l'app vuota (nessun topic aperto), non il lavoro della card";

/// The visual proof of one run: asked for even when the thumbnail question is
/// settled or answered badly, because `check-design-system` reads it on its own.
struct Proof<'a, H: PreviewHost> {
    manager: &'a PreviewManager<H>,
    task_id: &'a str,
    /// `None`: nothing to prove.
    wt: Option<&'a PreviewWorktree>,
    signal: Option<&'a AbortSignal>,
}

impl<H: PreviewHost> Proof<'_, H> {
    async fn write(&self, url: Option<&str>, unavailable_reason: Option<&str>) {
        let Some(wt) = self.wt else { return };
        if self.signal.is_some_and(AbortSignal::is_aborted) {
            return;
        }
        let host = self.manager.host();
        let request = VisualProofRequest { task_id: self.task_id, wt, url, unavailable_reason };
        let written = match host.write_visual_proof(request).await {
            Ok(Some(failure)) => {
                let note = ReviewNote {
                    content: format!("{VISUAL_PROOF_NOTE_PREFIX} non scritta. {failure}."),
                    media: Vec::new(),
                    kind: NoteKind::Service,
                    replaces: VISUAL_PROOF_NOTE_SLOT,
                };
                host.add_review_note(self.task_id, note).await
            }
            Ok(None) => Ok(()),
            Err(error) => Err(error),
        };
        if let Err(error) = written {
            self.manager.log_error(&format!("[preview] writeVisualProof failed for {}", self.task_id), &error);
        }
    }
}

impl<H: PreviewHost> PreviewManager<H> {
    /// What is wrong with the page at `url` as an evidence. `None`: nothing, or it could not be read.
    async fn page_fault(&self, url: &str) -> Option<String> {
        let page = self.0.host.fetch_page(url).await.filter(|page| !is_evidence_page(page))?;
        Some(if page.status >= 400 {
            format!("ha risposto {}", page.status)
        } else {
            "mostra una pagina di placeholder (nessun contenuto del task)".into()
        })
    }

    /// We started the server behind `url`, from the command that shows example data.
    fn started(&self, task_id: &str, url: &str) -> bool {
        self.live(task_id).is_some_and(|mine| mine.process.alive() && port_of(url) == Some(mine.port))
    }

    /// Writes the proof from a preview of ours, whatever the card points at.
    async fn prove_on_our_own(&self, proof: &Proof<'_, H>) {
        // The card still gets its photo when this boot fails.
        let booted = match self.boot_preview(proof.task_id, proof.signal).await {
            Ok(boot) => boot.outcome,
            Err(error) => Err(error.to_string()),
        };
        let fault = match &booted {
            Err(reason) => Some(reason.clone()),
            Ok(url) => match self.page_fault(url).await {
                Some(why) => Some(format!("l'anteprima viva {why}")),
                None if self.0.host.empty_app_shell(url).await => Some(EMPTY_APP.into()),
                None => None,
            },
        };
        proof.write(booted.as_deref().ok().filter(|_| fault.is_none()), fault.as_deref()).await;
    }

    /// Reuses or boots the preview, points the card at it, photographs it and
    /// writes how it went. Never leaves the card on a public address when its code
    /// is not deployed there. A failure is logged, never returned.
    pub async fn prepare_for_review(&self, task_id: &str, options: PrepareOptions) {
        if let Err(error) = self.prepare(task_id, &options).await {
            self.log_error(&format!("[preview] prepareForReview failed for {task_id}"), &error);
        }
    }

    /// The project of this task announces the page to photograph.
    async fn announces_its_page(&self, task_id: &str) -> HostResult<bool> {
        let Some(wt) = self.0.host.worktree_of(task_id).await?.filter(|wt| wt.mode == "branch") else { return Ok(false) };
        let command = self.0.host.resolve_command(task_id, &wt).ok().flatten();
        Ok(command.and_then(|command| command.deep_link_file).is_some_and(|file| !file.is_empty()))
    }

    /// Whoever answers on `url` is the preview of this very task.
    async fn reusable(&self, task_id: &str, url: &str) -> HostResult<bool> {
        let mine = self.live(task_id);
        if mine.as_ref().is_some_and(|mine| mine.url == url && mine.process.alive()) {
            return Ok(true);
        }
        let Some(port) = port_of(url) else { return Ok(false) };
        let cwd = self.worktree_for(task_id).await?.map(|wt| wt.abs_path);
        let listener = match self.ownership(port, mine.and_then(|mine| mine.process.pid()), cwd.as_deref()).await {
            Owner::Own => return Ok(true),
            Owner::Foreign => "foreign",
            Owner::Unknown => "unknown",
        };
        self.log(&format!("[preview] refusing to reuse {url} for {task_id}: listener is {listener} (not this task's preview)"));
        Ok(false)
    }

    async fn note(&self, task_id: &str, content: String) -> HostResult<()> {
        let note = ReviewNote { content, media: Vec::new(), kind: NoteKind::ReviewNote, replaces: &[] };
        self.0.host.add_review_note(task_id, note).await
    }

    /// A note in the one slot of the preview.
    async fn slot_note(&self, task_id: &str, kind: NoteKind, content: String, media: Vec<String>) -> HostResult<()> {
        let content = format!("{PREVIEW_NOTE_PREFIX} {content}");
        self.0.host.add_review_note(task_id, ReviewNote { content, media, kind, replaces: PREVIEW_NOTE_SLOT }).await
    }

    /// Takes the picture off the card and writes why. `logged_as` names the caller in the log.
    async fn retire(&self, task_id: &str, reason: &str, logged_as: &str) {
        if let Err(error) = self.0.host.retire_preview(task_id, reason).await {
            self.log_error(&format!("[preview] {logged_as} failed for {task_id}"), &error);
        }
    }

    async fn prepare(&self, task_id: &str, options: &PrepareOptions) -> HostResult<()> {
        let host = &self.0.host;
        let signal = options.signal.as_ref();
        let existing = host.current_preview_image(task_id).await?;
        let keeps_own_evidence = host.holds_own_evidence(existing.as_deref(), options.explain);
        let wt = host.worktree_of(task_id).await?;
        let needs_proof = match &wt {
            Some(wt) => host.needs_visual_proof(task_id, wt).await?,
            None => false,
        };
        let mut proof = Proof { manager: self, task_id, wt: wt.as_ref().filter(|_| needs_proof), signal };
        if keeps_own_evidence && !needs_proof {
            self.log(&format!("[preview] preserving durable evidence for {task_id}; live capture not needed"));
            return Ok(());
        }

        // An address already on the card is reused only when it is our live preview,
        // or when whoever listens there runs in the worktree of the task: an old
        // address can point at a port that is now anybody's.
        let current = host.current_output_url(task_id).await?.filter(|url| !url.is_empty());
        let mut url = None;
        let mut refused_local = false;
        if let Some(current) = current.as_deref().filter(|url| is_local_url(url)) {
            if host.probe(current).await? {
                if self.announces_its_page(task_id).await? && names_no_page(current) {
                    self.log(&format!("[preview] {current} for {task_id} names no page — not reusing it, booting a fresh preview"));
                } else if self.reusable(task_id, current).await? {
                    url = Some(current.to_owned());
                } else {
                    refused_local = true;
                }
            }
        }
        // Who chose the address decides the weight of what is said about it later.
        let mut ours = false;
        let mut failure = None;
        if url.is_none() {
            let boot = self.boot_preview(task_id, signal).await?;
            if signal.is_some_and(AbortSignal::is_aborted) {
                return Ok(());
            }
            match boot.outcome {
                Ok(booted) => {
                    ours = true;
                    host.set_output_url(task_id, Some(&booted)).await?;
                    url = Some(booted);
                }
                Err(reason) => failure = Some((reason, boot.attempted)),
            }
        }

        let Some(url) = url else {
            let (reason, attempted) = failure.unwrap_or_default();
            if let Some(public) = current.as_deref().filter(|url| !is_local_url(url)) {
                host.set_output_url(task_id, None).await?;
                self.note(task_id, format!("⚠️ output_url rimosso: puntava a {public}, ma il codice di questo task non è deployato lì. Nessuna anteprima viva disponibile per questo worktree.")).await?;
            } else if let Some(foreign) = current.as_deref().filter(|_| refused_local) {
                host.set_output_url(task_id, None).await?;
                self.note(task_id, format!("⚠️ output_url rimosso: su {foreign} risponde un processo che non è l'anteprima di questo task. Nessuna anteprima viva disponibile per questo worktree.")).await?;
            } else if options.explain {
                self.note(task_id, format!("⚠️ Ricattura evidenza: nessuna anteprima possibile. Motivo: {reason}. Allega tu l'anteprima, oppure rimanda il task all'agente.")).await?;
            } else if attempted {
                // The project has a start command and it did not come up. Without one we
                // stay quiet: silence is right for a project with no interface.
                self.slot_note(task_id, NoteKind::Service, format!("non avviata. {reason}."), Vec::new()).await?;
            }
            proof.write(None, Some(&reason)).await;
            return Ok(());
        };

        // The proof is committed, and the code may be public: a server the agent
        // started can show real data, so it only feeds the photo on the card.
        if needs_proof && !ours && !self.started(task_id, &url) {
            self.prove_on_our_own(&proof).await;
            proof.wt = None;
            if signal.is_some_and(AbortSignal::is_aborted) {
                return Ok(());
            }
        }

        // The page is read before it is photographed: a false evidence is worse than none.
        if let Some(why) = self.page_fault(&url).await {
            let reason = format!("l'anteprima viva {why}");
            self.retire(task_id, &reason, "clearPreviewImage").await;
            // A server we started without a bundle is the normal state of a fresh
            // worktree; an address a person chose that stops answering is news.
            let (kind, content) = if ours {
                (NoteKind::Service, format!("non allegata. {url} {why}. Il worktree probabilmente non ha un bundle costruito (`cd client && bun run build`)."))
            } else {
                (
                    NoteKind::ReviewNote,
                    format!(
                        "⚠️ nessuna evidenza allegata. {url} {why}. Un'evidenza falsa è peggio di nessuna evidenza. \
                         Se il worktree serve un bundle, costruiscilo (`cd client && bun run build`) e allega tu l'anteprima."
                    ),
                )
            };
            self.slot_note(task_id, kind, content, Vec::new()).await?;
            proof.write(None, Some(&reason)).await;
            return Ok(());
        }

        if keeps_own_evidence {
            proof.write(Some(&url), None).await;
            self.log(&format!("[preview] preserving durable evidence for {task_id}; proof captured separately"));
            return self
                .slot_note(task_id, NoteKind::ReviewNote, format!("viva su {url}, ma la card ha già un'evidenza propria: non la sostituisco."), Vec::new())
                .await;
        }

        let out_path = paths::text(&paths::join(self.0.media_dir.as_ref(), &format!("{}.png", head(task_id, 8))));
        if !self.capture(&url, &out_path, task_id).await {
            let why = host.screenshot_failure().filter(|why| !why.is_empty()).map(|why| format!(". Motivo: {why}")).unwrap_or_default();
            return self.slot_note(task_id, NoteKind::ReviewNote, format!("viva su {url}, screenshot non catturato{why}."), Vec::new()).await;
        }
        // The gate above reads what the server sends, this one what the browser drew.
        if host.blank_shot(&out_path)? {
            self.log(&format!("[preview] screenshot vuoto per {task_id}: non lo allego"));
            let reason = "lo scatto e' una pagina bianca, non il lavoro della card";
            self.retire(task_id, reason, "retirePreview (pagina bianca)").await;
            let content = format!("ritirata. {url} ha risposto e la foto e' venuta, ma e' una pagina bianca: un'evidenza falsa e' peggio di nessuna evidenza.");
            self.slot_note(task_id, NoteKind::Service, content, Vec::new()).await?;
            proof.write(None, Some(reason)).await;
            return Ok(());
        }
        if host.empty_app_shell(&url).await {
            self.log(&format!("[preview] app vuota (nessun topic) per {task_id}: non la allego"));
            self.retire(task_id, EMPTY_APP, "retirePreview (app vuota)").await;
            let content = format!("ritirata. {url} ha risposto e la foto e' venuta, ma mostra la schermata vuota dell'app: un'evidenza falsa e' peggio di nessuna evidenza.");
            self.slot_note(task_id, NoteKind::Service, content, Vec::new()).await?;
            proof.write(None, Some(EMPTY_APP)).await;
            return Ok(());
        }
        proof.write(Some(&url), None).await;
        if let Err(error) = host.set_preview_image(task_id, &out_path).await {
            self.log_error(&format!("[preview] setPreviewImage failed for {task_id}"), &error);
        }
        self.slot_note(task_id, NoteKind::ReviewNote, format!("viva e pronta su {url}"), vec![out_path]).await
    }
}

//! `native/server-landing` in the server without Bun. Nothing to wire yet: the
//! crate is a skeleton, so no service, no route and no timer comes from here.
//!
//! What the crate has: in `api`, the types of a land (`LandingTicket`,
//! `LandingPhase`, `LandOutcome`, `LandingState`, `CommitStatus`) and three pure
//! functions (`classify_landing`, `same_commit`, `touches_server`); in `ports`,
//! the `Runner` of programs; in `testing`, `LocalRunner`. The modules
//! `auto_merge`, `flow`, `github`, `history` and `records` are empty. Its work is
//! being translated on `topics/serene-library`.
//!
//! What is missing, by what asks for it:
//! - the land of a card (`server/routes/tasks-land*.ts`, `task-automerge*.ts`,
//!   `land-*.ts`, `landing-queue.ts`): `enqueueLand`, `whenLanded`, `landStatus`,
//!   `autoLander.tryLand`, `setLandIntent`, `markLandPending`,
//!   `landedByPullRequest`. The routes `POST|GET
//!   /api/boards/:projectId/tasks/:taskId/land` are in `server-tasks-api`, which
//!   needs these;
//! - the delivery (`task-delivery-capture.ts`, `delivery-branch-ref.ts`,
//!   `landing-files.ts`, `node-delivery-*.ts`, `delivery-sheet.ts`):
//!   `captureDelivery`, `resolveDeliveryBranch`, `landingFiles`, the node meter,
//!   the sheet renderer;
//! - the landing path (`landing-path.ts`): `record` and `stalled`;
//! - GitHub (`land-via-pull-request.ts`, `merge-queue*.ts`, `merge-group*`);
//! - the history (`landing-audit*.ts`, `delivery-backfill.ts`, `merged-pr-*.ts`);
//! - the timers of `server/boot/delivery-audit.ts`: worktree GC, landing audit
//!   (180 s, then periodic), merged pull requests closing their cards (300 s,
//!   10 min), production checkout check (540 s, 10 min), unpushed lands (240 s,
//!   10 min); and the auto-land sweep of `server/boot/tasks-router.ts` (90 s,
//!   10 min). All of these but the landing audit are off with `TOPICS_QUIET=1`.
//!
//! `server/boot/preview-delivery.ts` is listed under this crate too. Its preview
//! half is wired in `review.rs`; auto-merge, delivery references and the node
//! prover are not.

use std::sync::Arc;

use axum::Router;
use topics_server_core::Ctx;

use crate::App;

pub fn install(_app: &Arc<App>) {}

pub fn router(_app: &Arc<App>) -> Router<Ctx> {
    Router::new()
}

pub fn start(_app: &Arc<App>) {
    static SAID: std::sync::Once = std::sync::Once::new();
    SAID.call_once(|| eprintln!("[landing] not armed: the auto-land sweep, the delivery audit and their timers (server-landing is not translated yet)"));
}

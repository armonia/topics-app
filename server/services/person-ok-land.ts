/**
 * What follows a person's ok on a card in review: the land, by the same road as the land button.
 * Shared by the board's comments route (a plain yes written on the card) and by a person's answer
 * in a chat that names the card (lib/chat-card-approval.ts, card 0f97cbaa).
 */
import { isLandedWork } from "../../shared/board";
import { resolveTaskIdRef } from "../lib/task-id-prefix";
import { PERSON_SIGNER } from "../lib/request-signer";
import { gateThenLoadBeforeLand } from "./land-gate";
import type { ApprovableCard, ApprovableCardsFor, ApproveCardAsPerson } from "../lib/chat-card-approval";
import type { LandingTicket } from "./landing-queue";
import type { TaskService } from "./tasks";
import type { AppContext } from "../types";

interface PersonOkLandDeps {
  db: AppContext["db"];
  svc: TaskService;
  checksRedGate: (projectId: string, taskId: string, force: unknown) => Response | null | Promise<Response | null>;
  json: AppContext["json"];
  enqueueLand: (projectId: string, taskId: string) => LandingTicket;
  broadcastToAll: AppContext["broadcastToAll"];
  /**
   * The board a chat works on (`resolveSession` in tasks-guards.ts), or null when it has none of
   * its own (the global coordinator, an unknown key): then no card is approvable from it.
   */
  boardOfSession?: (sessionKey: string) => string | null;
}

export function createPersonOkLand({ db, svc, checksRedGate, json, enqueueLand, broadcastToAll, boardOfSession }: PersonOkLandDeps) {
  /** The full id an option means: a chat names a card by the 8 characters its list prints. */
  const cardId = (ref: string, board: string | null): string => {
    const hit = resolveTaskIdRef(db, ref, board ?? undefined);
    return "id" in hit ? hit.id : ref;
  };

  /**
   * ONE check for the panel and for the answer (card be52a064): what the person sees named under
   * the option before the click is exactly what the click can approve. A card of another board is
   * refused without its title, so an option cannot be used to read cards across boards.
   */
  const approvableCard = (sessionKey: string, taskId: string): ApprovableCard => {
    const board = boardOfSession?.(sessionKey) ?? null;
    const card = svc.get(cardId(taskId, board))?.task;
    if (!card) return { taskId, verdict: "not_found" };
    if (!board || card.projectId !== board) return { taskId, verdict: "other_project" };
    if (card.status !== "review" || card.parentTaskId || isLandedWork(card) || card.archived) return { taskId, verdict: "not_in_review", title: card.text };
    return { taskId, verdict: "approvable", title: card.text };
  };
  const approvableCards: ApprovableCardsFor = (sessionKey, taskIds) => taskIds.map((id) => approvableCard(sessionKey, id));

  /**
   * The card stays in review and the land closes it; a hold (red checks, a conflict) leaves a
   * line on the card instead.
   */
  const landAfterPersonOk = async (projectId: string, taskId: string, origin: "interface" | "api"): Promise<{ landing?: LandingTicket; held?: string }> => {
    const gated = await gateThenLoadBeforeLand({ svc, checksRedGate, json }, projectId, taskId, undefined);
    if ("response" in gated) {
      let why = "";
      try { why = String(((await gated.response.clone().json()) as { error?: unknown })?.error ?? ""); } catch { /* the reason is optional */ }
      try {
        svc.addComment({
          taskId, author: "system", kind: "service", projectId, origin,
          content: `Ok a vista registrato: la card resta in review, ma il land è fermo${why ? `: ${why}` : "."}`, // allow-italian: line shown on the board
        });
      } catch { /* the line is an explanation: it never fails the saved comment */ }
      const held = svc.get(taskId, { projectId })?.task;
      if (held) broadcastToAll({ type: "task:updated", projectId, task: held });
      return { held: why || "the land is held" };
    }
    const ticket = enqueueLand(projectId, taskId);
    const queued = svc.get(taskId, { projectId })?.task ?? gated.task;
    broadcastToAll({ type: "task:updated", projectId, task: queued });
    return { landing: ticket };
  };

  /** The caller has already established that a PERSON answered; this writes the ok in their name and lands. */
  const approveCardAsPerson: ApproveCardAsPerson = async ({ taskId, content, sessionKey }) => {
    const check = approvableCard(sessionKey, taskId);
    if (check.verdict !== "approvable") return { taskId, outcome: check.verdict };
    const card = svc.get(cardId(taskId, boardOfSession?.(sessionKey) ?? null))!.task;
    svc.addComment({ taskId: card.id, author: PERSON_SIGNER, content, projectId: card.projectId, origin: "interface" });
    const written = svc.get(card.id, { projectId: card.projectId })?.task;
    if (written) broadcastToAll({ type: "task:updated", projectId: card.projectId, task: written });
    const landed = await landAfterPersonOk(card.projectId, card.id, "interface");
    return landed.landing ? { taskId, outcome: "landing" } : { taskId, outcome: "held", reason: landed.held };
  };

  return { landAfterPersonOk, approveCardAsPerson, approvableCards };
}

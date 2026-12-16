/**
 * What follows a person's ok on a card in review: the land, by the same road as the land button.
 * Shared by the board's comments route (a plain yes written on the card) and by a person's answer
 * in a chat that names the card (lib/chat-card-approval.ts, card 0f97cbaa).
 */
import { isLandedWork } from "../../shared/board";
import { PERSON_SIGNER } from "../lib/request-signer";
import { gateThenLoadBeforeLand } from "./land-gate";
import type { ApproveCardAsPerson } from "../lib/chat-card-approval";
import type { LandingTicket } from "./landing-queue";
import type { TaskService } from "./tasks";
import type { AppContext } from "../types";

interface PersonOkLandDeps {
  svc: TaskService;
  checksRedGate: (projectId: string, taskId: string, force: unknown) => Response | null | Promise<Response | null>;
  json: AppContext["json"];
  enqueueLand: (projectId: string, taskId: string) => LandingTicket;
  broadcastToAll: AppContext["broadcastToAll"];
}

export function createPersonOkLand({ svc, checksRedGate, json, enqueueLand, broadcastToAll }: PersonOkLandDeps) {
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
  const approveCardAsPerson: ApproveCardAsPerson = async ({ taskId, content }) => {
    const card = svc.get(taskId)?.task;
    if (!card) return { taskId, outcome: "not_found" };
    if (card.status !== "review" || card.parentTaskId || isLandedWork(card) || card.archived) return { taskId, outcome: "not_in_review" };
    svc.addComment({ taskId, author: PERSON_SIGNER, content, projectId: card.projectId, origin: "interface" });
    const written = svc.get(taskId, { projectId: card.projectId })?.task;
    if (written) broadcastToAll({ type: "task:updated", projectId: card.projectId, task: written });
    const landed = await landAfterPersonOk(card.projectId, taskId, "interface");
    return landed.landing ? { taskId, outcome: "landing" } : { taskId, outcome: "held", reason: landed.held };
  };

  return { landAfterPersonOk, approveCardAsPerson };
}

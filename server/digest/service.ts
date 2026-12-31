/**
 * THE DECISION DIGEST, put together: items, render, send, state, reply.
 *
 * Every outside thing comes in as a dependency, so the route test builds it on
 * a real task router and a temporary state file. The boot hands in the app's
 * needs-you list, the scheduled jobs, the delivery adapter and the board route.
 */
import { pendingQuestionComment, parseQuestionBlock, type PendingQuestionComment } from "../../shared/board-questions";
import type { NeedsYouRow } from "../../shared/needs-you";
import { internalRequest } from "../lib/abort-cause";
import type { DeliveryState } from "../schedule/deliver/registry";
import type { SendRequest } from "../schedule/deliver/send";
import type { DeliverySettings } from "../../server/schedule/deliver/settings";
import type { RouteHandler } from "../types";
import { applyReply, type ApplyResult, type CardCommentResult } from "./apply";
import { collectDigestItems, type CardDetail, type DigestItem, type JobSummary } from "./items";
import { renderDigest } from "./render";
import { dueNow } from "./schedule";
import { readDigestState, writeDigestState } from "./state";

export interface DigestServiceDeps {
  settings: () => DeliverySettings;
  rows: () => NeedsYouRow[];
  cardOf: (taskId: string) => CardDetail | null;
  jobs: () => JobSummary[];
  stateFile: string;
  send: (request: SendRequest) => Promise<DeliveryState>;
  postCardComment: (projectId: string, taskId: string, body: { content: string; answerTo?: string }) => Promise<CardCommentResult>;
  now?: () => Date;
}

export interface DigestSendResult { state: DeliveryState | "not_configured" | "nothing"; text: string }

/** A reply counts only this long after the digest went out: a later «ok» is meant for someone else. */
export const REPLY_WINDOW_MS = 3 * 60 * 60 * 1000;

const DEFAULT_LIMITS = { maxDecisions: 5, maxLines: 28 };

export function createDigestService(deps: DigestServiceDeps) {
  const now = deps.now ?? (() => new Date());
  const items = (): DigestItem[] => collectDigestItems({ rows: deps.rows(), cardOf: deps.cardOf, jobs: deps.jobs() });
  const tzOf = (s: DeliverySettings) => s.digest?.tz ?? s.quietHours?.tz ?? null;

  function render(list: DigestItem[]) {
    const s = deps.settings();
    const limits = s.digest ?? DEFAULT_LIMITS;
    return renderDigest(list, { now: now(), tz: tzOf(s), maxDecisions: limits.maxDecisions, maxLines: limits.maxLines, previous: readDigestState(deps.stateFile) });
  }

  /** Sends one digest under `key` (the delivery register sends a key once) and keeps what it numbered. */
  async function send(key: string, list: DigestItem[]): Promise<DigestSendResult> {
    const s = deps.settings();
    if (!list.length) return { state: "nothing", text: "" };
    const rendered = render(list);
    if (!s.adapter || !s.owner) return { state: "not_configured", text: rendered.text };
    const state = await deps.send({ key, kind: "digest", text: rendered.text, values: { ...s.owner, title: "Digest", jobId: "", runId: "" } });
    // `unknown` may have gone out: its numbers are kept, since a reply may already name them.
    if (state === "delivered" || state === "unknown") {
      writeDigestState(deps.stateFile, { at: now().toISOString(), day: rendered.day, map: rendered.map, text: rendered.text });
    }
    return { state, text: rendered.text };
  }

  return {
    items,
    preview(): { text: string; items: DigestItem[] } {
      const list = items();
      return { text: render(list).text, items: list };
    },
    reply(text: string): Promise<ApplyResult> {
      const sent = readDigestState(deps.stateFile);
      const fresh = sent && now().getTime() - new Date(sent.at).getTime() <= REPLY_WINDOW_MS ? sent : null;
      return applyReply(text, fresh, { current: items, postCardComment: deps.postCardComment });
    },
    sendNow(): Promise<DigestSendResult> {
      return send(`digest:manual:${now().toISOString()}`, items());
    },
    /** One beat of the boot timer: sends when the configured hours say so, else does nothing. */
    async tick(): Promise<DigestSendResult | null> {
      const s = deps.settings();
      if (!s.digest) return null;
      const list = items();
      const due = dueNow(now(), tzOf(s), s.digest.hours, s.quietHours, readDigestState(deps.stateFile), list);
      return due ? send(`digest:${due.slot}`, list) : null;
    },
  };
}

export type DigestService = ReturnType<typeof createDigestService>;

/** A card's open question as the board's buttons see it, with the id `answerTo` names. */
export function cardQuestionOf(comments: ReadonlyArray<PendingQuestionComment & { id?: string }> | null | undefined): CardDetail["question"] {
  const row = pendingQuestionComment(comments);
  const parsed = row ? parseQuestionBlock(row.content ?? "") : null;
  return row && parsed ? { text: parsed.question, options: parsed.options, askId: row.id ?? null } : null;
}

/** Posts on the board's comment route in process: the same handler the quick-reply button reaches. */
export function boardCommentPoster(tasksRouter: RouteHandler): DigestServiceDeps["postCardComment"] {
  return async (projectId, taskId, body) => {
    const url = new URL(`http://localhost/api/boards/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(taskId)}/comments`);
    // Attilio's own reply from the digest: a person's word, like the quick-reply button (LAND-16 reads `api` as automation).
    const req = internalRequest(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Topics-Action-Origin": "interface" }, body: JSON.stringify(body) });
    const res = await tasksRouter(req, url, url.pathname, "POST");
    if (!res) return { ok: false, status: 404, error: "no route" };
    const payload = (await res.json().catch(() => ({}))) as { delivery?: string; error?: string };
    return { ok: res.ok, status: res.status, delivery: payload.delivery, error: payload.error };
  };
}

/**
 * `/api/mail-rules`: the rules of the mailboxes and the history of what they did (rule P9).
 *
 *   GET    /api/mail-rules                 the rules in order, per mailbox, and the mailboxes that can have them
 *   POST   /api/mail-rules                 create (refused with the reason when the rule could not run)
 *   PATCH  /api/mail-rules/:id             change a rule; `{ position }` moves it in the order
 *   DELETE /api/mail-rules/:id
 *   GET    /api/mail-rules/actions[?limit=] the history of the actions, the newest first
 *
 * Guests never get here: `isGuestAllowedPath` is an allowlist and this path is not in it.
 */
import type { Database } from "bun:sqlite";
import { currentMailboxes } from "../mail/inbox/wiring";
import { actionHistory, createRule, listRules, moveRule, removeRule, updateRule } from "../mail/rules/store";
import { RuleRefused } from "../mail/rules/types";
import type { AppContext, RouteHandler } from "../types";

export function createMailRulesRouter(ctx: AppContext, db: Database): RouteHandler {
  const { json } = ctx;
  const body = async (req: Request): Promise<Record<string, unknown>> => {
    try {
      const parsed = await req.json();
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
  };
  const boxes = () => currentMailboxes().filter((box) => box.rulesEnabled).map((box) => ({
    name: box.name, canDraft: !!box.adapter?.canDraft, hasModel: !!box.classifier,
  }));

  return async function mailRulesRouter(req, url, pathname, method) {
    if (pathname !== "/api/mail-rules" && !pathname.startsWith("/api/mail-rules/")) return null;
    const parts = pathname.slice("/api/mail-rules".length).split("/").filter(Boolean);
    try {
      if (parts.length === 0) {
        if (method === "GET") return json({ rules: listRules(db), mailboxes: boxes() });
        if (method === "POST") return json(createRule(db, crypto.randomUUID(), await body(req), currentMailboxes(), new Date()), 201);
        return null;
      }
      if (parts[0] === "actions" && parts.length === 1 && method === "GET") {
        return json({ actions: actionHistory(db, Number(url.searchParams.get("limit")) || 100) });
      }
      const id = decodeURIComponent(parts[0]!);
      if (parts.length === 1 && method === "PATCH") {
        const input = await body(req);
        if (typeof input.position === "number") {
          if (!moveRule(db, id, input.position)) return json({ error: "not_found" }, 404);
          return json({ rules: listRules(db) });
        }
        const rule = updateRule(db, id, input, currentMailboxes());
        return rule ? json(rule) : json({ error: "not_found" }, 404);
      }
      if (parts.length === 1 && method === "DELETE") return removeRule(db, id) ? json({ ok: true }) : json({ error: "not_found" }, 404);
      return null;
    } catch (error) {
      if (error instanceof RuleRefused) return json({ error: "refused", message: error.message }, 400);
      throw error;
    }
  };
}

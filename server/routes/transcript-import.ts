import type { AppContext, RouteHandler } from "../types";
import { readTranscript } from "../lib/transcript-import-run";

/**
 * POST /api/transcripts/import { provider, path, sessionKey? }: reads a CLI's
 * transcript with that provider's importer and writes it to the `messages`
 * table, replacing what that session key held. The key is an `external:` one or an existing chat's. Lets a measurement read any
 * provider's chat from the DB. Returns the key and the row count.
 */
export function createTranscriptImportRouter(ctx: AppContext, deps: { home?: string } = {}): RouteHandler {
  const { json, readJSON, saveLocalMessages } = ctx;
  return async function transcriptImportRouter(req, _url, pathname, method) {
    if (pathname !== "/api/transcripts/import" || method !== "POST") return null;
    const body = await readJSON(req);
    const out = readTranscript(String(body?.provider ?? ""), String(body?.path ?? ""), body?.sessionKey ? String(body.sessionKey) : undefined, deps.home);
    if ("error" in out) return json({ error: out.error }, out.status);
    // The write replaces what the key held: a chat key that names no chat would leave orphan rows.
    if (!out.sessionKey.startsWith("external:") && !ctx.getTopicBySessionKey(out.sessionKey)) {
      return json({ error: "no chat has this session key" }, 404);
    }
    saveLocalMessages(out.sessionKey, out.messages);
    return json({ sessionKey: out.sessionKey, imported: out.messages.length }, 200);
  };
}

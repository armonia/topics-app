import type { AppContext, RouteHandler, Topic } from "../types";
import type { AIProvider } from "../providers";
import { isGlobalOrchestratorTopic } from "../services/global-orchestrator-session";
import { chatNamePrompt, isLongTalk, readChatName } from "../services/chat-name";
import { chatNameDue } from "../../shared/chat-name";

export interface AutoNameDeps {
  resolveProvider: (topic?: Topic | null) => AIProvider;
  detectProjectPathFromMessages: (messages: { role: string; content: string }[]) => string | null;
  /** The one binding gateway: nobody signs this bind, so it never loosens the chat. */
  bindTopicToProject: (topicId: string, targetDir: string) => boolean;
}

/**
 * Topic auto-naming (POST /api/topics/:id/auto-name): detect a project path from
 * recent messages, then name the chat in the background (`shared/chat-name.ts` says when).
 * Split out of the topics.ts god-file. It needs two of that router's closure
 * helpers (resolveProvider, detectProjectPathFromMessages) injected, so it stays
 * a sub-router instantiated INSIDE createTopicsRouter (not registered top-level) —
 * the helpers close over the chat router's scope and are passed unchanged.
 */
export function createAutoNameRouter(ctx: AppContext, deps: AutoNameDeps): RouteHandler {
  const { json, getTopicById, loadLocalMessages, saveSingleTopic, broadcastToAll, slugify, matchRoute } = ctx;
  const { resolveProvider, detectProjectPathFromMessages, bindTopicToProject } = deps;

  // Every open window asks at the end of the same turn: one call is enough.
  const naming = new Set<string>();

  async function nameChat(topic: Topic, messages: { role: string; content: string }[]): Promise<void> {
    const round = topic.nameRounds ?? 0;
    try {
      const prompt = chatNamePrompt(messages, round > 0 ? topic.name : undefined);
      const result = await resolveProvider(topic).complete([{ role: "user", content: prompt }], { purpose: "chat-name" });
      const name = readChatName(result.content || "");
      // The first round without a name is asked again another time; the second is the last look, whatever it says.
      if (!name && round === 0) { console.log("[AutoName] no usable name:", (result.content || "").slice(0, 100)); return; }
      // Read again right before writing: in the seconds of the call the person
      // may have named it, and their name wins.
      const fresh = getTopicById(topic.id);
      if (!fresh || fresh.nameSource !== "auto" || (fresh.nameRounds ?? 0) !== round) return;
      // Named from the whole of a long talk, there is no second look to take.
      fresh.nameRounds = isLongTalk(messages) ? 2 : round + 1;
      if (name) { fresh.name = name; fresh.slug = slugify(name); }
      saveSingleTopic(fresh);
      broadcastToAll({ type: "topic:updated", topic: fresh });
    } catch (err) { console.warn("[AutoName] AI call failed:", err); }
  }

  return async function autoNameRouter(_req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {
    const params = matchRoute(pathname, "/api/topics/:id/auto-name");
    if (params && method === "POST") {
      const topic = getTopicById(params.id);
      if (!topic) return json({ error: "not found" }, 404);
      // The coordinator has a server-owned durable identity.  Auto-naming
      // would use the generic one-shot provider path, so it must neither infer
      // a project nor resolve a mutable/default provider for this Topic.
      if (isGlobalOrchestratorTopic(ctx.db, topic.id)) {
        return json({ title: topic.name, icon: topic.icon, suggestedProject: null });
      }
      const localMsgs = loadLocalMessages(topic.sessionKey);
      if (localMsgs.length < 2) return json({ error: "Not enough messages yet" }, 400);

      // Detect project path from messages
      let suggestedProject: string | null = null;
      const detectedPath = detectProjectPathFromMessages(localMsgs);
      // Auto-naming is allowed—the Topic is still ordinary—but automatic
      // project inference would turn the registry-backed global session into
      // an ordinary project-scoped task authority. Keep its board role
      // unbound, independent of messages that mention a project path.
      if (detectedPath && !topic.projectPath) suggestedProject = detectedPath;

      if (suggestedProject) {
        // Re-read inside the conditional so two concurrent autoname runs
        // don't both decide they need to write — whichever lands first
        // sets projectPath, the loser sees the field already populated.
        const freshTopic = getTopicById(params.id);
        if (freshTopic && !freshTopic.projectPath && !isGlobalOrchestratorTopic(ctx.db, freshTopic.id)) {
          bindTopicToProject(freshTopic.id, suggestedProject);
        }
      }

      // In the background: the window that asked has its project already.
      if (chatNameDue(topic, localMsgs) && !naming.has(topic.id)) {
        naming.add(topic.id);
        void nameChat(topic, localMsgs).finally(() => naming.delete(topic.id));
      }

      return json({ title: topic.name, icon: topic.icon, suggestedProject });
    }

    return null;
  };
}

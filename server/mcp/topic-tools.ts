/** Topic and project navigation tools: move, switch, new topic, projects, resolve_tab. */
import { httpJson } from "../../scripts/lib/topics-http";
import type { ParsedArgs } from "../../scripts/lib/topics-http";

export async function callMoveToProject(
  args: ParsedArgs,
  toolArgs: { project_path?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.project_path !== "string" || !toolArgs.project_path) {
    throw new Error("move_session_to_project: 'project_path' (string) is required");
  }
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/move-to-project`;
  const body = await httpJson<{ ok?: boolean; paneId?: string; projectPath?: string }>(
    args, "POST", path, { projectPath: toolArgs.project_path }, fetchImpl,
  );
  return `moved ${body?.paneId ?? "tab"} into project ${body?.projectPath ?? toolArgs.project_path} (de-duplicated)`;
}

// --- Topic / project control bridge ----------------------------------------
export async function callSwitchTopic(
  args: ParsedArgs,
  toolArgs: { topic_id?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.topic_id !== "string" || !toolArgs.topic_id) {
    throw new Error("switch_topic: 'topic_id' (string) is required");
  }
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/switch-topic`;
  const body = await httpJson<{ toTopicId?: string }>(args, "POST", path, { topicId: toolArgs.topic_id }, fetchImpl);
  return `switched to topic ${body?.toTopicId ?? toolArgs.topic_id}`;
}

export async function callNewTopic(
  args: ParsedArgs,
  toolArgs: { title?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.title !== "string" || !toolArgs.title) {
    throw new Error("new_topic: 'title' (string) is required");
  }
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/new-topic`;
  const body = await httpJson<{ topicId?: string }>(args, "POST", path, { title: toolArgs.title }, fetchImpl);
  return `created + switched to new topic "${toolArgs.title}" (id=${body?.topicId ?? "?"})`;
}

export async function callCreateProject(
  args: ParsedArgs,
  toolArgs: { name?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.name !== "string" || !toolArgs.name) {
    throw new Error("create_project: 'name' (string) is required");
  }
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/create-project`;
  const body = await httpJson<{ projectPath?: string }>(args, "POST", path, { name: toolArgs.name }, fetchImpl);
  return `created + opened project at ${body?.projectPath ?? toolArgs.name}`;
}

export async function callOpenProject(
  args: ParsedArgs,
  toolArgs: { ref?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.ref !== "string" || !toolArgs.ref) {
    throw new Error("open_project: 'ref' (string) is required");
  }
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/open-project`;
  const body = await httpJson<{ projectPath?: string }>(args, "POST", path, { ref: toolArgs.ref }, fetchImpl);
  return `opened project at ${body?.projectPath ?? toolArgs.ref}`;
}

/**
 * Il sottoinsieme di `ResolvedTab` (server/lib/tab-resolver.ts) su cui questo
 * handler fa una guardia. Il corpo viene poi rigirato al modello tale e quale,
 * quindi non serve ricopiare qui l'intero tipo — e non lo si importa per la
 * stessa ragione delle altre righe qui sopra: questo processo vive dall'altra
 * parte di un confine di fiducia, senza un tsc che leghi le due parti.
 */
interface ResolveTabResp { kind?: unknown; state?: unknown }

/**
 * `GET /api/tabs/resolve` — da un permalink incollato dall'umano a «di quale tab
 * si parla e come se ne legge il contenuto». Un `ref` per chiamata, come la
 * rotta: l'alternativa (elencare tutte le tab) riverserebbe nel contesto url,
 * titoli e cwd di ogni finestra aperta.
 *
 * Un ref che la grammatica non riconosce è un 400 della rotta, che `httpJson`
 * trasforma in throw → il modello lo vede come tool error con il messaggio del
 * server («ref is not a tab permalink»), che è esattamente l'informazione utile.
 */
export async function callResolveTab(
  args: ParsedArgs,
  toolArgs: { ref?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.ref !== "string" || !toolArgs.ref.trim()) {
    throw new Error("resolve_tab: 'ref' (string) is required");
  }
  const path = `/api/tabs/resolve?ref=${encodeURIComponent(toolArgs.ref.trim())}`;
  const body = await httpJson<ResolveTabResp>(args, "GET", path, undefined, fetchImpl);
  if (!body || typeof body.kind !== "string") {
    throw new Error("resolve_tab: server did not return a resolved tab");
  }
  return JSON.stringify(body, null, 2);
}

interface MoveChatResp { topic?: { id?: string; name?: string; projectPath?: string }; undo?: { parent?: string | null; projectPath?: string | null }; changed?: boolean }

/**
 * `move_chat` (card 43ff321b): place a chat under another chat (its parent then
 * hears every turn it ends, like a spawned child's), into another project, or
 * back on its own. `:sessionKey` is this session: the server allows a chat that
 * is not this session's own only with a person's permission (403 otherwise).
 */
export async function callMoveChat(
  args: ParsedArgs,
  toolArgs: { topic_id?: unknown; under?: unknown; project_path?: unknown; detach?: unknown },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof toolArgs?.topic_id !== "string" || !toolArgs.topic_id) {
    throw new Error("move_chat: 'topic_id' (string) is required");
  }
  const payload: Record<string, unknown> = { topicId: toolArgs.topic_id };
  const wantsDetach = toolArgs.detach === true;
  if (typeof toolArgs.under === "string" && toolArgs.under) payload.parent = toolArgs.under === "self" ? args.sessionKey : toolArgs.under;
  if (typeof toolArgs.project_path === "string" && toolArgs.project_path) payload.projectPath = toolArgs.project_path;
  if (wantsDetach) payload.parent = null;
  if (wantsDetach && typeof toolArgs.under === "string" && toolArgs.under) throw new Error("move_chat: pass either 'under' or 'detach', not both");
  if (!("parent" in payload) && !("projectPath" in payload)) {
    throw new Error("move_chat: say where: 'under' (a chat's topic id or session key, or \"self\"), 'project_path', or detach:true");
  }
  const path = `/api/sessions/${encodeURIComponent(args.sessionKey)}/move-chat`;
  const body = await httpJson<MoveChatResp>(args, "POST", path, payload, fetchImpl);
  const name = body?.topic?.name ?? toolArgs.topic_id;
  if (body?.changed === false) return `"${name}" is already there: nothing moved`;
  const where = wantsDetach
    ? "it stands on its own again"
    : typeof payload.parent === "string"
      ? `it is now under ${payload.parent === args.sessionKey ? "this chat: its results wake this chat when its turns end, and you write to it with send_to_agent(agent_id=\"" + (body?.topic?.id ?? toolArgs.topic_id) + "\")" : String(payload.parent)}`
      : `it is now in project ${body?.topic?.projectPath ?? payload.projectPath}`;
  return `moved "${name}": ${where}. To undo: ${undoHint(toolArgs.topic_id, body?.undo ?? {})}`;
}

/** The undo the server answered, said in this tool's own arguments. */
function undoHint(topicId: string, undo: { parent?: string | null; projectPath?: string | null }): string {
  const args: Record<string, unknown> = { topic_id: topicId };
  if (undo.parent === null) args.detach = true;
  else if (typeof undo.parent === "string") args.under = undo.parent;
  if (typeof undo.projectPath === "string") args.project_path = undo.projectPath;
  if (undo.projectPath === null) return `move it out of the project from the chat's menu (a project cannot be removed with this tool); ${JSON.stringify(args)}`;
  return `move_chat(${JSON.stringify(args)})`;
}

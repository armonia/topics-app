/**
 * `/api/project-links`: scheduled jobs and channels that have no project yet.
 *
 *   GET   the subjects, each with the project its name or folder says (never applied)
 *   POST  { link?, refuse?, undo?, reconsider? }: the person's answers; what is gone or already placed comes back in `skipped`
 *
 * The answers are meant for the person: a request with an agent's credential, or without the interface's mark, gets
 * 403. That is not a proof (an agent can also place a job with `PATCH /api/scheduled-jobs/:id`, a channel with
 * `PATCH /api/projects/:id`): accepted, a placement can be undone. Guests never get here (`isGuestAllowedPath` is an allowlist), and a
 * project the asker cannot see is neither offered nor accepted.
 */
import type { AppContext, RouteHandler, Project } from "../types";
import type { createJobsService } from "../schedule/jobs-service";
import type { ProjectLinkRef, ProjectLinksOutcome, ProjectLinksView } from "../../shared/project-links";
import { readAgents, registryHome } from "../agents/registry";
import { readJsonObject } from "../lib/json-body";
import { resolveRequestSigner } from "../lib/request-signer";
import { osservatoreDaDispositivo, vedeProgetto, visibilitaDi } from "../lib/project-visibility";
import { channelsDbPath } from "../services/channels-db-path";
import { createProjectLinks, readGroupChats, type GroupChat } from "../services/project-links";

const CACHE_MS = 60_000;
const MAX_REFS = 1000;

function refsOf(value: unknown): ProjectLinkRef[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_REFS) return null;
  const refs = value as Array<Partial<ProjectLinkRef> | null>;
  const valid = refs.every((ref) => (ref?.kind === "job" || ref?.kind === "channel") && typeof ref.id === "string" && !!ref.id && typeof ref.projectId === "string" && !!ref.projectId);
  return valid ? refs.map((ref) => ({ kind: ref!.kind!, id: ref!.id!, projectId: ref!.projectId! })) : null;
}

export function createProjectLinksRouter(ctx: AppContext, jobs: ReturnType<typeof createJobsService>, sources: { channelsPath: () => string; agentNames: () => string[] } = {
  channelsPath: () => channelsDbPath(), agentNames: () => readAgents(registryHome()).map((agent) => agent.name),
}): RouteHandler {
  const { json, projectStore } = ctx;
  let chats: { at: number; path: string; list: GroupChat[] } | null = null;
  const links = createProjectLinks({
    db: ctx.db, store: projectStore, jobs,
    groupChats: () => {
      const path = sources.channelsPath();
      // An empty list is not kept: a service connected a moment ago shows up at once.
      if (!chats?.list.length || chats.path !== path || Date.now() - chats.at > CACHE_MS) chats = { at: Date.now(), path, list: readGroupChats(path) };
      return chats.list;
    },
    whoNames: () => {
      const people = (ctx.db.query("SELECT display_name AS name FROM people WHERE revoked_at IS NULL").all() as Array<{ name: string | null }>).map((row) => row.name ?? "");
      return [...sources.agentNames(), ...people, ...people.map((name) => name.split(" ")[0]!)];
    },
  });

  return async function projectLinksRouter(req, _url, pathname, method) {
    if (pathname !== "/api/project-links") return null;
    const asker = osservatoreDaDispositivo(ctx.db as never, ctx.requestIdentity?.(req)?.deviceId ?? null);
    const projects = projectStore.list().filter((project) => vedeProgetto(asker, visibilitaDi(project)));
    if (method === "GET") {
      const view: ProjectLinksView = { projects: projects.map(({ id, name }) => ({ id, name })), subjects: links.list(projects) };
      return json(view);
    }
    if (method !== "POST") return null;
    const body = await readJsonObject(req);
    // The interface's mark and no agent credential, as for the approval of a card. It is a header, not a proof of the
    // person: no signature is asked, because the choice can be taken back.
    if (resolveRequestSigner(req, ctx.db).kind !== "human") return json({ error: "Only the person places a job or a channel, from the app." }, 403);
    const [link, refuse, undo, reconsider] = [refsOf(body.link), refsOf(body.refuse), refsOf(body.undo), refsOf(body.reconsider)];
    if (!link || !refuse || !undo || !reconsider) return json({ error: "link, refuse, undo and reconsider are lists of { kind, id, projectId }." }, 400);

    const outcome: ProjectLinksOutcome = { linked: [], skipped: [] };
    const touched = new Set<string>();
    const byId = new Map<string, Project>(projects.map((project) => [project.id, project]));
    ctx.db.transaction(() => {
      for (const ref of link) {
        const project = byId.get(ref.projectId);
        if (!project || !links.link(ref, project)) { outcome.skipped.push(ref); continue; }
        outcome.linked.push(ref);
        if (ref.kind === "channel") touched.add(project.id);
      }
      for (const ref of refuse) if (byId.has(ref.projectId)) links.refuse(ref);
      for (const ref of reconsider) if (byId.has(ref.projectId)) links.reconsider(ref);
      for (const ref of undo) {
        const project = byId.get(ref.projectId);
        if (!project) continue;
        links.undo(ref, project);
        if (ref.kind === "channel") touched.add(project.id);
      }
    })();
    for (const id of touched) ctx.broadcastProject("project:updated", projectStore.get(id)!);
    return json(outcome);
  };
}

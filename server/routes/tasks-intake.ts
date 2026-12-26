/**
 * Where a new card is born: the readable title in the background and the board it lands on.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { titoloMigliore } from "../services/task-title";
import { loadRegisteredProjects } from "../services/project-display-name";
import { AUTO_PROJECT_ID, projectIdForPath, TaskServiceError, UNASSIGNED_PROJECT_ID } from "../services/tasks";
import type { TasksCore } from "./tasks-scope";

export function createTasksIntake(core: TasksCore) {
  const { opts, svc, db, broadcastToAll } = core;

  /**
   * UN TITOLO LEGGIBILE, in sottofondo, per una card appena nata.
   *
   * VIVE QUI e non dentro una delle due rotte perche' i creatori sono DUE e
   * il difetto e' lo stesso per entrambi: la board (una persona che scrive o
   * detta) e `create_task` via MCP (un agente). La prima versione lo cablava
   * solo sulla rotta della board, e sul database vivo quella scelta lasciava
   * scoperti 267 titoli oltre gli 80 caratteri creati da agenti — il difetto
   * c'era, era solo meno visibile perche' lo schema MCP chiede «Task title /
   * one-line description» e di solito viene rispettato.
   *
   * In background per costruzione: la `create` risponde subito con la card e
   * il titolo migliore arriva un istante dopo via `task:updated`. Se il modello
   * non c'e' o risponde storto, non succede niente e resta il titolo di
   * partenza — un titolo e' una comodita', non puo' far fallire una card.
   */
  function titoloInSottofondo(task: { id: string; text: string; description: string | null }, projectId: string): void {
    void (async () => {
      try {
        const prov = opts?.namingProvider?.();
        if (!prov) return;
        const migliore = await titoloMigliore(prov, { text: task.text, description: task.description });
        if (!migliore) return;
        // Riletta PRIMA di scrivere: fra la chiamata al modello e qui (secondi)
        // qualcuno puo' aver rinominato la card a mano, e quella e' una scelta
        // esplicita che non si sovrascrive.
        const fresca = svc.get(task.id)?.task;
        if (!fresca || fresca.text !== task.text) return;
        const aggiornata = svc.update({
          taskId: task.id, actor: "agent", by: "system",
          projectId, patch: { text: migliore },
        });
        if (aggiornata) broadcastToAll({ type: "task:updated", projectId, task: aggiornata });
      } catch { /* un titolo e' una comodita': non fallisce mai la card */ }
    })();
  }

  /**
   * `tasks.project_id` is a BOARD id (`projectIdForPath(path)`), NOT the
   * `projects.id` record key, which is a UUID. A caller that passes the UUID
   * read from `GET /api/projects` — a reasonable and wrong choice — gives
   * birth to the task on a board nobody reads: the kanban grows a second
   * column showing the raw UUID beside the real one, and nothing errors
   * anywhere. Translate the UUID to the board it actually belongs to.
   *
   * Only a UUID that really exists in `projects` is translated; any other id
   * passes through untouched, so legacy boards whose id happened to equal
   * `projects.id` keep working (see `server/lib/tab-resolver.ts`).
   */
  function boardIdFromProjectRowId(projectId: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId)) return projectId;
    try {
      const row = db.query("SELECT path FROM projects WHERE id = ?").get(projectId) as { path?: string } | null;
      if (row?.path) return projectIdForPath(row.path);
    } catch { /* best-effort: an untranslatable id stays as it is */ }
    return projectId;
  }

  /**
   * Project "Auto" → the REAL board. Resolve a known project name mentioned in
   * the task text. Exactly one distinct hit → that board (auto-assigned).
   * None/ambiguous → the catch-all workspace so the task STILL RUNS standalone
   * — a project-less task MUST dispatch (by request). The dispatcher only ticks
   * real boards, so the catch-all is a real (scaffolded, non-git, in-place)
   * board; its "generale" label is hidden client-side (the card treats it as
   * "no project"). Only a host with no workspace at all degrades to UNASSIGNED.
   *
   * Shared by create AND by the intake suggester: the proposal has to look at
   * the SAME board the task would be born on, or it would offer to link a
   * landing-feedback card to whatever sits on the wrong board.
   */
  /** Boards of the known project directories, with the lowercase directory name that identifies each. */
  function namedBoards(): Array<{ boardId: string; name: string }> {
    let dirs: string[] = [];
    try { dirs = opts?.listProjectDirs?.() ?? []; } catch { /* best-effort */ }
    const boards: Array<{ boardId: string; name: string }> = [];
    for (const raw of dirs) {
      if (typeof raw !== "string" || !raw.startsWith("/")) continue;
      const path = raw.replace(/\/+$/, "");
      const name = basename(path).toLowerCase();
      if (name.length < 3) continue; // too generic to be a mention
      boards.push({ boardId: projectIdForPath(path), name });
    }
    return boards;
  }

  /**
   * Boards of the registered, not archived projects: the only ones a title may
   * send a card to. The disk scan behind `namedBoards` also lists folders nobody
   * made a project of; those still count when judging whether a name is ambiguous.
   */
  function registeredBoards(): Set<string> {
    try {
      const rows = db.query("SELECT path FROM projects WHERE archived = 0").all() as Array<{ path: string }>;
      return new Set(rows.map((r) => projectIdForPath(r.path.replace(/\/+$/, ""))));
    } catch { return new Set(); /* no registry: the card stays where it was opened */ }
  }

  /**
   * The board a card belongs to by what its TITLE says: «Zeno: standard page»
   * belongs to the registered project whose directory starts with `zeno`, wherever
   * the person or the sync that opened it was standing. Exactly one project, or
   * null: a title that names nobody (or two) stays where it was opened.
   * Used for cards born from a reminder sync and from a chat, which would
   * otherwise inherit the board of whoever created them.
   */
  /** Boards whose project name appears as a whole word in the text. */
  function boardsMentionedIn(haystack: string): Set<string> {
    const hits = new Set<string>();
    for (const { boardId, name } of namedBoards()) {
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`).test(haystack)) hits.add(boardId);
    }
    return hits;
  }

  function boardNamedInTitle(text: unknown): string | null {
    const title = typeof text === "string" ? text.toLowerCase() : "";
    // Ambiguity is judged over every folder, registration only on the single
    // winner: filtering first would turn a name two folders share into a match.
    const ifRegistered = (hits: Set<string>) => {
      const [winner] = hits;
      return winner && registeredBoards().has(winner) ? winner : null;
    };
    const lead = title.split(":")[0]!.trim();
    if (title.includes(":") && lead.length >= 4 && lead.length <= 30) {
      const hits = new Set(namedBoards().filter((b) => b.name === lead || b.name.startsWith(lead)).map((b) => b.boardId));
      if (hits.size === 1) return ifRegistered(hits);
    }
    // No usable prefix: a title that mentions exactly one project by its whole
    // name ("Connect Instagram @zenocms") belongs to that project too.
    const words = boardsMentionedIn(title);
    return words.size === 1 ? ifRegistered(words) : null;
  }

  function resolveBoardId(projectId: string, text: unknown, description: unknown, byTitle = false): string {
    const titled = byTitle ? boardNamedInTitle(text) : null;
    if (titled) return titled;
    if (projectId !== AUTO_PROJECT_ID) return boardIdFromProjectRowId(projectId);
    const haystack = `${typeof text === "string" ? text : ""}\n${typeof description === "string" ? description : ""}`.toLowerCase();
    const hits = boardsMentionedIn(haystack);
    if (hits.size === 1) return [...hits][0];
    if (!opts?.workspaceDir) return UNASSIGNED_PROJECT_ID; // degraded host (no workspace)
    const dir = join(opts.workspaceDir, "generale");
    if (!existsSync(dir)) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "CLAUDE.md"), "# generale\n\nWorkspace catch-all: i task senza progetto girano qui, in-place (non-git).\n");
        // Non-git → dispatch in-place (no worktree). Nothing else to set: a
        // fresh board defaults autoDispatch on, so a project-less task starts
        // without any manual setup.
        svc.updateBoardSettings(projectIdForPath(dir), { dispatchUseWorktree: false });
      } catch { /* fall through to unassigned below */ }
    }
    return existsSync(dir) ? projectIdForPath(dir) : UNASSIGNED_PROJECT_ID;
  }

  /** Every board that has a folder on this host, with the directory name; empty when it cannot list projects. */
  function boardsWithFolder(): Map<string, string> {
    let dirs: string[] = [];
    try { dirs = opts?.listProjectDirs?.() ?? []; } catch { /* best-effort */ }
    const boards = new Map<string, string>();
    if (!dirs.length) return boards;
    const catchAll = opts?.workspaceDir ? join(opts.workspaceDir, "generale") : null;
    const paths = [...dirs, ...loadRegisteredProjects(db).map((r) => r.path), catchAll && existsSync(catchAll) ? catchAll : null];
    for (const raw of paths) {
      if (typeof raw !== "string" || !raw.startsWith("/")) continue;
      const path = raw.replace(/\/+$/, "");
      if (path) boards.set(projectIdForPath(path), basename(path));
    }
    return boards;
  }

  /** A board with no folder that somebody configured on purpose (`*` holds the global settings). */
  function isConfiguredBoard(boardId: string): boolean {
    if (boardId === "*") return false;
    return !!db.query("SELECT 1 FROM board_settings WHERE project_id = ?").get(boardId);
  }

  /**
   * The board a caller NAMES as the destination of a card. A short project name
   * resolves to the real id. A name that fits no project, or several, is
   * refused: the card would sit on a board with no folder, unable to dispatch.
   */
  function targetBoard(raw: string): string {
    const id = boardIdFromProjectRowId(raw);
    if (id === UNASSIGNED_PROJECT_ID) return id;
    const boards = boardsWithFolder();
    if (!boards.size || boards.has(id)) return id;
    const named = [...boards].filter(([, name]) => name.toLowerCase() === id.toLowerCase()).map(([boardId]) => boardId);
    if (named.length === 1) return named[0]!;
    if (!named.length && isConfiguredBoard(id)) return id;
    const reason = named.length ? "names more than one project" : "does not match any project";
    const choices = (named.length ? named : [...boards.keys()]).sort().join(", ");
    throw new TaskServiceError("invalid_input", `board "${id}" ${reason}. Use one of: ${choices}, ${AUTO_PROJECT_ID}, ${UNASSIGNED_PROJECT_ID}`);
  }

  return { titoloInSottofondo, boardIdFromProjectRowId, resolveBoardId, targetBoard };
}

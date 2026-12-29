/**
 * BIG CARDS over the Plan: milestones with the same title in one project, one
 * branch per area, plus one branch for the cards with no area. Nothing here is a
 * new kind of card: create and edit write areas, milestones and links.
 */
import type { Database } from "bun:sqlite";
import { resolveTaskIdRef } from "../lib/task-id-prefix";
import { PlanError, createArea, createMilestone, leavingLooseVersions, linkTask, titleKey } from "./plan";

export { titleKey };

export interface BigCardGroup {
  projectId: string;
  key: string;
  title: string;
  branches: BigCardBranch[];
}

export interface BigCardBranch {
  areaId: string | null;
  area: string | null;
  milestoneIds: string[];
  /** Cards placed here by hand; their sub-cards with no place of their own follow them. */
  taskIds: string[];
}

/** Every big card (of one project, or of all), branches in the Plan's area order. */
export function bigCardGroups(db: Database, projectId?: string): BigCardGroup[] {
  const params = projectId ? [projectId] : [];
  const milestones = db.query(
    `SELECT m.id, m.title, a.id AS areaId, a.name AS area, a.project_id AS projectId
       FROM plan_milestones m JOIN plan_areas a ON a.id = m.area_id
      WHERE m.status != 'dropped' ${projectId ? "AND a.project_id = ?" : ""}
      ORDER BY a.position, a.created_at, m.position, m.created_at`,
  ).all(...params) as { id: string; title: string; areaId: string; area: string; projectId: string }[];
  const links = db.query(`SELECT task_id AS taskId, milestone_id AS milestoneId FROM plan_task_links`).all() as
    { taskId: string; milestoneId: string }[];
  const loose = db.query(
    `SELECT task_id AS taskId, project_id AS projectId, title FROM plan_loose_cards
      ${projectId ? "WHERE project_id = ?" : ""} ORDER BY created_at`,
  ).all(...params) as { taskId: string; projectId: string; title: string }[];

  const groups = new Map<string, BigCardGroup>();
  const groupOf = (pid: string, title: string): BigCardGroup => {
    const key = titleKey(title);
    const id = `${pid}\u0000${key}`;
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { projectId: pid, key, title: title.trim(), branches: [] }));
    return g;
  };
  const branchOf = (g: BigCardGroup, areaId: string | null, area: string | null): BigCardBranch => {
    let b = g.branches.find((x) => x.areaId === areaId);
    if (!b) g.branches.push((b = { areaId, area, milestoneIds: [], taskIds: [] }));
    return b;
  };
  const branchOfMilestone = new Map<string, BigCardBranch>();
  for (const m of milestones) {
    const branch = branchOf(groupOf(m.projectId, m.title), m.areaId, m.area);
    branch.milestoneIds.push(m.id);
    branchOfMilestone.set(m.id, branch);
  }
  for (const l of links) branchOfMilestone.get(l.milestoneId)?.taskIds.push(l.taskId);
  for (const l of loose) branchOf(groupOf(l.projectId, l.title), null, null).taskIds.push(l.taskId);
  return [...groups.values()];
}

/** The big cards of a project with their cards: what an agent reads before it edits. */
export function listBigCards(db: Database, projectId: string, title?: string) {
  const card = db.query(`SELECT id, text, status FROM tasks WHERE id = ? AND project_id = ? AND archived = 0`);
  const closed = db.query(`SELECT 1 FROM plan_closed_versions WHERE project_id = ? AND title_key = ?`);
  const dated = db.query(`SELECT target_date AS date FROM plan_version_dates WHERE project_id = ? AND title_key = ?`);
  const stateOf = (key: string): { closed?: boolean; targetDate?: string } => {
    const date = (dated.get(projectId, key) as { date: string } | null)?.date;
    return { ...(closed.get(projectId, key) ? { closed: true } : {}), ...(date ? { targetDate: date } : {}) };
  };
  return bigCardGroups(db, projectId)
    .filter((g) => !title || g.key === titleKey(title))
    .map((g) => ({
      title: g.title,
      ...stateOf(g.key),
      branches: g.branches.map((b) => ({
        areaId: b.areaId,
        area: b.area,
        cards: b.taskIds.map((id) => card.get(id, projectId) as { id: string; text: string; status: string } | null)
          .filter((c) => c !== null),
      })),
    }));
}

interface BranchInput { area: string | null; cards?: string[]; remove: boolean }

function parseBranches(raw: unknown): BranchInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new PlanError("invalid_input", "branches must be an array");
  return raw.map((b) => {
    if (!b || typeof b !== "object") throw new PlanError("invalid_input", "each branch must be an object");
    const { area, cards, remove } = b as Record<string, unknown>;
    if (area !== undefined && area !== null && typeof area !== "string") throw new PlanError("invalid_input", "area must be a string or null");
    if (cards !== undefined && !(Array.isArray(cards) && cards.every((c) => typeof c === "string"))) {
      throw new PlanError("invalid_input", "cards must be an array of card ids");
    }
    return { area: (typeof area === "string" && area.trim()) || null, cards: cards as string[] | undefined, remove: remove === true };
  });
}

function cardId(db: Database, projectId: string, ref: string): string {
  const found = resolveTaskIdRef(db, ref, projectId);
  if ("conflict" in found) throw new PlanError("conflict", found.conflict.error);
  const { id } = found;
  if (!db.query(`SELECT 1 FROM tasks WHERE id = ? AND project_id = ?`).get(id, projectId)) {
    throw new PlanError("not_found", `card ${ref} is not on this board`);
  }
  return id;
}

/**
 * Creates or edits one big card, all or nothing. A branch that is named gets
 * exactly the cards given (no `cards` = leave them); a branch not named is left
 * alone; `remove` drops the branch and unlinks its cards, never deletes them.
 */
export function saveBigCard(db: Database, projectId: string, input: Record<string, unknown>) {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  if (!title) throw new PlanError("invalid_input", "title is required");
  const newTitle = typeof input.newTitle === "string" ? input.newTitle.trim() : "";
  const branches = parseBranches(input.branches);
  const closed = typeof input.closed === "boolean" ? input.closed : undefined;
  const targetDate = input.targetDate;
  if (targetDate !== undefined && targetDate !== null && !(typeof targetDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(targetDate))) {
    throw new PlanError("invalid_input", "targetDate must be a date, YYYY-MM-DD, or null");
  }

  db.transaction(() => {
    const find = () => bigCardGroups(db, projectId).find((g) => g.key === titleKey(title));
    if (!find() && !branches.some((b) => !b.remove && (b.area !== null || b.cards?.length))) {
      throw new PlanError("invalid_input", "a new big card needs at least one branch with an area, or one card");
    }
    for (const input of branches) {
      const areas = db.query(`SELECT id, name FROM plan_areas WHERE project_id = ?`).all(projectId) as { id: string; name: string }[];
      let areaId = input.area === null ? null : areas.find((a) => titleKey(a.name) === titleKey(input.area!))?.id;
      const current = find()?.branches.find((b) => b.areaId === areaId);
      if (input.remove) {
        for (const mid of current?.milestoneIds ?? []) db.query(`DELETE FROM plan_milestones WHERE id = ?`).run(mid);
        if (areaId === null) for (const id of current?.taskIds ?? []) db.query(`DELETE FROM plan_loose_cards WHERE task_id = ?`).run(id);
        continue;
      }
      let milestoneId = current?.milestoneIds[0];
      if (areaId === undefined) areaId = (createArea(db, { projectId, name: input.area }) as { id: string }).id;
      if (areaId !== null && !milestoneId) milestoneId = (createMilestone(db, { areaId, title: find()?.title ?? title }) as { id: string }).id;
      if (!input.cards) continue;
      const wanted = input.cards.map((ref) => cardId(db, projectId, ref));
      for (const id of current?.taskIds ?? []) {
        if (wanted.includes(id)) continue;
        db.query(`DELETE FROM plan_task_links WHERE task_id = ?`).run(id);
        db.query(`DELETE FROM plan_loose_cards WHERE task_id = ?`).run(id);
      }
      for (const id of wanted) {
        if (current?.taskIds.includes(id)) continue;
        if (milestoneId) { linkTask(db, id, milestoneId); continue; }
        leavingLooseVersions(db, [id], () => {
          db.query(`DELETE FROM plan_task_links WHERE task_id = ?`).run(id);
          db.query(`INSERT OR REPLACE INTO plan_loose_cards (task_id, project_id, title, created_at) VALUES (?,?,?,?)`)
            .run(id, projectId, find()?.title ?? title, new Date().toISOString());
        });
      }
    }
    if (newTitle) rename(db, projectId, title, newTitle);
    saveVersionState(db, projectId, newTitle || title, closed, targetDate as string | null | undefined);
  })();
  return listBigCards(db, projectId, newTitle || title)[0] ?? null;
}

/** The date and the end of a big card, kept beside it for one with no milestone
 *  to hold them. A big card that is gone leaves neither. */
function saveVersionState(db: Database, projectId: string, title: string, closed?: boolean, targetDate?: string | null): void {
  const key = titleKey(title);
  const gone = !bigCardGroups(db, projectId).some((g) => g.key === key);
  const drop = (table: string) => db.query(`DELETE FROM ${table} WHERE project_id = ? AND title_key = ?`).run(projectId, key);
  if (gone || closed === false) drop("plan_closed_versions");
  if (gone || targetDate === null) drop("plan_version_dates");
  if (gone) drop("plan_version_comments");
  if (gone) return;
  if (closed) {
    db.query(`INSERT OR REPLACE INTO plan_closed_versions (project_id, title_key, closed_at) VALUES (?,?,?)`)
      .run(projectId, key, new Date().toISOString());
  }
  if (targetDate) db.query(`INSERT OR REPLACE INTO plan_version_dates (project_id, title_key, target_date) VALUES (?,?,?)`).run(projectId, key, targetDate);
}

/** A new name on every milestone of the big card; its first estimate follows it. */
function rename(db: Database, projectId: string, title: string, newTitle: string): void {
  const groups = bigCardGroups(db, projectId);
  const group = groups.find((g) => g.key === titleKey(title));
  if (!group) throw new PlanError("not_found", "big card not found");
  const key = titleKey(newTitle);
  if (key !== group.key && groups.some((g) => g.key === key)) {
    throw new PlanError("conflict", "another big card of this project has that title");
  }
  const at = new Date().toISOString();
  for (const b of group.branches) {
    for (const id of b.milestoneIds) db.query(`UPDATE plan_milestones SET title = ?, updated_at = ? WHERE id = ?`).run(newTitle, at, id);
    if (b.areaId === null) {
      for (const id of b.taskIds) db.query(`UPDATE plan_loose_cards SET title = ?, created_at = ? WHERE task_id = ?`).run(newTitle, at, id);
    }
  }
  if (key !== group.key) {
    db.query(`DELETE FROM plan_forecasts WHERE project_id = ? AND title_key = ?`).run(projectId, key);
    db.query(`UPDATE plan_forecasts SET title_key = ? WHERE project_id = ? AND title_key = ?`).run(key, projectId, group.key);
    for (const table of ["plan_closed_versions", "plan_version_dates"]) {
      db.query(`DELETE FROM ${table} WHERE project_id = ? AND title_key = ?`).run(projectId, key);
      db.query(`UPDATE ${table} SET title_key = ? WHERE project_id = ? AND title_key = ?`).run(key, projectId, group.key);
    }
    // Whatever was left under the new title is not this version's.
    db.query(`DELETE FROM plan_version_comments WHERE project_id = ? AND title_key = ?`).run(projectId, key);
    db.query(`UPDATE plan_version_comments SET title_key = ? WHERE project_id = ? AND title_key = ?`).run(key, projectId, group.key);
  }
}

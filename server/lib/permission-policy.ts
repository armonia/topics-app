/**
 * Permission policy: the axis that decides HOW a chat asks for permission.
 *
 * `topics.autonomy_level` keeps its CHECK on three values, so the fourth mode
 * ("Approva per me", `review`) lives in its own nullable columns:
 * `topics.permission_policy`, `projects.permission_policy` and
 * `app_settings.default_permission_policy`. NULL always means "follow the next
 * level up": topic -> project -> app setting -> `review`.
 */
import type { Database } from "bun:sqlite";

export type PermissionPolicy = "review" | "ask" | "auto-apply" | "yolo";

export const PERMISSION_POLICY_VALUES: readonly PermissionPolicy[] = ["review", "ask", "auto-apply", "yolo"];

/** The policy of a fresh install, and of anything nobody chose. */
export const DEFAULT_PERMISSION_POLICY: PermissionPolicy = "review";

/** Longest project rules text the reviewer is given. */
export const MAX_PERMISSION_RULES_CHARS = 2000;

export function isPermissionPolicy(value: unknown): value is PermissionPolicy {
  return typeof value === "string" && (PERMISSION_POLICY_VALUES as readonly string[]).includes(value);
}

/** First valid link of the chain wins; anything unknown counts as "not set". */
export function resolvePolicyChain(chain: readonly (string | null | undefined)[]): PermissionPolicy {
  for (const link of chain) if (isPermissionPolicy(link)) return link;
  return DEFAULT_PERMISSION_POLICY;
}

interface ProjectRow { id: string; permission_policy: string | null; permission_rules: string | null }

/**
 * The project a working directory belongs to: exact path first, then the
 * longest project path that contains it (a worktree lives under its repo).
 */
export function projectForPath(db: Database, projectPath: string | null | undefined): ProjectRow | null {
  if (!projectPath) return null;
  try {
    const rows = db.prepare("SELECT id, path, permission_policy, permission_rules FROM projects WHERE archived = 0").all() as (ProjectRow & { path: string })[];
    let best: (ProjectRow & { path: string }) | null = null;
    for (const r of rows) {
      const p = r.path.replace(/\/+$/, "");
      if (projectPath === p || projectPath.startsWith(p + "/")) {
        if (!best || p.length > best.path.length) best = r;
      }
    }
    return best;
  } catch {
    return null;
  }
}

/** The app-wide default, or `review`. */
export function globalPermissionPolicy(db: Database): PermissionPolicy {
  try {
    const row = db.prepare("SELECT default_permission_policy AS p FROM app_settings WHERE id = 1").get() as { p: string | null } | undefined;
    return resolvePolicyChain([row?.p]);
  } catch {
    return DEFAULT_PERMISSION_POLICY;
  }
}

/** The policy a project hands to its topics (its own, else the global one). */
export function projectDefaultPolicy(db: Database, projectPath: string | null | undefined): PermissionPolicy {
  return resolvePolicyChain([projectForPath(db, projectPath)?.permission_policy, globalPermissionPolicy(db)]);
}

/** The policy in force for a topic row. */
export function effectivePolicyForTopic(db: Database, row: { permission_policy?: string | null; project_path?: string | null }): PermissionPolicy {
  return resolvePolicyChain([row.permission_policy, projectDefaultPolicy(db, row.project_path)]);
}

/** How much control stays with the person: ask < review < auto-apply < yolo (higher = looser). */
export function policyLooseness(policy: PermissionPolicy): number {
  return PERMISSION_LOOSENESS.indexOf(policy);
}
const PERMISSION_LOOSENESS: readonly PermissionPolicy[] = ["ask", "review", "auto-apply", "yolo"];

/** The plain-words rules of the project a path belongs to, trimmed. */
export function permissionRulesForPath(db: Database, projectPath: string | null | undefined): string {
  const rules = projectForPath(db, projectPath)?.permission_rules;
  return typeof rules === "string" ? rules.trim().slice(0, MAX_PERMISSION_RULES_CHARS) : "";
}

/**
 * The legacy autonomy level kept in sync for readers that predate the policy
 * (`review` is stored as `auto-apply`: same "acts on its own" family).
 */
export function legacyAutonomyForPolicy(policy: PermissionPolicy): "ask" | "auto-apply" | "yolo" {
  return policy === "review" ? "auto-apply" : policy;
}

// ── Widening: one place that judges every write able to loosen a chat ────────

/** What a chat needs to be judged: its own pin and where it works. */
export interface PolicyRow { id: string; permission_policy?: string | null; project_path?: string | null }

/** A hypothetical change to the set of live projects, for judging a write BEFORE it happens. */
export interface PolicyWorld {
  /** A project that stops counting (archived). */
  dropProjectId?: string;
  /** Projects that start counting (registered, restored). */
  addProjects?: { path: string; permission_policy?: string | null }[];
  /** A different app-wide default. */
  globalPolicy?: PermissionPolicy;
}

/** The chats in play: every topic, archived ones too (a card's chat is born archived and keeps running). */
export function allTopicRows(db: Database): PolicyRow[] {
  try {
    return db.prepare("SELECT id, permission_policy, project_path FROM topics").all() as PolicyRow[];
  } catch {
    return [];
  }
}

/** The effective policy of many chats at once, in the given (possibly hypothetical) world. */
export function effectivePolicies(db: Database, rows: readonly PolicyRow[], world: PolicyWorld = {}): Map<string, PermissionPolicy> {
  let projects: { path: string; permission_policy: string | null }[] = [];
  try {
    projects = (db.prepare("SELECT id, path, permission_policy FROM projects WHERE archived = 0").all() as { id: string; path: string; permission_policy: string | null }[])
      .filter((p) => p.id !== world.dropProjectId);
  } catch { /* no projects table: only the default counts */ }
  for (const extra of world.addProjects ?? []) projects.push({ path: extra.path, permission_policy: extra.permission_policy ?? null });
  const fallback = world.globalPolicy ?? globalPermissionPolicy(db);
  const out = new Map<string, PermissionPolicy>();
  for (const row of rows) {
    let best: { path: string; permission_policy: string | null } | null = null;
    const here = row.project_path;
    if (here) {
      for (const p of projects) {
        const base = p.path.replace(/\/+$/, "");
        if ((here === base || here.startsWith(base + "/")) && (!best || base.length > best.path.replace(/\/+$/, "").length)) best = p;
      }
    }
    out.set(row.id, resolvePolicyChain([row.permission_policy, best?.permission_policy, fallback]));
  }
  return out;
}

/** The chats whose effective policy got looser between two snapshots (a chat missing from either is not judged). */
export function widenedChats(before: ReadonlyMap<string, PermissionPolicy>, after: ReadonlyMap<string, PermissionPolicy>): string[] {
  const widened: string[] = [];
  for (const [id, was] of before) {
    const now = after.get(id);
    if (now && policyLooseness(now) > policyLooseness(was)) widened.push(id);
  }
  return widened;
}

/**
 * A write nobody can sign (an automatic registration, a card moved to another
 * board): it goes through, and every chat it would have loosened is pinned to
 * the policy it had.
 */
export function writeKeepingPolicies<T>(db: Database, write: () => T): T {
  const before = effectivePolicies(db, allTopicRows(db));
  const out = write();
  for (const id of widenedChats(before, effectivePolicies(db, allTopicRows(db)))) {
    const kept = before.get(id)!;
    db.prepare("UPDATE topics SET permission_policy = ?, autonomy_level = ? WHERE id = ?").run(kept, legacyAutonomyForPolicy(kept), id);
  }
  return out;
}

/**
 * What a chat born from another chat is pinned to: never looser than its
 * creator, nor than what its own project (or the default) would give it.
 * null = it simply follows its default (the parent is not tighter).
 */
export function childPolicyPin(db: Database, parent: { permission_policy?: string | null; project_path?: string | null } | null | undefined, childProjectPath: string | null | undefined): PermissionPolicy | null {
  if (!parent) return null;
  const own = projectDefaultPolicy(db, childProjectPath);
  const fromParent = effectivePolicyForTopic(db, parent);
  return policyLooseness(fromParent) < policyLooseness(own) ? fromParent : null;
}

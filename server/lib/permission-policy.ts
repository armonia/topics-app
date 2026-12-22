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

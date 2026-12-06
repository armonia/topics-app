/**
 * Roles of memory stores and of outside memory systems (CTX-MEM-01).
 *
 * `source`: Topics writes and serves it. `reader`: an outside system that
 * captures or indexes and never injects into a turn. `index`: a search index
 * rebuilt from the sources. `retired`: archived, read-only, nothing deleted.
 * Configuration lives in `memory-stores.json` next to `engine.json`.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import type { MemoryStore } from "./stores";

export const STORE_ROLES = ["source", "reader", "index", "retired"] as const;
export type StoreRole = (typeof STORE_ROLES)[number];

/** A memory system that lives outside Topics (an external service, a recall hook, a search index). */
export interface OutsideSystem {
  id: string;
  label: string;
  role: StoreRole;
  /** True when it still adds text to a session start or a prompt. */
  injects: boolean;
  /** Store row to link from Health, when the system has a deposit shown in System › Memories. */
  storeId?: string;
  /** For retirement: the system's data folder, a harness settings file, and the text that marks its hooks. */
  dataDir?: string;
  settingsFile?: string;
  hookMarker?: string;
}

export interface MemoryRolesConfig {
  roles: Record<string, StoreRole>;
  outside: OutsideSystem[];
}

const isRole = (v: unknown): v is StoreRole => typeof v === "string" && (STORE_ROLES as readonly string[]).includes(v);

/** Reads `memory-stores.json`; a missing or unreadable file means no overrides, never an error. */
export function readRolesConfig(engineHome: string): MemoryRolesConfig {
  const empty: MemoryRolesConfig = { roles: {}, outside: [] };
  const file = join(engineHome, "memory-stores.json");
  if (!existsSync(file)) return empty;
  let raw: { roles?: unknown; outside?: unknown };
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return empty;
  }
  const roles: Record<string, StoreRole> = {};
  if (raw.roles && typeof raw.roles === "object") {
    for (const [id, role] of Object.entries(raw.roles)) if (isRole(role)) roles[id] = role;
  }
  const outside: OutsideSystem[] = [];
  if (Array.isArray(raw.outside)) {
    for (const o of raw.outside) {
      if (!o || typeof o.id !== "string" || !isRole(o.role)) continue;
      outside.push({
        id: o.id,
        label: typeof o.label === "string" && o.label ? o.label : o.id,
        role: o.role,
        injects: o.injects === true,
        ...(typeof o.storeId === "string" ? { storeId: o.storeId } : {}),
        ...(typeof o.dataDir === "string" ? { dataDir: o.dataDir } : {}),
        ...(typeof o.settingsFile === "string" ? { settingsFile: o.settingsFile } : {}),
        ...(typeof o.hookMarker === "string" ? { hookMarker: o.hookMarker } : {}),
      });
    }
  }
  return { roles, outside };
}

/** Topics' own memories (agents' folders, Claude Code project memories) are sources; an unknown store is a reader. */
export function roleOf(store: Pick<MemoryStore, "id" | "kind">, config: MemoryRolesConfig): StoreRole {
  const set = config.roles[store.id];
  if (set) return set;
  return store.kind === "agent" || store.kind === "project" ? "source" : "reader";
}

/** Outside systems that still inject text without being a source: the Health problem of CTX-MEM-01. */
export function injectingNonSources(config: MemoryRolesConfig): OutsideSystem[] {
  return config.outside.filter((o) => o.injects && o.role !== "source");
}

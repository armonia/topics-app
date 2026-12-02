/**
 * Retiring an outside memory system (CTX-MEM-01): its data folder is MOVED
 * into a dated archive and its hooks are removed from the settings file, after
 * a copy of that file. Nothing is deleted.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { basename, join } from "path";

export interface RetireOptions {
  /** The system's data folder, moved whole; skipped when absent. */
  dataDir?: string;
  /** Where dated archives go. */
  archiveRoot: string;
  /** A harness settings file with a `hooks` object; skipped when absent. */
  settingsFile?: string;
  /** A hook whose command contains this text belongs to the system. */
  hookMarker: string;
  now?: Date;
}

export interface RetireResult {
  archivedTo: string | null;
  settingsBackup: string | null;
  hooksRemoved: number;
}

type HookGroup = { hooks?: Array<{ command?: unknown }> };

export function retireSystem(opts: RetireOptions): RetireResult {
  const stamp = (opts.now ?? new Date()).toISOString().slice(0, 10);
  let archivedTo: string | null = null;
  if (opts.dataDir && existsSync(opts.dataDir)) {
    mkdirSync(opts.archiveRoot, { recursive: true });
    archivedTo = join(opts.archiveRoot, `${stamp}-${basename(opts.dataDir)}`);
    if (existsSync(archivedTo)) throw new Error(`archive target already exists: ${archivedTo}`);
    renameSync(opts.dataDir, archivedTo);
  }

  let settingsBackup: string | null = null;
  let hooksRemoved = 0;
  if (opts.settingsFile && existsSync(opts.settingsFile)) {
    const settings = JSON.parse(readFileSync(opts.settingsFile, "utf8")) as { hooks?: Record<string, HookGroup[]> };
    if (settings.hooks && typeof settings.hooks === "object") {
      for (const [event, groups] of Object.entries(settings.hooks)) {
        if (!Array.isArray(groups)) continue;
        const kept: HookGroup[] = [];
        for (const group of groups) {
          const inner = (group.hooks ?? []).filter((h) => {
            const mine = typeof h.command === "string" && h.command.includes(opts.hookMarker);
            if (mine) hooksRemoved++;
            return !mine;
          });
          if (inner.length > 0 || !group.hooks) kept.push({ ...group, ...(group.hooks ? { hooks: inner } : {}) });
        }
        if (kept.length > 0) settings.hooks[event] = kept;
        else delete settings.hooks[event];
      }
      if (hooksRemoved > 0) {
        settingsBackup = `${opts.settingsFile}.bak-${stamp}`;
        copyFileSync(opts.settingsFile, settingsBackup);
        writeFileSync(opts.settingsFile, JSON.stringify(settings, null, 2) + "\n");
      }
    }
  }
  return { archivedTo, settingsBackup, hooksRemoved };
}

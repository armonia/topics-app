/**
 * The opt-in machine health features, read from the `machineHealth` app
 * setting (one JSON object). Every field defaults to off: a machine that never
 * touched the setting samples nothing, writes nothing and runs no command.
 *
 *   historyDays         days of memory history kept on disk; 0 = no history
 *   backupCheckCommand  shell command that proves the backup; "" = no check
 *   backupMaxAgeHours   when > 0, the command's last output line is the time of
 *                       the last backup, and older than this is a warning
 */

export interface MachineHealthSettings {
  historyDays: number;
  backupCheckCommand: string;
  backupMaxAgeHours: number;
}

export const MACHINE_HEALTH_OFF: MachineHealthSettings = Object.freeze({ historyDays: 0, backupCheckCommand: "", backupMaxAgeHours: 0 });

/** Upper bounds: a typo of 3650 days must not grow a file for ten years. */
export const HISTORY_DAYS_MAX = 90;
export const BACKUP_MAX_AGE_HOURS_MAX = 24 * 365;

function bounded(v: unknown, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.min(Math.max(Math.floor(v), 0), max);
}

/** The settings from the stored JSON; anything missing, malformed or out of range reads as off. */
export function parseMachineHealthSettings(raw: string | null | undefined): MachineHealthSettings {
  if (!raw) return { ...MACHINE_HEALTH_OFF };
  let fields: unknown;
  try { fields = JSON.parse(raw); } catch { return { ...MACHINE_HEALTH_OFF }; }
  if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return { ...MACHINE_HEALTH_OFF };
  const o = fields as Record<string, unknown>;
  return {
    historyDays: bounded(o.historyDays, HISTORY_DAYS_MAX),
    backupCheckCommand: typeof o.backupCheckCommand === "string" ? o.backupCheckCommand.trim() : "",
    backupMaxAgeHours: bounded(o.backupMaxAgeHours, BACKUP_MAX_AGE_HOURS_MAX),
  };
}

/**
 * What the settings route stores: the cleaned object, or `null` (refused) when
 * the text is not a JSON object. Clearing the setting is a PUT of `null`.
 */
export function normalizeMachineHealthSetting(raw: string): string | null {
  try {
    const fields: unknown = JSON.parse(raw);
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) return null;
  } catch { return null; }
  return JSON.stringify(parseMachineHealthSettings(raw));
}

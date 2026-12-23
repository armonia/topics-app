/**
 * The probe environment and the two sentence helpers shared by the security
 * probes (`machine-security.ts`) and the opt-in health probes
 * (`machine-health-probes.ts`). A module of its own so neither imports the other.
 */
import type { MachineHealthSettings } from "./machine-health-settings";

/** Maximum length of a check sentence (file contract). */
export const DETAIL_MAX = 60;

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The command does not exist on this machine. */
  missing: boolean;
}

export type Runner = (argv: string[], timeoutMs?: number) => Promise<RunResult>;

export interface ProbeEnv {
  platform: NodeJS.Platform;
  run: Runner;
  /** Text of a file, `null` if missing or unreadable. */
  readFile: (path: string) => Promise<string | null>;
  /** File names of a folder, `null` if missing or unreadable. */
  listDir: (path: string) => Promise<string[] | null>;
  /** Last modification of a file in ms, `null` if missing. */
  mtimeMs: (path: string) => Promise<number | null>;
  /** Topics' app data folder (where `harness-sync.json` lives). */
  appDataDir: string;
  now: () => number;
  /** The opt-in health features (`machineHealth` setting); absent = all off. */
  machineHealth?: MachineHealthSettings;
  /** The user's home (where `Library/LaunchAgents` is); absent = `os.homedir()`. */
  homeDir?: string;
}

/** Cuts a sentence to the contract maximum, with an ellipsis. */
export function clip(text: string, max = DETAIL_MAX): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Why a command gave no answer, in a sentence. */
export function whyNoAnswer(r: RunResult): string {
  if (r.missing) return "comando non disponibile";
  if (r.timedOut) return "nessuna risposta in tempo";
  if (/permission denied|not permitted|operation not permitted|must be root|need to be root|access is denied|accesso negato/i.test(r.stderr)) return "permessi insufficienti";
  return "lettura non riuscita";
}

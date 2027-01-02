/**
 * The contract of `<APP_DATA_DIR>/machines-health.json`: what the tray reads
 * about every machine Topics uses. Another component parses this format, so it
 * must not change without changing that component too.
 */

export type SecurityStatus = "ok" | "warn" | "problem" | "unknown";
/** `info` is a note that does not weigh on the verdict (e.g. an unencrypted system disk on a server). */
export type CheckStatus = SecurityStatus | "info";
/** The four security checks, every machine reports each of them. */
export type SecurityCheckKey = "updates" | "disk" | "access" | "antivirus";
/** The optional health checks, present only where they apply (`server/lib/machine-health-probes.ts`). */
export type HealthCheckKey = "pressure" | "services" | "backup";
export type CheckKey = SecurityCheckKey | HealthCheckKey;

/** A sentence the client words in its own language: `code` picks the text, `params` fill it. */
export interface CheckMsg {
  code: string;
  params?: Record<string, string | number>;
}

export interface SecurityCheck {
  key: CheckKey;
  status: CheckStatus;
  /** One sentence in Italian (the tray and the alerts read it), 60 characters at most, no command names. */
  detail: string;
  /** The same sentence as parts the client words by code, joined with ", ". Absent on a file written before this field existed: `detail` is shown then. */
  msgs?: CheckMsg[];
}

export interface MachineSecurity {
  /** Epoch seconds of the last round that managed to read the machine; null if it never was read. */
  checked_at: number | null;
  status: SecurityStatus;
  checks: SecurityCheck[];
}

export interface MachineHistory {
  step_s: number;
  /** Epoch seconds of the first point. */
  from: number;
  cpu: Array<number | null>;
  mem: Array<number | null>;
}

export interface MachineHealthEntry {
  id: string;
  name: string;
  kind: "local" | "remote";
  security: MachineSecurity;
  history: MachineHistory;
  /** 24 integers: cards run on the machine today, index = local hour. */
  cards_today: number[];
}

export interface MachinesHealthFile {
  /** Epoch seconds of the write. */
  at: number;
  machines: MachineHealthEntry[];
}


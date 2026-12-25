/**
 * THE WORDS OF A HOT COMPUTER, from one place: the column row, the chat line and
 * the card line (client), and the top-bar menu (which reads them from
 * `GET /api/machine/heat`). Calm says nothing.
 */
import type { HeatSnapshot } from "./machine-heat";

export const HEAT_WORDS_IT: Record<string, string> = {
  "heat.signal": "{machine} carico", // allow-italian: the IT catalogue, read by client and server
  "heat.wait": "Aspetta {cause}", // allow-italian: the IT catalogue, read by client and server
  "heat.cause.compile": "compilazione", // allow-italian: the IT catalogue, read by client and server
  "heat.cause.check": "controllo", // allow-italian: the IT catalogue, read by client and server
  "heat.cause.test": "test", // allow-italian: the IT catalogue, read by client and server
  "heat.theCause.compile": "la compilazione", // allow-italian: the IT catalogue, read by client and server
  "heat.theCause.check": "il controllo", // allow-italian: the IT catalogue, read by client and server
  "heat.theCause.test": "i test", // allow-italian: the IT catalogue, read by client and server
  "heat.open": "Apri i consumi", // allow-italian: the IT catalogue, read by client and server
  "heat.resume": "Riprendi ora", // allow-italian: the IT catalogue, read by client and server
  "heat.resumeNamed": "Riprendi ora {title}", // allow-italian: the IT catalogue, read by client and server
  "heat.resumeFailed": "Non è ripartito: riprova.", // allow-italian: the IT catalogue, read by client and server
  "heat.stuck": "{machine} carico da {n} minuti.", // allow-italian: the IT catalogue, read by client and server
  "heat.stuckJob": "Pesa {job}.", // allow-italian: the IT catalogue, read by client and server
  "heat.stuckJobProject": "Pesa {job} di {project}.", // allow-italian: the IT catalogue, read by client and server
  "heat.pause": "Metti in pausa", // allow-italian: the IT catalogue, read by client and server
  "heat.leave": "Lascia", // allow-italian: the IT catalogue, read by client and server
  "heat.choiceFailed": "Non si è potuto: riprova.", // allow-italian: the IT catalogue, read by client and server
};

export const HEAT_WORDS_EN: Record<string, string> = {
  "heat.signal": "{machine} busy",
  "heat.wait": "Waits for {cause}",
  "heat.cause.compile": "build",
  "heat.cause.check": "check",
  "heat.cause.test": "tests",
  "heat.theCause.compile": "the build",
  "heat.theCause.check": "the check",
  "heat.theCause.test": "the tests",
  "heat.open": "Open consumption",
  "heat.resume": "Resume now",
  "heat.resumeNamed": "Resume now {title}",
  "heat.resumeFailed": "It did not resume: try again.",
  "heat.stuck": "{machine} busy for {n} minutes.",
  "heat.stuckJob": "{job} weighs most.",
  "heat.stuckJobProject": "{job} of {project} weighs most.",
  "heat.pause": "Pause it",
  "heat.leave": "Leave it",
  "heat.choiceFailed": "It did not work: try again.",
};

type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** «~4 min», or null without an estimate or once it has passed. */
export function heatTimeLeft(resumeAt: number | null, nowMs: number): string | null {
  if (resumeAt === null || resumeAt <= nowMs) return null;
  const min = Math.ceil((resumeAt - nowMs) / 60_000);
  if (min < 60) return `~${min} min`;
  const rest = min % 60;
  return rest ? `~${Math.floor(min / 60)} h ${rest} min` : `~${min / 60} h`;
}

/** The signal: «Mac busy · build · ~4 min». An unknown cause leaves the first part alone. */
export function heatSignal(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const head = tr("heat.signal", { machine: heat.machine });
  const head0 = head.charAt(0).toUpperCase() + head.slice(1);
  const kind = heat.cause?.kind;
  if (!kind) return head0;
  return [head0, tr(`heat.cause.${kind}`), heatTimeLeft(heat.resumeAt, nowMs)].filter(Boolean).join(" · ");
}

/** The line of a chat or card that waits: «Waits for the build · ~4 min». */
export function heatWait(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const kind = heat.cause?.kind;
  if (!kind) return heatSignal(heat, nowMs, tr);
  return [tr("heat.wait", { cause: tr(`heat.theCause.${kind}`) }), heatTimeLeft(heat.resumeAt, nowMs)].filter(Boolean).join(" · ");
}

/** After ten minutes: how long, and what weighs most. */
export function heatStuck(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const n = Math.max(1, Math.round((nowMs - (heat.since ?? nowMs)) / 60_000));
  const head = tr("heat.stuck", { machine: heat.machine, n });
  const { cause } = heat;
  if (!cause) return head;
  const job = cause.project
    ? tr("heat.stuckJobProject", { job: cause.name, project: cause.project })
    : tr("heat.stuckJob", { job: cause.name });
  return `${head} ${job}`;
}

/** The words filled in Italian, for the surfaces that are Italian only. */
export const trHeatIt: Translate = (key, vars = {}) =>
  (HEAT_WORDS_IT[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));

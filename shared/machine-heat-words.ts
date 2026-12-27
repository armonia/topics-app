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
  "heat.waiting.one": "1 in attesa", // allow-italian: the IT catalogue, read by client and server
  "heat.waiting.many": "{n} in attesa", // allow-italian: the IT catalogue, read by client and server
  "heat.slower": "va tutto più piano", // allow-italian: the IT catalogue, read by client and server
  "heat.waitAny": "Aspetta che {theMachine} si liberi", // allow-italian: the IT catalogue, read by client and server
  "heat.theMachine.Mac": "il Mac", // allow-italian: the IT catalogue, read by client and server
  "heat.theMachine.computer": "il computer", // allow-italian: the IT catalogue, read by client and server
  "heat.why": "Pesa {what}{since}.", // allow-italian: the IT catalogue, read by client and server
  "heat.whyJob": "{job} di {project}", // allow-italian: the IT catalogue, read by client and server
  "heat.whySince": ", da {time}", // allow-italian: the IT catalogue, read by client and server
  "heat.whyUnknown": "Nessun programma pesa più degli altri: è la somma di tutti.", // allow-italian: the IT catalogue, read by client and server
  "heat.held.none": "Non è fermo niente: va solo più piano.", // allow-italian: the IT catalogue, read by client and server
  "heat.held.one": "Per questo aspetta un lavoro.", // allow-italian: the IT catalogue, read by client and server
  "heat.held.many": "Per questo aspettano {n} lavori.", // allow-italian: the IT catalogue, read by client and server
  "heat.back.time": "Riparte da solo fra circa {time}.", // allow-italian: the IT catalogue, read by client and server
  "heat.back.cause": "Riparte da solo appena finisce {cause}.", // allow-italian: the IT catalogue, read by client and server
  "heat.back.any": "Riparte da solo appena {theMachine} si libera.", // allow-italian: the IT catalogue, read by client and server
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
  "heat.waiting.one": "1 waiting",
  "heat.waiting.many": "{n} waiting",
  "heat.slower": "everything is slower",
  "heat.waitAny": "Waits for {theMachine} to be free",
  "heat.theMachine.Mac": "the Mac",
  "heat.theMachine.computer": "the computer",
  "heat.why": "{what} weighs most{since}.",
  "heat.whyJob": "{job} of {project}",
  "heat.whySince": ", for {time}",
  "heat.whyUnknown": "No program stands out: it is all of them together.",
  "heat.held.none": "Nothing is held: it is only slower.",
  "heat.held.one": "One piece of work is held for this.",
  "heat.held.many": "{n} pieces of work are held for this.",
  "heat.back.time": "It resumes by itself in about {time}.",
  "heat.back.cause": "It resumes by itself as soon as {cause} is over.",
  "heat.back.any": "It resumes by itself as soon as {theMachine} is free.",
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

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** What weighs, in a word: the kind of work, else the name of the command, else the app that is not ours. */
function heatWhat(heat: HeatSnapshot, tr: Translate): string | null {
  if (heat.cause?.kind) return tr(`heat.cause.${heat.cause.kind}`);
  return heat.cause?.name ?? heat.outside ?? null;
}

const heatWaiting = (n: number, tr: Translate): string | null =>
  n > 1 ? tr("heat.waiting.many", { n }) : n === 1 ? tr("heat.waiting.one") : null;

/**
 * The signal: «Mac busy · build · ~4 min». Never the first part alone when anything is known: a load that is not ours
 * names its app, and with no end in sight it says how many things wait.
 */
export function heatSignal(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const head = capital(tr("heat.signal", { machine: heat.machine }));
  const known = [heatWhat(heat, tr), heatTimeLeft(heat.resumeAt, nowMs) ?? heatWaiting(heat.waiting ?? 0, tr)].filter(Boolean);
  return [head, ...(known.length > 0 ? known : [tr("heat.slower")])].join(" · ");
}

/** The line of a chat or card that waits: «Waits for the build · ~4 min». It says of itself, not of the computer. */
export function heatWait(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const kind = heat.cause?.kind;
  const lead = kind ? tr("heat.wait", { cause: tr(`heat.theCause.${kind}`) }) : tr("heat.waitAny", { theMachine: tr(`heat.theMachine.${heat.machine}`) });
  return [lead, heatTimeLeft(heat.resumeAt, nowMs)].filter(Boolean).join(" · ");
}

/** The explanation, one plain sentence each: what weighs and since when, what is held for it, when it goes on. */
export function heatExplained(heat: HeatSnapshot, nowMs: number, tr: Translate): string[] {
  const { cause, outside, waiting = 0 } = heat;
  const minutes = heat.causeSince ? Math.floor((nowMs - heat.causeSince) / 60_000) : 0;
  const since = minutes >= 1 ? tr("heat.whySince", { time: heatTimeLeft(nowMs + minutes * 60_000, nowMs)!.slice(1) }) : "";
  const what = cause?.project ? tr("heat.whyJob", { job: cause.name, project: cause.project }) : cause?.name ?? outside;
  const left = heatTimeLeft(heat.resumeAt, nowMs);
  const back = left ? tr("heat.back.time", { time: left.slice(1) })
    : cause?.kind ? tr("heat.back.cause", { cause: tr(`heat.theCause.${cause.kind}`) })
      : tr("heat.back.any", { theMachine: tr(`heat.theMachine.${heat.machine}`) });
  return [
    what ? tr("heat.why", { what, since }) : tr("heat.whyUnknown"),
    waiting === 0 ? tr("heat.held.none") : waiting === 1 ? tr("heat.held.one") : tr("heat.held.many", { n: waiting }),
    ...(waiting > 0 ? [back] : []),
  ];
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

/**
 * THE WORDS OF A HOT COMPUTER, from one place: the column row, the chat line and
 * the card line (client), and the top-bar menu (which reads them from
 * `GET /api/machine/heat`). Calm says nothing.
 */
import type { HeatCauseKind, HeatSnapshot, HeatWeight } from "./machine-heat";

export const HEAT_WORDS_IT: Record<string, string> = {
  "heat.signal": "{machine} carico", // allow-italian: the IT catalogue, read by client and server
  "heat.wait": "Aspetta {cause}", // allow-italian: the IT catalogue, read by client and server
  "heat.cause.compile": "compilazione", // allow-italian: the IT catalogue, read by client and server
  "heat.cause.check": "controllo", // allow-italian: the IT catalogue, read by client and server
  "heat.cause.test": "test", // allow-italian: the IT catalogue, read by client and server
  "heat.theCause.compile": "la compilazione", // allow-italian: the IT catalogue, read by client and server
  "heat.theCause.check": "il controllo", // allow-italian: the IT catalogue, read by client and server
  "heat.theCause.test": "i test", // allow-italian: the IT catalogue, read by client and server
  "heat.weight.agents": "agenti di Topics", // allow-italian: the IT catalogue, read by client and server
  "heat.weight.system.Mac": "macOS", // allow-italian: the IT catalogue, read by client and server
  "heat.weight.system.computer": "il sistema", // allow-italian: the IT catalogue, read by client and server
  "heat.line.chat": "1 chat in attesa", // allow-italian: the IT catalogue, read by client and server
  "heat.line.chats": "{n} chat in attesa", // allow-italian: the IT catalogue, read by client and server
  "heat.line.job": "1 lavoro in pausa", // allow-italian: the IT catalogue, read by client and server
  "heat.line.jobs": "{n} lavori in pausa", // allow-italian: the IT catalogue, read by client and server
  "heat.ends.compile": "finisce la compilazione", // allow-italian: the IT catalogue, read by client and server
  "heat.ends.check": "finisce il controllo", // allow-italian: the IT catalogue, read by client and server
  "heat.ends.test": "finiscono i test", // allow-italian: the IT catalogue, read by client and server
  "heat.ends.agents": "finisce un agente", // allow-italian: the IT catalogue, read by client and server
  "heat.ends.Mac": "il Mac si libera", // allow-italian: the IT catalogue, read by client and server
  "heat.ends.computer": "il computer si libera", // allow-italian: the IT catalogue, read by client and server
  "heat.freeIn": "Si libera fra {time}.", // allow-italian: the IT catalogue, read by client and server
  "heat.chats.one": "1 chat riprende da sola, i tuoi messaggi partono subito", // allow-italian: the IT catalogue, read by client and server
  "heat.chats.many": "{n} chat riprendono da sole, i tuoi messaggi partono subito", // allow-italian: the IT catalogue, read by client and server
  "heat.jobs.one": "1 lavoro in pausa riprende da solo", // allow-italian: the IT catalogue, read by client and server
  "heat.jobs.many": "{n} lavori in pausa riprendono da soli", // allow-italian: the IT catalogue, read by client and server
  "heat.slower": "va tutto più piano", // allow-italian: the IT catalogue, read by client and server
  "heat.waitAny": "Aspetta che {theMachine} si liberi", // allow-italian: the IT catalogue, read by client and server
  "heat.theMachine.Mac": "il Mac", // allow-italian: the IT catalogue, read by client and server
  "heat.theMachine.computer": "il computer", // allow-italian: the IT catalogue, read by client and server
  "heat.why": "Pesa di più {what}{since}.", // allow-italian: the IT catalogue, read by client and server
  "heat.whyJob": "{job} di {project}", // allow-italian: the IT catalogue, read by client and server
  "heat.whySince": ", da {time}", // allow-italian: the IT catalogue, read by client and server
  "heat.whyUnknown": "Nessun programma pesa più degli altri: è la somma di tutti.", // allow-italian: the IT catalogue, read by client and server
  "heat.held.none": "Non è fermo niente: va solo più piano.", // allow-italian: the IT catalogue, read by client and server
  "heat.chatsWhen": "Le chat partono una alla volta, quando {ends}.", // allow-italian: the IT catalogue, read by client and server
  "heat.jobsWhen": "I lavori in pausa riprendono quando {ends}.", // allow-italian: the IT catalogue, read by client and server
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
  "heat.weight.agents": "Topics agents",
  "heat.weight.system.Mac": "macOS",
  "heat.weight.system.computer": "the system",
  "heat.line.chat": "1 chat waiting",
  "heat.line.chats": "{n} chats waiting",
  "heat.line.job": "1 job paused",
  "heat.line.jobs": "{n} jobs paused",
  "heat.ends.compile": "the build ends",
  "heat.ends.check": "the check ends",
  "heat.ends.test": "the tests end",
  "heat.ends.agents": "an agent ends",
  "heat.ends.Mac": "the Mac is free",
  "heat.ends.computer": "the computer is free",
  "heat.freeIn": "Free in {time}.",
  "heat.chats.one": "1 chat resumes by itself, your messages start at once",
  "heat.chats.many": "{n} chats resume by themselves, your messages start at once",
  "heat.jobs.one": "1 paused job resumes by itself",
  "heat.jobs.many": "{n} paused jobs resume by themselves",
  "heat.slower": "everything is slower",
  "heat.waitAny": "Waits for {theMachine} to be free",
  "heat.theMachine.Mac": "the Mac",
  "heat.theMachine.computer": "the computer",
  "heat.why": "{what} weighs most{since}.",
  "heat.whyJob": "{job} of {project}",
  "heat.whySince": ", for {time}",
  "heat.whyUnknown": "No program stands out: it is all of them together.",
  "heat.held.none": "Nothing is held: it is only slower.",
  "heat.chatsWhen": "The chats start one at a time, when {ends}.",
  "heat.jobsWhen": "The paused jobs go on when {ends}.",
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

/** Who weighs most, by its name: a program has its own. */
function weightName({ kind, name }: HeatWeight, machine: HeatSnapshot["machine"], tr: Translate): string {
  if (kind === "program") return name;
  if (kind === "topics") return "Topics";
  if (kind === "agents") return tr("heat.weight.agents");
  return kind === "system" ? tr(`heat.weight.system.${machine}`) : tr(`heat.cause.${kind}`);
}

/** What weighs, in a word: the kind of work, else the name of the command, else whoever weighs most. */
function heatWhat(heat: HeatSnapshot, tr: Translate): string | null {
  if (heat.cause?.kind) return tr(`heat.cause.${heat.cause.kind}`);
  return heat.cause?.name ?? (heat.heaviest ? weightName(heat.heaviest, heat.machine, tr) : null);
}

/** What it means for the person, one sentence each: chats go on by themselves, paused commands too. */
function heatHeld({ waiting = 0, paused }: HeatSnapshot, tr: Translate): string[] {
  const say = (what: "chats" | "jobs", n: number) => (n === 0 ? [] : [n === 1 ? tr(`heat.${what}.one`) : tr(`heat.${what}.many`, { n })]);
  return [...say("chats", Math.max(0, waiting - paused.length)), ...say("jobs", paused.length)];
}

const signalOf = (heat: HeatSnapshot, tr: Translate, then: string | null | undefined): string => {
  const known = [heatWhat(heat, tr), then].filter(Boolean);
  return [capital(tr("heat.signal", { machine: heat.machine })), ...(known.length > 0 ? known : [tr("heat.slower")])].join(" · ");
};

/**
 * The signal of the top-bar menu, which has room and nothing to press: «Mac busy · Chrome · 8 chats resume by
 * themselves, your messages start at once». Never the first part alone when anything is known.
 */
export function heatSignal(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  return signalOf(heat, tr, heatHeld(heat, tr)[0] ?? heatTimeLeft(heat.resumeAt, nowMs));
}

/** What the held work starts after: a kind of the agents' work, or null when only the whole computer can say. */
function awaited(heat: HeatSnapshot): HeatCauseKind | "agents" | null {
  const kind = heat.cause ? heat.cause.kind : heat.heaviest?.kind;
  return kind === "compile" || kind === "check" || kind === "test" || kind === "agents" ? kind : null;
}

/**
 * The same in the few characters of the column: what weighs and until when, «Mac busy · build · ~4 min». With no
 * estimate it says who waits, «Mac busy · 2 chats waiting», never a made-up time. A press says what for.
 */
export function heatLine(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const left = heatTimeLeft(heat.resumeAt, nowMs);
  const { waiting = 0, paused } = heat;
  if (left || waiting === 0) return signalOf(heat, tr, left);
  const chats = Math.max(0, waiting - paused.length);
  const [what, n] = chats > 0 ? ["chat", chats] : ["job", paused.length];
  return `${capital(tr("heat.signal", { machine: heat.machine }))} · ${n === 1 ? tr(`heat.line.${what}`) : tr(`heat.line.${what}s`, { n })}`;
}

/** The line of a chat or card that waits: «Waits for the build · ~4 min». It says of itself, not of the computer. */
export function heatWait(heat: HeatSnapshot, nowMs: number, tr: Translate): string {
  const kind = heat.cause?.kind;
  const lead = kind ? tr("heat.wait", { cause: tr(`heat.theCause.${kind}`) }) : tr("heat.waitAny", { theMachine: tr(`heat.theMachine.${heat.machine}`) });
  return [lead, heatTimeLeft(heat.resumeAt, nowMs)].filter(Boolean).join(" · ");
}

/** The explanation, one plain sentence each: what it means for the person, what weighs and since when, when it goes on. */
export function heatExplained(heat: HeatSnapshot, nowMs: number, tr: Translate): string[] {
  const { cause, heaviest, waiting = 0 } = heat;
  const minutes = heat.causeSince ? Math.floor((nowMs - heat.causeSince) / 60_000) : 0;
  const since = minutes >= 1 ? tr("heat.whySince", { time: heatTimeLeft(nowMs + minutes * 60_000, nowMs)!.slice(1) }) : "";
  const job = cause?.project ? tr("heat.whyJob", { job: cause.name, project: cause.project }) : cause?.name;
  const what = job ?? (heaviest && weightName(heaviest, heat.machine, tr));
  const held = heatHeld(heat, tr);
  const left = heatTimeLeft(heat.resumeAt, nowMs);
  const ends = tr(`heat.ends.${awaited(heat) ?? heat.machine}`);
  return [
    ...(held.length > 0 ? held.map((line) => `${line}.`) : [tr("heat.held.none")]),
    what ? tr("heat.why", { what, since }) : tr("heat.whyUnknown"),
    ...(left ? [tr("heat.freeIn", { time: left })] : waiting > 0 ? [tr(waiting > heat.paused.length ? "heat.chatsWhen" : "heat.jobsWhen", { ends })] : []),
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

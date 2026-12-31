/**
 * server/routes/task-patch.ts — la lettura del body di `PATCH .../tasks/:id`.
 *
 * LA REGOLA: un campo che la rotta non sa applicare non si ignora. O si
 * applica, o si risponde 400 dicendo quale campo e perché. Il silenzio è la
 * peggiore delle tre, perché è indistinguibile dal successo: chi chiama crede
 * di aver fatto, e non ha modo di accorgersene se non rileggendo la riga.
 *
 * Misurato il 12/08/2026, archiviando una card a mano:
 *   PATCH /api/boards/:p/tasks/:id {"archived":true}  →  200 OK
 *   SELECT archived FROM tasks WHERE id = ...         →  0
 * Stesso guasto già visto su `previewImage` (accettato, scartato dal filtro,
 * card senza anteprima con un 200 in mano). L'archiviazione vera resta il
 * `DELETE` sulla stessa risorsa: qui si chiude il buco, non si sposta il gesto.
 *
 * Ogni chiave che le due rotte sanno applicare sta nelle tabelle qui sotto.
 * Una chiave fuori tabella, o dentro ma col tipo sbagliato, è un 400 che la
 * nomina. Il rifiuto è TOTALE: mezza patch applicata sarebbe di nuovo un esito
 * che nessuno ha chiesto.
 */
import { TASK_STATUSES } from "../../shared/board";
import { ASK_CLASSES, askClassRefusal, parseAskClass, restartAskRefusal, type AskClass } from "../../shared/ask-class";
import type { UpdateTaskPatch } from "../services/tasks";
import { parseRequires } from "../services/machine-capabilities";
import { askOptionsRefusal, unansweredAskRefusal } from "../services/tasks/ask-options";

/**
 * I DOMINI CHIUSI, detti a parole, in un posto solo.
 *
 * Misurato il 13/08/2026: `PATCH {"priority": 9}` rispondeva
 *   500 {"error":"CHECK constraint failed: priority BETWEEN 0 AND 4"}
 * Due guasti in una riga. Il codice: un valore fuori dominio è colpa di chi
 * chiama, quindi 400 — un 500 dice «il server è rotto» e manda a cercare nel
 * posto sbagliato. E il messaggio: era il testo grezzo di SQLite che affiorava
 * fino al client, leggibile solo da chi sa che esiste un CHECK.
 *
 * Queste righe le leggono in DUE: il lettore alla porta, che ferma il valore
 * prima del DB, e `checkConstraintBody`, che traduce una violazione arrivata
 * comunque al DB (una scrittura da un'altra porta). Una regola sola, due usi:
 * se il dominio cambia, cambia qui e le due risposte restano d'accordo.
 */
const PRIORITY_MIN = 0;
const PRIORITY_MAX = 4;
const PRIORITY_RULE = `priority ammette un intero da ${PRIORITY_MIN} a ${PRIORITY_MAX}`;
const STATUS_RULE = `status ammette uno di: ${TASK_STATUSES.join(", ")}`;

/** Il valore da scrivere, o il motivo per cui questo campo non si sa applicare. */
export type FieldRead = { ok: true; value: unknown } | { ok: false; reason: string };

const ok = (value: unknown): FieldRead => ({ ok: true, value });
const no = (reason: string): FieldRead => ({ ok: false, reason });

/** Il tipo come lo direbbe un umano, per scriverlo nel messaggio di rifiuto. */
function kindOf(raw: unknown): string {
  if (raw === null) return "null";
  if (Array.isArray(raw)) return "array";
  return typeof raw;
}

const asString = (raw: unknown): FieldRead =>
  typeof raw === "string" ? ok(raw) : no(`atteso string, ricevuto ${kindOf(raw)}`);

/** A class of `human_ask` (`shared/ask-class.ts`), or null to clear it. */
const asAskClassOrNull = (raw: unknown): FieldRead => {
  if (raw === null) return ok(null);
  const cls = parseAskClass(raw);
  return cls ? ok(cls) : no(`expected one of: ${ASK_CLASSES.join(", ")}`);
};

/** The answers beside a `human_ask` (`ask-options.ts`, which judges how many and how long), or null to clear them. */
const asOptionListOrNull = (raw: unknown): FieldRead =>
  raw === null ? ok(null)
    : Array.isArray(raw) && raw.every((o) => typeof o === "string") ? ok(raw)
    : no(`expected a list of strings, got ${kindOf(raw)}`);

/** Titolo: una stringa che non sia bianca. Un titolo vuoto cancellerebbe la card. */
const asTitle = (raw: unknown): FieldRead =>
  typeof raw !== "string" ? no(`atteso string, ricevuto ${kindOf(raw)}`)
    : raw.trim() ? ok(raw) : no("il titolo non può essere vuoto");

const asStringOrNull = (raw: unknown): FieldRead =>
  raw === null || typeof raw === "string" ? ok(raw) : no(`atteso string o null, ricevuto ${kindOf(raw)}`);

/** Riferimento a un altro task: id non vuoto, oppure `null`/`""` per staccarlo. */
const asRefOrNull = (raw: unknown): FieldRead =>
  raw === null ? ok(null)
    : typeof raw === "string" ? ok(raw ? raw : null)
      : no(`atteso id (string) o null, ricevuto ${kindOf(raw)}`);

const asNumber = (raw: unknown): FieldRead =>
  typeof raw === "number" && Number.isFinite(raw) ? ok(raw) : no(`atteso number, ricevuto ${kindOf(raw)}`);

const asBoolean = (raw: unknown): FieldRead =>
  typeof raw === "boolean" ? ok(raw) : no(`atteso boolean, ricevuto ${kindOf(raw)}`);

/** MACHINE-20: a list of capability tokens, or null to go back to undeclared. */
const asRequires = (raw: unknown): FieldRead => {
  const parsed = parseRequires(raw);
  return parsed.ok ? ok(parsed.value) : no(parsed.error);
};

/** AICTRL-01: null clears back to "never set explicitly". */
const asBooleanOrNull = (raw: unknown): FieldRead =>
  raw === null || typeof raw === "boolean" ? ok(raw) : no(`atteso boolean o null, ricevuto ${kindOf(raw)}`);

/** Priorità: intero dentro il dominio. Fuori dominio è un 400 che dice il range. */
const asPriority = (raw: unknown): FieldRead => {
  const read = asNumber(raw);
  if (!read.ok) return read;
  const n = read.value as number;
  if (!Number.isInteger(n)) return no(`${PRIORITY_RULE}, ricevuto ${n}`);
  return n >= PRIORITY_MIN && n <= PRIORITY_MAX ? ok(n) : no(`${PRIORITY_RULE}, ricevuto ${n}`);
};

/**
 * An instant in the past, as `now()` writes it: `YYYY-MM-DDTHH:MM:SS(.sss)Z`.
 * Kept verbatim, so the date put back is byte for byte the one that was lost.
 */
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const asPastIsoUtc = (raw: unknown): FieldRead => {
  const read = asString(raw);
  if (!read.ok) return read;
  const s = read.value as string;
  const t = Date.parse(s);
  if (!ISO_UTC_RE.test(s) || Number.isNaN(t)) return no(`attesa una data ISO in UTC (2026-07-14T09:30:00.000Z), ricevuto "${s}"`);
  return t <= Date.now() ? ok(s) : no(`una data di chiusura non sta nel futuro, ricevuto "${s}"`);
};

/**
 * The scheduled run that works the card outside Topics: `{ by, at }`, with `by`
 * a non-blank name and `at` an ISO instant or null. `null` clears it.
 */
const asScheduled = (raw: unknown): FieldRead => {
  if (raw === null) return ok(null);
  if (typeof raw !== "object" || Array.isArray(raw)) return no(`atteso { by, at } o null, ricevuto ${kindOf(raw)}`);
  const { by, at } = raw as { by?: unknown; at?: unknown };
  if (typeof by !== "string" || !by.trim()) return no("scheduled.by: serve un nome");
  if (at != null && (typeof at !== "string" || Number.isNaN(Date.parse(at)))) return no("scheduled.at: attesa una data ISO o null");
  return ok({ by: by.trim().slice(0, 60), at: at ? new Date(at as string).toISOString() : null });
};

const AUTO_MERGE_INTENTS = ["board", "yes", "no"] as const;
/** Per-card "follow the board / yes / no": a closed domain of three values. */
const asAutoMergeIntent = (raw: unknown): FieldRead => {
  const read = asString(raw);
  if (!read.ok) return read;
  const v = read.value as string;
  return (AUTO_MERGE_INTENTS as readonly string[]).includes(v) ? ok(v) : no(`expected one of: ${AUTO_MERGE_INTENTS.join(", ")}, got "${v}"`);
};

/** Stato: uno dei cinque della board. */
const asStatus = (raw: unknown): FieldRead => {
  const read = asString(raw);
  if (!read.ok) return read;
  const s = read.value as string;
  return (TASK_STATUSES as readonly string[]).includes(s) ? ok(s) : no(`${STATUS_RULE}, ricevuto "${s}"`);
};

interface FieldSpec {
  /** Dove finisce nel patch del service. */
  to: keyof UpdateTaskPatch;
  read: (raw: unknown) => FieldRead;
}

/**
 * I due nomi di uno stesso campo convivono nei prompt e nei client (il
 * protocollo insegna camelCase, gli schemi MCP usano snake_case). Accettarne
 * uno solo riaprirebbe il buco dal lato del nome, che è esattamente come
 * `previewImage` si era già perso una volta.
 */
const HUMAN_FIELDS: Record<string, FieldSpec> = {
  status: { to: "status", read: asStatus },
  priority: { to: "priority", read: asPriority },
  assignee: { to: "assignedTo", read: asStringOrNull },
  text: { to: "text", read: asTitle },
  description: { to: "description", read: asStringOrNull },
  bar: { to: "bar", read: asStringOrNull },
  source: { to: "createdSource", read: asStringOrNull },
  createdSource: { to: "createdSource", read: asStringOrNull },
  created_source: { to: "createdSource", read: asStringOrNull },
  channelTopicId: { to: "channelTopicId", read: asStringOrNull },
  channel_topic_id: { to: "channelTopicId", read: asStringOrNull },
  kanbanOrder: { to: "kanbanOrder", read: asNumber },
  dueDate: { to: "dueDate", read: asStringOrNull },
  scheduled: { to: "scheduled", read: asScheduled },
  // «Rimanda a»: the card's wake instant. The future/ISO check lives in the
  // service (it needs `now()` too, for the test clock) — here it is just text.
  wakeAt: { to: "wakeAt", read: asStringOrNull },
  wake_at: { to: "wakeAt", read: asStringOrNull },
  outputUrl: { to: "outputUrl", read: asStringOrNull },
  output_url: { to: "outputUrl", read: asStringOrNull },
  summary: { to: "summary", read: asString },
  model: { to: "model", read: asStringOrNull },
  // AICTRL-01: routes execution through Topics when the provider allows it;
  // null falls back to "never set explicitly" (legacy fallback).
  topicsRouting: { to: "topicsRouting", read: asBooleanOrNull },
  // WHICH MACHINE runs this card (KANBAN-76). Empty or null means "here", and
  // that is a value a person sets on purpose (there is no `auto` node), so it
  // reads like a reference that can be detached. The route checks the id
  // against `machines`: a name this board does not know would park the card on
  // a machine that will never answer.
  machineId: { to: "machineId", read: asRefOrNull },
  machine_id: { to: "machineId", read: asRefOrNull },
  // "This Mac only": the overflow dispatch never moves the card elsewhere.
  stayLocal: { to: "stayLocal", read: asBoolean },
  // Per-card auto-merge override ("follow the board" / "yes" / "no");
  // human-only, same reasoning as `stayLocal` just above: an agent does not
  // get to grant itself (or deny itself) its own card's automatic land.
  autoMergeIntent: { to: "autoMergeIntent", read: asAutoMergeIntent },
  auto_merge_intent: { to: "autoMergeIntent", read: asAutoMergeIntent },
  // Why a permanent (no `stayLocalUntil`) pin holds — recorded on the thread
  // by `tasks.ts`'s update path, not applied here by itself.
  stayLocalReason: { to: "stayLocalReason", read: asStringOrNull },
  blockedByTaskId: { to: "blockedByTaskId", read: asRefOrNull },
  reuseBlockerContext: { to: "reuseBlockerContext", read: asBoolean },
  planFirst: { to: "planFirst", read: asBoolean },
  requires: { to: "requires", read: asRequires },
  parentTaskId: { to: "parentTaskId", read: asRefOrNull },
  parent_task_id: { to: "parentTaskId", read: asRefOrNull },
  // Only on an ARCHIVED done card: the service refuses it anywhere else
  // (card 600feca6, the 49 cards archiving put back in backlog).
  completedAt: { to: "completedAt", read: asPastIsoUtc },
  completed_at: { to: "completedAt", read: asPastIsoUtc },
  // The workflow column (`shared/workflow.ts`); the service checks it against
  // the board's workflow, which this reader does not know.
  stage: { to: "stage", read: asStringOrNull },
  humanAsk: { to: "humanAsk", read: asStringOrNull },
  human_ask: { to: "humanAsk", read: asStringOrNull },
  humanAskClass: { to: "humanAskClass", read: asAskClassOrNull },
  human_ask_class: { to: "humanAskClass", read: asAskClassOrNull },
  humanAskOptions: { to: "humanAskOptions", read: asOptionListOrNull },
  human_ask_options: { to: "humanAskOptions", read: asOptionListOrNull },
  humanAskOpen: { to: "humanAskOpen", read: asBoolean },
  human_ask_open: { to: "humanAskOpen", read: asBoolean },
};

/**
 * La superficie AGENTE è più stretta di proposito: ordine in colonna, modello,
 * dipendenze, piano e annidamento sono leve dell'umano sulla board. Prima
 * erano scartate in silenzio, che le faceva sembrare disponibili; ora dicono
 * di non esserlo.
 */
const AGENT_FIELDS: Record<string, FieldSpec> = {
  status: { to: "status", read: asStatus },
  priority: { to: "priority", read: asPriority },
  assignee: { to: "assignedTo", read: asStringOrNull },
  text: { to: "text", read: asTitle },
  description: { to: "description", read: asStringOrNull },
  bar: { to: "bar", read: asStringOrNull },
  source: { to: "createdSource", read: asStringOrNull },
  createdSource: { to: "createdSource", read: asStringOrNull },
  created_source: { to: "createdSource", read: asStringOrNull },
  outputUrl: { to: "outputUrl", read: asStringOrNull },
  output_url: { to: "outputUrl", read: asStringOrNull },
  // Scripts that sync timed runs (task-sync) write with the agent token.
  scheduled: { to: "scheduled", read: asScheduled },
  wakeAt: { to: "wakeAt", read: asStringOrNull },
  wake_at: { to: "wakeAt", read: asStringOrNull },
  // THE DELIVERY IN WORDS, which the agent sends together with
  // `status: 'review'`. Not a task field: the service writes it into the thread
  // as a `kind: 'delivery'` comment, and without it review is refused.
  summary: { to: "summary", read: asString },
  // A delivery may carry the question for the person. Which stages an agent
  // may name is the service's rule (`update`), not this reader's.
  stage: { to: "stage", read: asStringOrNull },
  humanAsk: { to: "humanAsk", read: asStringOrNull },
  human_ask: { to: "humanAsk", read: asStringOrNull },
  humanAskClass: { to: "humanAskClass", read: asAskClassOrNull },
  human_ask_class: { to: "humanAskClass", read: asAskClassOrNull },
  humanAskOptions: { to: "humanAskOptions", read: asOptionListOrNull },
  human_ask_options: { to: "humanAskOptions", read: asOptionListOrNull },
  humanAskOpen: { to: "humanAskOpen", read: asBoolean },
  human_ask_open: { to: "humanAskOpen", read: asBoolean },
  // The one exception to the narrower agent surface above: a future step is a
  // card wired with `blockedByTaskId`, never a promise in a comment
  // (`buildKickoff`, docs/board-protocol.md). Without this an agent could
  // create the dependent card but never attach the link after the fact
  // (review feedback, 26/11, point 4).
  blockedByTaskId: { to: "blockedByTaskId", read: asRefOrNull },
  // What the card needs from the machine (MACHINE-20): the agent that framed the work declares it.
  requires: { to: "requires", read: asRequires },
};

const PREVIEW_KEYS = ["previewImage", "preview_image"];

export type PatchScope = "human" | "agent";

export interface PatchFieldError { field: string; reason: string }

export type ParsedTaskPatch =
  | { ok: true; patch: UpdateTaskPatch }
  | { ok: false; errors: PatchFieldError[] };

/**
 * Campi che ESISTONO sul task ma che questa rotta non cambia: il rifiuto dice
 * dove si fa davvero quel gesto, invece di un generico "chiave sconosciuta".
 */
const REDIRECTED: Record<string, string> = {
  archived: "la PATCH non archivia. DELETE sulla stessa risorsa archivia, POST .../restore riporta indietro",
  archivedAt: "la PATCH non archivia. DELETE sulla stessa risorsa archivia, POST .../restore riporta indietro",
  id: "l'id di un task non si cambia",
  projectId: "il progetto di un task non si cambia da qui",
  project_id: "il progetto di un task non si cambia da qui",
  createdAt: "campo di sola lettura",
  updatedAt: "campo di sola lettura",
  dispatchState: "lo stato di dispatch lo scrive il dispatcher",
  deliveryBranch: "il ramo di consegna lo scrive il sistema al passaggio in review",
  landingState: "l'esito del land lo scrive il sistema",
};

/**
 * Legge il body di una PATCH sul task. `readPreview` arriva dalla rotta perché
 * l'anteprima ha due cancelli che vivono lì (allowlist dei path e tipo
 * mostrabile): qui interessa solo che un path rifiutato diventi un errore
 * NOMINATO invece di sparire. With `reservedAskClasses` (a setting) set, a
 * `human_ask` without a valid class is a 400.
 */
export function parseTaskPatch(
  body: unknown,
  scope: PatchScope,
  readPreview: (raw: unknown) => FieldRead,
  reservedAskClasses: readonly AskClass[] = [],
): ParsedTaskPatch {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, errors: [{ field: "body", reason: `expected a JSON object, got ${kindOf(body)}` }] };
  }
  const known = scope === "human" ? HUMAN_FIELDS : AGENT_FIELDS;
  const errors: PatchFieldError[] = [];
  const patch: Record<string, unknown> = {};

  for (const [key, raw] of Object.entries(body as Record<string, unknown>)) {
    if (raw === undefined) continue; // non arriva da JSON, ma un chiamante in-process sì
    if (PREVIEW_KEYS.includes(key)) {
      const read = readPreview(raw);
      if (read.ok) patch.previewImage = read.value;
      else errors.push({ field: key, reason: read.reason });
      continue;
    }
    const spec = known[key];
    if (!spec) {
      const redirect = REDIRECTED[key];
      if (redirect) errors.push({ field: key, reason: redirect });
      else if (HUMAN_FIELDS[key]) errors.push({ field: key, reason: "board field, not applicable from this route" });
      else errors.push({ field: key, reason: "unknown field" });
      continue;
    }
    const read = spec.read(raw);
    if (read.ok) patch[spec.to] = read.value;
    else errors.push({ field: key, reason: read.reason });
  }

  const noClass = askClassRefusal(patch.humanAsk, patch.humanAskClass, reservedAskClasses);
  if (noClass) errors.push({ field: "human_ask_class", reason: noClass });
  const restartAsk = restartAskRefusal(patch.humanAsk);
  if (restartAsk) errors.push({ field: "human_ask", reason: restartAsk });
  const badOptions = askOptionsRefusal(patch.humanAskOptions as string[] | null | undefined, patch.humanAsk as string | null | undefined);
  if (badOptions) errors.push({ field: "human_ask_options", reason: badOptions });
  // A person writing a question on the board is asking themselves or an agent: only an agent's is held to it.
  const unanswered = scope === "agent" ? unansweredAskRefusal(patch.humanAsk, patch.humanAskClass, patch.humanAskOptions, patch.humanAskOpen) : null;
  if (unanswered) errors.push({ field: "human_ask_options", reason: unanswered });
  // A declaration to this reader, not a fact about the card.
  delete patch.humanAskOpen;
  if (errors.length) return { ok: false, errors };
  return { ok: true, patch: patch as UpdateTaskPatch };
}

/** Corpo della risposta 400: il messaggio nomina OGNI campo e il suo perché. */
export function unapplicableFieldsBody(errors: PatchFieldError[]): {
  error: string; code: string; fields: string[];
} {
  return {
    error: errors.map((e) => `${e.field}: ${e.reason}`).join("; "),
    code: "unapplicable_field",
    fields: errors.map((e) => e.field),
  };
}

/**
 * La SECONDA rete, per una violazione che il lettore alla porta non ha visto:
 * una scrittura che entra da un'altra rotta, o un dominio che qualcuno stringe
 * nella migration senza toccare questo file.
 *
 * Vale la stessa lettura: il valore lo ha scelto chi chiama, quindi 400. E il
 * testo di SQLite non esce di qui: contiene l'espressione del vincolo, cioè
 * una riga di schema che il client non ha e non può interpretare. Al suo posto
 * va la regola detta a parole.
 */
const CHECK_RULES: { field: string; expr: RegExp; rule: string }[] = [
  { field: "priority", expr: /\bpriority\b/, rule: PRIORITY_RULE },
  { field: "status", expr: /\bstatus\b\s+IN\b[^)]*'todo'/i, rule: STATUS_RULE },
];

/** Il messaggio di SQLite per un CHECK: `CHECK constraint failed: <espressione>`. */
const CHECK_FAILED_RE = /CHECK constraint failed:\s*(.*)/i;

/**
 * Traduce una violazione di CHECK nel corpo di un 400, o `null` se l'errore è
 * un altro (e allora resta un 500: quello sì che è il server rotto).
 */
export function checkConstraintBody(e: unknown): { error: string; code: string; fields: string[] } | null {
  const message = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const code = (e as { code?: unknown } | null)?.code;
  const matched = CHECK_FAILED_RE.exec(message);
  if (!matched && code !== "SQLITE_CONSTRAINT_CHECK") return null;
  const expr = matched?.[1] ?? "";
  const known = CHECK_RULES.find((r) => r.expr.test(expr));
  return {
    // Senza una regola nota resta comunque un valore fuori da un insieme
    // chiuso: si dice quello, non l'SQL che lo ha rifiutato.
    error: known ? known.rule : "valore fuori dal dominio ammesso per questo campo",
    code: "invalid_input",
    fields: known ? [known.field] : [],
  };
}

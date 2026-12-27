// composerMemory — da dove parte una chat quando apre il composer.
//
// Le scelte del composer (provider/modello, tier di effort) sono per-chat: sul
// topic reale le tiene il server, sulla BOZZA (`draft:<uuid>`, che sul server
// non esiste ancora) le tiene questo dispositivo. Sopra le due c'è una terza
// memoria, l'ULTIMA scelta fatta su qualunque chat: è quella che una chat NUOVA
// eredita, cosi' scegliere Codex una volta non va rifatto a ogni nuova chat.
//
// Perché qui e non dentro ChatPane: la regola ha tre ingressi (il topic, la
// chiave della bozza, l'ultima scelta) e due casi che si erano gia' sbagliati
// una volta — la bozza che si azzerava e il "torna al default" che lasciava in
// memoria il modello vecchio. Fuori dal componente si prova con un finto
// storage, dentro no.

import { EFFORT_TIERS } from '../../../shared/effort';
import { draftBirth } from '../state/draftPane';

/** Selezione provider+modello. Vale solo COMPLETA: un provider senza modello
 *  non è un override, è il default di quel provider (lo risolve il picker). */
export interface ProviderSelection {
  provider: string;
  model: string;
}

/** Il minimo di `Storage` che serve qui — cosi' i test passano un oggetto. */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const LAST_PROVIDER_KEY = 'providerOverride:last';
const LAST_EFFORT_KEY = 'effort:last';

export function providerOverrideKey(topicId: string): string {
  return `providerOverride:${topicId}`;
}

/** A draft's «Automatico» within one engine: the provider alone, no model
 *  (model-selector revision §3.7). Kept apart from the override, which is
 *  always complete. */
export function providerOnlyKey(topicId: string): string {
  return `providerOnly:${topicId}`;
}

export function effortKey(topicId: string): string {
  return `effort:${topicId}`;
}

export function autonomyKey(topicId: string): string {
  return `autonomy:${topicId}`;
}

export function isDraftTopicId(topicId: string): boolean {
  return topicId.startsWith('draft:');
}

/** localStorage quando c'è ed è concesso, altrimenti un buco nero silenzioso:
 *  in incognito o con lo storage negato `getItem` lancia, e una chat che non
 *  parte perché non ha potuto RICORDARE sarebbe il peggiore dei baratti. */
export function safeStore(): KeyValueStore {
  return {
    getItem(key) {
      try { return localStorage.getItem(key); } catch { return null; }
    },
    setItem(key, value) {
      try { localStorage.setItem(key, value); } catch { /* storage negato */ }
    },
    removeItem(key) {
      try { localStorage.removeItem(key); } catch { /* storage negato */ }
    },
  };
}

function parseSelection(raw: string | null): ProviderSelection | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const { provider, model } = parsed as Record<string, unknown>;
    if (typeof provider !== 'string' || typeof model !== 'string') return null;
    if (!provider || !model) return null;
    return { provider, model };
  } catch {
    return null;
  }
}

/** L'ultima selezione fatta su qualunque chat, se leggibile. */
export function readLastProviderSelection(store: KeyValueStore): ProviderSelection | null {
  return parseSelection(store.getItem(LAST_PROVIDER_KEY));
}

/** Registra la scelta appena fatta come memoria per le chat nuove.
 *  `null` (= torna al default dell'app) CANCELLA la memoria: è una scelta come
 *  le altre, e tenere il modello vecchio farebbe resuscitare nella chat dopo
 *  quello che qui si è appena tolto. */
export function rememberProviderSelection(store: KeyValueStore, next: ProviderSelection | null): void {
  if (next) store.setItem(LAST_PROVIDER_KEY, JSON.stringify(next));
  else store.removeItem(LAST_PROVIDER_KEY);
}

export function readLastEffort(store: KeyValueStore): string | null {
  const raw = store.getItem(LAST_EFFORT_KEY);
  return raw || null;
}

export function rememberEffort(store: KeyValueStore, next: string | null): void {
  if (next) store.setItem(LAST_EFFORT_KEY, next);
  else store.removeItem(LAST_EFFORT_KEY);
}


/** Con cosa parte il picker su questa pane.
 *  Ordine: quello che il topic PERSISTE (server) → la scelta fatta su questa
 *  bozza → l'ultima scelta fatta altrove. Gli ultimi due valgono solo per le
 *  bozze: una chat vecchia che non ha mai scelto un modello resta sul default
 *  dell'app, non si prende quello di una chat aperta ieri. */
export function seedProviderOverride(args: {
  topicId: string;
  topicProvider?: string | null;
  topicModel?: string | null;
  store: KeyValueStore;
}): ProviderSelection | null {
  const { topicId, topicProvider, topicModel, store } = args;
  if (topicProvider && topicModel) return { provider: topicProvider, model: topicModel };
  if (!isDraftTopicId(topicId)) return null;
  // A draft that chose an engine with no model of its own does not inherit
  // the last choice made elsewhere: it made one.
  if (store.getItem(providerOnlyKey(topicId))) return null;
  const own = store.getItem(providerOverrideKey(topicId));
  // The default, chosen on purpose for this draft (`writeDraftPicks`).
  if (own === 'null') return null;
  return parseSelection(own) ?? readLastProviderSelection(store);
}

/** The model and the effort one chat is asked to start with; null = the default. */
export interface ChatPicks {
  provider: ProviderSelection | null;
  /** An engine with no model of its own; `provider` is null then. */
  only?: string | null;
  effort: string | null;
}

/** What was chosen beside the new-tab field; a part left out was not touched,
 *  null is the default asked for. */
export interface WhoAnswers { model?: Pick<ChatPicks, 'provider' | 'only'>; effort?: string | null }

/** What the chat is asked to start with; nothing when nothing was chosen, and it is born as any other. */
export function picksOf({ model, effort }: WhoAnswers, projectPath: string | undefined, from: KeyValueStore = safeStore()): ChatPicks | undefined {
  if (!model && effort === undefined) return undefined;
  // A chat of a project follows its profile, never the last choice made elsewhere.
  const store = projectPath ? null : from;
  return {
    ...(model ?? { provider: store && readLastProviderSelection(store) }),
    effort: effort === undefined ? store && readLastEffort(store) : effort,
  };
}

/** What was picked beside the new-tab field, for the chat born from it alone:
 *  the draft's own memory, and never the last choice new chats inherit. */
export function writeDraftPicks(store: KeyValueStore, draftId: string, picks: ChatPicks): void {
  if (picks.only) store.setItem(providerOnlyKey(draftId), picks.only);
  else store.removeItem(providerOnlyKey(draftId));
  store.setItem(providerOverrideKey(draftId), JSON.stringify(picks.provider));
  store.setItem(effortKey(draftId), picks.effort ?? '');
}

/** The part of a create request that makes a chat born with its model and its
 *  effort, so its first turn already runs on them. An effort the route does not
 *  know is left out: it refuses the whole chat over it. */
export function bornWith({ provider, only, effort }: ChatPicks): { provider?: string; model?: string; effort?: string } {
  return {
    ...(provider ? { provider: provider.provider, model: provider.model } : only ? { provider: only } : {}),
    ...(effort && (EFFORT_TIERS as readonly string[]).includes(effort) ? { effort } : {}),
  };
}

/** The same, for a draft about to become a chat. */
function draftBornWith(draftId: string, store: KeyValueStore = safeStore()): { provider?: string; model?: string; effort?: string } {
  return bornWith({
    provider: seedProviderOverride({ topicId: draftId, store }),
    only: seedProviderOnly({ topicId: draftId, store }),
    effort: seedEffort({ topicId: draftId, store }),
  });
}

draftBirth.read = draftBornWith;

/** The engine a chat runs with no model of its own (`{provider, model: null}`):
 *  what the topic persists, else what this draft chose. */
export function seedProviderOnly(args: {
  topicId: string;
  topicProvider?: string | null;
  topicModel?: string | null;
  store: KeyValueStore;
}): string | null {
  const { topicId, topicProvider, topicModel, store } = args;
  if (!isDraftTopicId(topicId)) return topicProvider && !topicModel ? topicProvider : null;
  return store.getItem(providerOnlyKey(topicId)) || null;
}

/** Stesso ordine per il tier di effort. */
export function seedEffort(args: {
  topicId: string;
  topicEffort?: string | null;
  store: KeyValueStore;
}): string | null {
  const { topicId, topicEffort, store } = args;
  if (topicEffort) return topicEffort;
  if (!isDraftTopicId(topicId)) return null;
  const own = store.getItem(effortKey(topicId));
  // Empty = the default, chosen on purpose for this draft.
  return own === null ? readLastEffort(store) : own || null;
}

/** Same precedence for the autonomy level ("Free" mode and the others). */
export function seedAutonomy(args: {
  topicId: string;
  topicAutonomy?: string | null;
  store: KeyValueStore;
}): string | null {
  const { topicId, topicAutonomy, store } = args;
  if (topicAutonomy) return topicAutonomy;
  if (!isDraftTopicId(topicId)) return null;
  // No fallback to the last used level: the picker is gone from the composer,
  // so a stale choice could not be seen nor cleared and skipped the default.
  return store.getItem(autonomyKey(topicId)) || null;
}

/** Due selezioni sono la stessa cosa? Serve a NON ricreare l'oggetto di stato
 *  quando il valore non è cambiato: un riseed che assegna `{...}` nuovo a ogni
 *  render è un ciclo di render, non un aggiornamento. */
export function sameSelection(a: ProviderSelection | null, b: ProviderSelection | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.provider === b.provider && a.model === b.model;
}

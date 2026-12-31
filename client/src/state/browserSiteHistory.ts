/**
 * browserSiteHistory — lo storico GLOBALE dei siti visitati nel browser
 * dell'app, cioè la materia prima della pagina Nuovo Tab.
 *
 * Non sostituisce `useBrowserHistory`, che è un'altra cosa: quello è l'elenco
 * degli indirizzi di UNA pane (il menu a tendina della toolbar), per-topic e
 * ordinato per ultima visita. Qui invece si tiene UNA voce per SITO, valida per
 * tutta l'app, con quante volte ci si è passati e quando. È la differenza fra
 * «dove sono stato in questa scheda» e «quali sono i miei siti».
 *
 * Perché per host e non per pagina: le griglie dei siti più visitati che
 * funzionano mostrano otto DESTINAZIONI diverse. Tenendo le pagine, chi lavora
 * su una issue vedrebbe otto riquadri dello stesso dominio, che è un elenco
 * inutile con l'aspetto di una griglia. Della pagina si conserva comunque
 * l'ultimo indirizzo visitato del sito, che è quello su cui il riquadro porta.
 *
 * ORDINAMENTO (frecency): visite pesate dalla freschezza, come in Firefox. Il
 * solo conteggio incorona per mesi un sito abbandonato la settimana scorsa; la
 * sola recenza fa ballare la griglia a ogni visita di passaggio. I pesi stanno
 * in `RECENCY_WEIGHTS`, a scaglioni: sono una scelta, non una formula continua,
 * e a scaglioni si legge cosa succede a un sito che non si apre da un mese.
 *
 * Magazzino: localStorage (una chiave sola, tutta l'app). Con storage assente o
 * pieno lo store resta in memoria e l'interfaccia funziona lo stesso.
 *
 * TWO VIEWS, ONE SOURCE. Next to the sites this module also keeps the list
 * of visited PAGES, in time order: it is the "history" in the sense a
 * browser means it, and it is the navigation counterpart of the history of
 * closed tabs (`closedTabRecord`). The two lists are born of the same call
 * (`recordSiteVisit`), and that is the point: a second entry point would
 * mean one path that records the visit and another one that forgets it,
 * that is to say two histories that contradict each other. The site answers
 * "which sites are mine", the page answers "where have I been", and whoever
 * deletes a site carries both of them away.
 */

import { createThrottledLocalWriter } from '../lib/throttledLocalWrite';
import { siteHostOf } from '../lib/browserForgetSite';
import { carriesSecret } from '../lib/urlSecrets';

export interface SiteEntry {
  /** L'host, chiave della voce. Minuscolo, senza `www.`. */
  host: string;
  /** L'ultimo indirizzo visitato su questo sito: è dove porta il riquadro. */
  url: string;
  /** Titolo dell'ultima pagina vista lì. Può essere vuoto. */
  title: string;
  /** Favicon dichiarata dall'ultima pagina vista lì. Può essere vuota. */
  favicon: string;
  /** Quante visite distinte (vedi `VISIT_DEDUPE_MS`). The person's own. */
  visits: number;
  /** The agents' visits, which weigh less (`AGENT_WEIGHT`). */
  agentVisits?: number;
  /** Epoch ms dell'ultima visita. */
  lastVisit: number;
}

/** A visited PAGE: one row of the navigation history. */
export interface PageVisit {
  /** The full URL: nothing is aggregated by host here, you get back where you were. */
  url: string;
  /** Title of the page, once it arrived. May be empty. */
  title: string;
  /** Favicon declared by the page. May be empty. */
  favicon: string;
  /** Epoch ms of the visit. */
  at: number;
  /** The browser context of the agent that opened it; absent on the person's. */
  agent?: string;
}

const STORAGE_KEY = 'topics:browser-sites:v1';
const PAGES_KEY = 'topics:browser-pages:v1';
const HIDE_AGENTS_KEY = 'topics:browser-hide-agents:v1';

/** How many pages are kept. More than the sites (which are destinations) and
 *  far fewer than a real browser history: this list is here to find again
 *  what you opened in these days, not to run an archive search over it. */
export const MAX_PAGES = 200;

/** The agents' pages have a count of their own: they open many, and would push
 *  the person's out of the list. */
export const MAX_AGENT_PAGES = 100;

/** What an agent's visit is worth against one of the person's. */
const AGENT_WEIGHT = 0.25;

/** Quanti siti si conservano. Oltre, esce quello con la frecency più bassa: la
 *  griglia ne mostra otto, ma un magazzino più largo lascia risalire un sito
 *  usato a ondate invece di dimenticarlo fra un'ondata e l'altra. */
export const MAX_SITES = 120;

/** Due visite allo STESSO indirizzo entro questa finestra contano una volta.
 *  Un ricarico, un ⌘R, o il ritorno indietro-avanti non sono affetto per un
 *  sito: sono la stessa visita. Un indirizzo DIVERSO sullo stesso host conta
 *  sempre (navigare dentro un sito è usarlo). */
export const VISIT_DEDUPE_MS = 30_000;

const DAY_MS = 86_400_000;

/** Peso della freschezza, a scaglioni di età dell'ultima visita. */
const RECENCY_WEIGHTS: ReadonlyArray<{ withinDays: number; weight: number }> = [
  { withinDays: 1, weight: 100 },
  { withinDays: 4, weight: 70 },
  { withinDays: 14, weight: 50 },
  { withinDays: 31, weight: 30 },
  { withinDays: 90, weight: 10 },
];
/** Oltre l'ultimo scaglione: non zero, o un sito vecchissimo e visitatissimo
 *  sparirebbe sotto uno aperto una volta sola. */
const STALE_WEIGHT = 1;

/**
 * A visit is written at once the first time, then once a minute (page hide
 * flushes): agents browsing all day rewrote both lists on every visit and
 * title, and WebKit's localStorage journal keeps every rewrite (STORAGE-WAL-01).
 */
const HISTORY_WINDOW_MS = 60_000;
const sitesWriter = createThrottledLocalWriter({ key: STORAGE_KEY, debounceMs: HISTORY_WINDOW_MS, firstWriteImmediate: true });
const pagesWriter = createThrottledLocalWriter({ key: PAGES_KEY, debounceMs: HISTORY_WINDOW_MS, firstWriteImmediate: true });

let sites: SiteEntry[] = load();
let pages: PageVisit[] = loadPages();
let agentsHidden = storage()?.getItem(HIDE_AGENTS_KEY) === '1';
dropSavedSecrets();
let shownSites = visibleSites();
let shownPages = visiblePages();
const listeners = new Set<() => void>();

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function load(): SiteEntry[] {
  try {
    const raw = storage()?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isEntry);
  } catch {
    return [];
  }
}

function loadPages(): PageVisit[] {
  try {
    const raw = storage()?.getItem(PAGES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPage);
  } catch {
    return [];
  }
}

/** Addresses saved before secrets were left out: they go at the first read. */
function dropSavedSecrets(): void {
  const clean = pages.filter((p) => !carriesSecret(p.url));
  if (clean.length < pages.length) {
    pages = clean;
    persistPages();
  }
  if (sites.some((s) => carriesSecret(s.url))) {
    sites = sites.map((s) => (carriesSecret(s.url) ? { ...s, url: homeOf(s.url), title: '' } : s));
    persist();
  }
  persistNow();
}

function homeOf(url: string): string {
  return `${new URL(url).origin}/`;
}

function visibleSites(): SiteEntry[] {
  return agentsHidden ? sites.filter((s) => s.visits > 0) : sites;
}

function visiblePages(): PageVisit[] {
  return agentsHidden ? pages.filter((p) => !p.agent) : pages;
}

function isPage(v: unknown): v is PageVisit {
  if (!v || typeof v !== 'object') return false;
  const e = v as Partial<PageVisit>;
  return typeof e.url === 'string' && !!e.url && typeof e.at === 'number';
}

function isEntry(v: unknown): v is SiteEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Partial<SiteEntry>;
  return typeof e.host === 'string' && !!e.host
    && typeof e.url === 'string'
    && typeof e.visits === 'number'
    && typeof e.lastVisit === 'number';
}

function persist(): void {
  sitesWriter.write(() => JSON.stringify(sites));
}

function persistPages(): void {
  pagesWriter.write(() => JSON.stringify(pages));
}

/** A removal asked for, or a secret, does not wait for the window. */
function persistNow(): void {
  sitesWriter.flush();
  pagesWriter.flush();
}

/**
 * One single write for the two lists, and one single round of notifications.
 *
 * `nextPages` absent means "the pages do not change": it avoids rewriting an
 * identical list to disk (that is the case of `noteSiteMeta` when the page is
 * no longer the one on top).
 */
function commit(next: SiteEntry[], nextPages?: PageVisit[]): void {
  sites = next;
  persist();
  if (nextPages) {
    pages = nextPages;
    persistPages();
  }
  show();
}

function show(): void {
  shownSites = visibleSites();
  shownPages = visiblePages();
  for (const fn of listeners) fn();
}

/** Whether the pages agents opened are left out, of every surface at once. */
export function agentPagesHidden(): boolean {
  return agentsHidden;
}

export function hideAgentPages(hidden: boolean): void {
  if (hidden === agentsHidden) return;
  agentsHidden = hidden;
  try {
    storage()?.setItem(HIDE_AGENTS_KEY, hidden ? '1' : '0');
  } catch {
    /* no store: it holds for this session */
  }
  show();
}

/**
 * La chiave di una voce: l'host, o stringa vuota se quell'indirizzo non è un
 * sito. Fuori restano `about:blank`, le pagine d'errore di WebKit e tutto ciò
 * che non è http(s): un file locale o una schermata interna non sono una
 * destinazione che si vuole rivedere in griglia.
 *
 * La regola dell'host (minuscolo, senza `www.`) è la stessa di «Dimentica
 * questo sito», e viene da lì: due definizioni di sito nello stesso browser
 * vorrebbero dire una griglia che nomina un dominio e un dialogo che ne
 * cancella un altro.
 */
export function siteKeyOf(url: string): string {
  return siteHostOf(url) ?? '';
}

/** Il punteggio di ordinamento: visite per il peso della freschezza. */
export function frecency(entry: SiteEntry, now: number): number {
  const ageDays = Math.max(0, now - entry.lastVisit) / DAY_MS;
  const bucket = RECENCY_WEIGHTS.find((b) => ageDays < b.withinDays);
  return (entry.visits + (entry.agentVisits ?? 0) * AGENT_WEIGHT) * (bucket ? bucket.weight : STALE_WEIGHT);
}

/**
 * Registra una visita. Chiamata a ogni cambio di indirizzo di una pane.
 *
 * Il conteggio sale solo per una visita NUOVA (indirizzo diverso, o stesso
 * indirizzo ma passata la finestra di dedup): `lastVisit` invece si aggiorna
 * sempre, perché il sito è stato comunque usato adesso.
 *
 * `agent` is the browser context of the agent whose page it is. An agent never
 * moves what the person did: on a site or a page the person has, it only adds its
 * own count. An address with a secret in it leaves no page, and its site is known
 * by its front door.
 */
export function recordSiteVisit(url: string, now: number = Date.now(), agent?: string): void {
  const host = siteKeyOf(url);
  if (!host) return;
  const prev = sites.find((s) => s.host === host);
  const secret = carriesSecret(url);
  const address = secret ? prev?.url ?? homeOf(url) : url;
  const visited = pages.find((p) => p.url === url);
  const last = agent && prev?.visits ? visited?.at ?? 0 : prev?.url === address ? prev.lastVisit : 0;
  const fresh = now - last >= VISIT_DEDUPE_MS;
  const one = fresh ? 1 : 0;
  const base: SiteEntry = prev ?? { host, url: address, title: '', favicon: '', visits: 0, lastVisit: now };
  const entry: SiteEntry = agent
    ? { ...base, ...(base.visits ? {} : { url: address, lastVisit: now }), agentVisits: (base.agentVisits ?? 0) + one }
    : { ...base, url: address, visits: base.visits + one, lastVisit: now };
  const next = [entry, ...sites.filter((s) => s.host !== host)];
  commit(next.length > MAX_SITES ? evict(next, now) : next, secret ? undefined : withPage(url, now, agent, visited, prev));
}

/**
 * The list with this page on top. One row per address: a ⌘R, or a back and
 * forward, updates the row that is there. Undefined when nothing changes.
 */
function withPage(url: string, now: number, agent: string | undefined, visited: PageVisit | undefined, site: SiteEntry | undefined): PageVisit[] | undefined {
  if (agent && visited && !visited.agent) return undefined;
  const known = visited ?? (site?.url === url ? site : undefined);
  const page: PageVisit = { url, title: known?.title ?? '', favicon: known?.favicon ?? '', at: now, ...(agent ? { agent } : {}) };
  const list = [page, ...pages.filter((p) => p !== visited)];
  const room = { mine: MAX_PAGES, agents: MAX_AGENT_PAGES };
  return list.filter((p) => room[p.agent ? 'agents' : 'mine']-- > 0);
}

/** The page an agent's context showed last: while it is still there, a row of
 *  the history can lead to it instead of loading it again. */
export function lastPageOf(agent: string): string | undefined {
  return pages.find((p) => p.agent === agent)?.url;
}

/**
 * Titolo e favicon dell'ultima pagina vista sul sito. Arrivano DOPO l'indirizzo
 * (il titolo lo dà la pagina a caricamento avviato), quindi sono una scrittura
 * a parte: non è una visita e non tocca né il conteggio né `lastVisit`.
 */
export function noteSiteMeta(url: string, meta: { title?: string; favicon?: string }): void {
  const host = siteKeyOf(url);
  if (!host) return;
  // Title and icon hold for the history row of THAT page and for its site, each
  // where it still points there: an agent's page may sit in one and not the other.
  const told = <T extends { url: string; title: string; favicon: string }>(list: T[]): T[] | undefined => {
    const at = list.findIndex((e) => e.url === url);
    if (at < 0) return undefined;
    const title = meta.title ?? list[at].title;
    const favicon = meta.favicon ?? list[at].favicon;
    return title === list[at].title && favicon === list[at].favicon ? undefined : list.with(at, { ...list[at], title, favicon });
  };
  const nextSites = told(sites);
  const nextPages = told(pages);
  if (nextSites || nextPages) commit(nextSites ?? sites, nextPages);
}

/** Toglie il sito dallo storico: è il gesto del riquadro che non si vuole più
 *  vedere. Torna `true` se c'era qualcosa da togliere. */
export function forgetSite(host: string): boolean {
  const hadPages = pages.some((p) => siteKeyOf(p.url) === host);
  if (!sites.some((s) => s.host === host) && !hadPages) return false;
  // Forgetting a site carries away its PAGES too: leaving them would mean a
  // gesture that promises to erase and erases by halves, with the URL popping
  // back up in the row below.
  commit(
    sites.filter((s) => s.host !== host),
    hadPages ? pages.filter((p) => siteKeyOf(p.url) !== host) : undefined,
  );
  persistNow();
  return true;
}

/**
 * I siti in ordine di frecency, i migliori per primi.
 *
 * Prende l'elenco invece di leggerlo da qui dentro: chi la chiama in React lo ha
 * già in mano (`useSyncExternalStore`), e passarglielo rende il riordino una
 * funzione della sola istantanea, quindi memoizzabile su quella.
 */
export function rankSites(entries: readonly SiteEntry[], limit = 8, now: number = Date.now()): SiteEntry[] {
  return [...entries]
    .sort((a, b) => frecency(b, now) - frecency(a, now) || b.lastVisit - a.lastVisit)
    .slice(0, Math.max(0, limit));
}

function evict(list: SiteEntry[], now: number): SiteEntry[] {
  return rankSites(list, MAX_SITES, now);
}

/** Per `useSyncExternalStore`: identità stabile finché non si scrive. */
export function sitesSnapshot(): SiteEntry[] {
  return shownSites;
}

/** The visited pages, most recent first. Stable identity, as above. */
export function pagesSnapshot(): PageVisit[] {
  return shownPages;
}

export function subscribeSites(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** @internal Solo per i test. */
export function __resetSiteHistory(): void {
  sites = [];
  pages = [];
  agentsHidden = false;
  sitesWriter.discard();
  pagesWriter.discard();
  show();
  try {
    storage()?.removeItem(HIDE_AGENTS_KEY);
    storage()?.removeItem(STORAGE_KEY);
    storage()?.removeItem(PAGES_KEY);
  } catch {
    /* niente storage: lo stato in memoria è già azzerato */
  }
}

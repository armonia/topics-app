import { realpathSync } from "node:fs";
import { join } from "node:path";
import { scanWorkspaceProjects } from "./project-path-resolver";
import { isBroadCwd, homeDir } from "../lib/broad-cwd";
import { isInsideDir } from "../../scripts/lib/bundle/path-containment";
import { resolveAppDataDir } from "../../scripts/lib/state/data-dir";

/**
 * knownProjectDirs — l'UNIONE delle directory di progetto che il server già
 * conosce. È il confine di ogni endpoint che accetta un `path` dal client.
 *
 * Perché un'unione e non `projectStore`: in questa app quasi nessun progetto è
 * REGISTRATO. Si aprono al volo — picker di cartelle, terminali di Claude Code,
 * finestre di progetto — e non finiscono mai nello store. Un cancello basato
 * solo su `projectStore` 403-erebbe praticamente tutto (è già successo con le
 * favicon: sparite ovunque). Le cinque sorgenti qui sotto coprono i modi reali
 * in cui un progetto entra in questo server, e nessuna di esse è alimentabile
 * CHIAMANDO l'endpoint che si sta proteggendo — per questo l'unione è un
 * confine vero e non input del client travestito.
 *
 * Vero alla lettera e per un po' falso nella sostanza: quattro sorgenti su sei
 * si scrivono da un'ALTRA rotta (cwd del terminale, `POST /api/projects`,
 * `topic.projectPath`, i token `project:` in `ui_state`), quindi da un
 * dispositivo appaiato bastavano DUE chiamate per mettere `~/.ssh` qui dentro
 * e rileggerlo da `/api/files/content`. Ora quelle quattro porte chiedono lo
 * stesso permesso: `server/lib/client-project-path.ts`.
 *
 * Estratta da `GET /api/projects/icon` (`server/routes/projects.ts`), dove
 * viveva in linea con tutte le sue cicatrici — e dove per un po' è RIMASTA in
 * linea, copiata: l'estrazione aveva convertito le rotte dei file e lasciato
 * indietro la rotta dell'icona. Le due liste sono poi divergute davvero (la
 * sorgente 6 esisteva solo nell'indice della board), che è esattamente il buco
 * che questo modulo doveva chiudere. Ora la rotta dell'icona chiama QUESTA. La stessa lista serve ora anche
 * alle rotte dei FILE, che accettavano un `path` qualunque: `resolveProjectPath`
 * (`server/utils.ts`) fa un `resolve()` nudo, mentre il suo gemello
 * `resolveSafePath` la allowlist ce l'ha da sempre — e `/api/files/search`
 * spawna `grep` su ciò che gli si dà. Due copie di questa lista sarebbero due
 * confini che divergono, cioè un buco che si riapre da solo.
 *
 * Realpath su tutto: il confronto dev'essere a prova di symlink.
 */

export interface KnownProjectDirsCtx {
  db: { query: (sql: string) => { all: () => unknown[] } };
  loadTopics: () => { topics: Record<string, unknown> };
  worktreeStore: { list: () => unknown[] };
  /** Sintassi a METODO, non proprietà-freccia: TypeScript è bivariante sui
   *  metodi, e serve perché `ProjectStore.list` dichiara `archived?: boolean`
   *  mentre qui passiamo `null` — che è il valore load-bearing per «anche gli
   *  archiviati» (`project-store.ts:149-153`: undefined significa SOLO gli
   *  attivi, quindi omettere l'opzione escluderebbe metà dei progetti). */
  projectStore?: { list(opts?: { archived?: boolean | null }): unknown[] };
  /** The workspace of the data dir (`<APP_DATA_DIR>/workspace`). Omitted = it is derived
   *  dall'ambiente con la STESSA regola di `server/utils.ts:133`, così anche i
   *  chiamanti che non ce l'hanno sottomano (le rotte dei file) vedono la
   *  sorgente 6 invece di ritrovarsi un confine più stretto degli altri. */
  workspaceDir?: string;
  /** The distinct `topics.project_path` values (`topicProjectPathsOf`). Omitted =
   *  read through `loadTopics`, which builds every topic with its relations:
   *  7,776 rows and ~470 ms on the production database (05/12/2026), every 5 s
   *  on the server's loop, for 350 distinct paths. */
  topicProjectPaths?: () => Iterable<string>;
}

/** Every distinct non-empty `topics.project_path`, archived included like `loadTopics`. */
export function topicProjectPathsOf(db: { query: (sql: string) => { all: () => unknown[] } }): string[] {
  return (db.query("SELECT DISTINCT project_path AS p FROM topics WHERE project_path IS NOT NULL AND project_path != ''").all() as Array<{ p: string }>).map((r) => r.p);
}

/** The app data root (one rule, `scripts/lib/state/data-dir.ts`) plus `workspace`. */
function defaultWorkspaceDir(): string {
  return join(resolveAppDataDir(), "workspace");
}

/**
 * Every project path a `ui_state` value carries, in both encodings.
 *
 * Exported because it is READ here (source 5) and WRITTEN by
 * `PUT /api/ui-state/:key`, which refuses a value naming a directory the
 * device may not reach. Two copies of this regex would be a boundary that
 * drifts: the write gate would guard tokens the read side does not collect,
 * or the other way round, which is the hole reopening on its own.
 */
export function projectPathTokensIn(value: unknown): string[] {
  if (typeof value !== "string" || !value.includes("project:")) return [];
  // Three shapes circulate, not two. The pane id percent-encodes the path
  // (`project:%2Fhome%2F…`), the sidebar keeps it raw (`project:/home/…`), and
  // a WINDOWS path opens with a drive letter instead of a separator
  // (`project:C:\Users\…`, or `project:C%3A%5CUsers…` once encoded). With only
  // the two POSIX shapes accepted this source was empty on Windows: no project
  // opened as a pane ever entered the allowlist.
  //
  // The tail stops at the quote that closes the JSON string, and it takes
  // escaped backslashes as a pair, because that is how a Windows path is
  // written inside the stored value.
  const projTokenRe = /project:((?:%2[Ff]|\/|[A-Za-z](?::|%3[Aa])(?:\\\\|[\\/]|%5[Cc]))(?:\\\\|[^"\\])*)/g;
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = projTokenRe.exec(value)) !== null) {
    let p = m[1].replace(/\\\\/g, "\\");
    try { p = decodeURIComponent(p); } catch { /* raw token */ }
    out.push(p);
  }
  return out;
}

/**
 * Le dir note al server, realpath'd. Set vuoto = nessun accesso concesso.
 *
 * `inputs`, if given, receives every path as the sources gave it, before the
 * realpath: the cache in `server/utils.ts` asks whether a topic's raw
 * `projectPath` was already counted, and the realpath'd set cannot answer
 * that for a symlink, a folder that is gone, or HOME.
 */
export function knownProjectDirs(ctx: KnownProjectDirsCtx, inputs?: Set<string>): Set<string> {
  const out = new Set<string>();
  // HOME, realpath'd like every entry, so the comparison in `add` is
  // symlink-proof on both sides.
  const home = (() => {
    const h = homeDir();
    try { return h ? realpathSync(h) : ""; } catch { return h; }
  })();
  // One realpath per distinct input: the sources repeat the same folder
  // thousands of times (6,816 realpaths for 350 paths on 05/12/2026), and each
  // is an lstat per path component on the server's loop.
  const seen = new Set<string>();
  const add = (pth: unknown) => {
    if (typeof pth !== "string" || !pth || seen.has(pth)) return;
    seen.add(pth);
    inputs?.add(pth);
    let real: string;
    try { real = realpathSync(pth); } catch { return; /* gone or unreadable */ }
    // A root at HOME (or above it) is not a project boundary, it is the
    // absence of one: with it in the set, `isInsideKnownProject` says yes to
    // every file under home. Source 4 fed it for free, because a terminal
    // opened without `cwd` is stored with the HOME default, and the file
    // routes then served `~/.zshrc` and `~/.ssh/known_hosts` (measured
    // 2026-09-03). The other sources can carry it too (a project pane opened
    // on `~`), so the rule sits on the single entry point rather than on one
    // source.
    if (isBroadCwd(real, home)) return;
    out.add(real);
  };

  // 1. Progetti registrati (pochi, in questo setup).
  try {
    for (const p of ctx.projectStore?.list({ archived: null }) ?? []) add((p as { path?: string }).path);
  } catch { /* store assente */ }
  // 2. Il progetto di ogni topic.
  try {
    if (ctx.topicProjectPaths) for (const p of ctx.topicProjectPaths()) add(p);
    else for (const t of Object.values(ctx.loadTopics().topics)) add((t as { projectPath?: string }).projectPath);
  } catch { /* topics illeggibili */ }
  // 3. I worktree.
  try {
    for (const w of ctx.worktreeStore.list()) add((w as { absPath?: string }).absPath);
  } catch { /* store assente */ }
  // 4. La cwd di ogni sessione di terminale.
  try {
    for (const row of ctx.db.query("SELECT DISTINCT cwd FROM terminal_sessions").all() as Array<{ cwd?: string }>) {
      add(row.cwd);
    }
  } catch { /* tabella assente */ }
  // 5. I progetti aperti come FINESTRA e mai registrati altrove: esistono solo
  //    negli snapshot di UI persistiti (pane id + expandedNodes della sidebar).
  //    Senza questa sorgente il cancello escludeva ogni progetto aperto col
  //    picker — la regressione «le icone dei progetti non si vedono più».
  //    L'estrazione sta in `projectPathTokensIn`, condivisa con il cancello in
  //    scrittura di `PUT /api/ui-state/:key`.
  try {
    for (const row of ctx.db.query("SELECT value FROM ui_state").all() as Array<{ value?: string }>) {
      for (const p of projectPathTokensIn(row.value)) add(p);
    }
  } catch { /* tabella assente */ }
  // 6. I progetti che il server ENUMERA nel workspace della cartella dati — figli
  //    diretti con un marcatore (`scanWorkspaceProjects`). È la sorgente da cui
  //    l'indice della board (`GET /api/all-boards/projects`) tira fuori i `path`,
  //    e il path è l'UNICA cosa da cui nasce un'icona
  //    ([[project_board-project-index-is-the-only-path-source]]). Mancava qui:
  //    un progetto del workspace mai legato a un topic, mai aperto in una
  //    finestra e senza terminale dentro compariva NELLA LISTA e prendeva 403
  //    sulla favicon. Misurato il 2026-08-07 sui cinque progetti del workspace:
  //    `open-carousel`/`match-compass`/`generale` erano coperti da ui_state o
  //    dal projectPath di un topic (204 «nessuna icona», legittimo), mentre
  //    `dashboard` e `dancerooms` non stavano in NESSUNA delle cinque sorgenti
  //    → 403. Non alimentabile chiamando le rotte protette: per entrare qui
  //    serve una cartella con un marcatore dentro il workspace, cioè un accesso
  //    al disco che questo confine non concede.
  try {
    for (const p of scanWorkspaceProjects(ctx.workspaceDir ?? defaultWorkspaceDir())) add(p);
  } catch { /* workspace assente/illeggibile */ }

  return out;
}

/**
 * `real` è dentro una delle dir note? Vale la dir stessa e qualunque cosa sotto.
 *
 * The comparison is on the REAL path (already resolved by the caller) and goes
 * through `isInsideDir`: a bare string prefix would take `/home/me/proj-secret`
 * for a descendant of `/home/me/proj`, and a hand-written separator recognises
 * no child at all on Windows.
 */
export function isInsideKnownProject(real: string, allowed: Set<string>): boolean {
  for (const base of allowed) {
    if (isInsideDir(real, base)) return true;
  }
  return false;
}

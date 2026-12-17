/**
 * Worktree slimming — la cartella di una card pesa per le DIPENDENZE, non per
 * il repo.
 *
 * Misurato l'11/08 su `~/.topics/worktrees` (25 GB in tutto):
 *
 *     node_modules   9,8 GB   ← ~260 MB per worktree
 *     target (cargo) 3,3 GB
 *     .next          1,5 GB
 *
 * Gli OGGETTI git sono condivisi fra tutti i worktree di un progetto: quella
 * parte è quasi gratis. Il costo è che ogni card si rifà il suo `bun install` e
 * poi ci costruisce sopra. Con N card in parallelo il disco cresce di ~260 MB
 * ciascuna — nella notte fra il 10 e l'11/08 è passato da 30 a 64 GB in poche
 * ore, su una macchina già all'85%.
 *
 * `worktree-gc.ts` ha già la risposta per la cartella INTERA (`free-checkout`:
 * via il checkout, resta il branch). Ma quella risposta vale solo per un task
 * CHIUSO, e la maggior parte dello spazio sta sotto card consegnate che
 * aspettano un umano da giorni. Qui c'è la risposta intermedia: **la cartella
 * resta, gli artefatti rigenerabili no**. Il ramo, i commit, i file tracciati e
 * il lavoro non committato non vengono toccati; chi riapre quella cartella
 * rifà `bun install` dalla cache locale (1,1 GB già sul disco) e riparte.
 *
 * FUORI: un `node_modules` solo, condiviso fra i worktree via symlink. Rami
 * diversi hanno `package.json` diversi e un install condiviso li fa mentire a
 * vicenda. Meglio buttarlo e rifarlo che averne uno solo sbagliato.
 *
 * ── Perché `git status` non può cambiare ──────────────────────────────────
 *
 * DUE cancelli, entrambi obbligatori, entrambi letti da git e non indovinati:
 *
 *  1. il nome della cartella è in una lista chiusa di artefatti notoriamente
 *     rigenerabili (`SLIM_DIR_NAMES`) — mai un nome generico come `data` o
 *     `dist`, che in un progetto qualsiasi può contenere l'unica copia di
 *     qualcosa;
 *  2. `git check-ignore` la dichiara ignorata E `git ls-files` non trova
 *     dentro nessun file tracciato.
 *
 * Il secondo cancello è quello che rende l'invariante VERA e non sperata: un
 * percorso ignorato e senza file tracciati non compare in `git status`, quindi
 * cancellarlo non può sporcare né pulire l'albero. Il primo esiste perché
 * «ignorato» da solo non basta: `.env`, `data/`, le credenziali di un progetto
 * sono ignorate esattamente come le dipendenze, e non si rigenerano.
 */
import { existsSync, readdirSync } from "node:fs";
import { readdir, rm, lstat } from "node:fs/promises";
import { isPrecious } from "../lib/own-ignored-file";
import { basename, dirname, join, relative, sep } from "node:path";
import { homedir } from "node:os";
import { SPAWN_TIMEOUT, spawnBounded } from "../lib/bounded-spawn";

/**
 * Nomi di cartella che sono, per convenzione universale del loro ecosistema,
 * output rigenerabile: dipendenze installate o cache di build.
 *
 * La lista è deliberatamente CHIUSA e fatta di nomi non ambigui. `dist`,
 * `build`, `out`, `coverage` sono fuori apposta: valgono poco (17 MB in tutto
 * sui 25 misurati) e il loro nome non promette niente su cosa contengono.
 * Stessa ragione per `videos`: pesa (3 GB il 16/08) ma il nome non dice di chi
 * e', e una cartella di video puo' benissimo essere l'unica copia di qualcosa.
 */
export const SLIM_DIR_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".parcel-cache",
  ".vite",
  ".astro",
  "__pycache__",
  ".pytest_cache",
  // Playwright. Misurato il 16/08 su `~/.topics/worktrees`: 12 GB su 27, quasi
  // tutti sotto quadra, dove la UAT gira con video e trace accesi. Sono i due
  // nomi che Playwright si sceglie da solo e che nessun altro usa per altro —
  // `videos/` resta FUORI apposta, e' un nome che chiunque puo' dare a
  // qualunque cosa e la lista vive di nomi che non promettono altro.
  "test-results",
  "playwright-report",
]);

/**
 * Nomi ambigui che valgono solo con una PROVA dentro la cartella.
 *
 * `target` è la directory di build di cargo — 3,3 GB dei 25 misurati — ma è
 * anche un nome che chiunque può usare per qualsiasi cosa. Cargo ci scrive
 * dentro `CACHEDIR.TAG` (lo standard per «questa è una cache, non backuppare»):
 * senza quel file, `target` non è il target di cargo e non si tocca.
 */
export const SLIM_DIR_MARKERS: ReadonlyMap<string, string> = new Map([
  ["target", "CACHEDIR.TAG"],
]);

/**
 * Ambiguous names that count only with a PROOF NEXT TO them, and only for callers
 * that ask (`siblingProofs`: the idle sweep, `worktree-idle-sweep.ts`).
 *
 * `dist` is left out of `SLIM_DIR_NAMES` on purpose (see above): the name alone
 * promises nothing. Next to a `package.json` it is a JS package's build output, and
 * both git gates still apply. On top of that, no file with a precious name may sit
 * inside (`dist/.env.local`): that is work, not output (`own-ignored-file.ts`).
 */
export const SLIM_DIR_SIBLING_PROOFS: ReadonlyMap<string, string> = new Map([
  ["dist", "package.json"],
]);

/** Quanto in profondità cercare. `desktop-tauri/src-tauri/target` sta a 3. */
const MAX_DEPTH = 5;

/**
 * Nomi da risparmiare, per chi non è d'accordo su uno di loro.
 *
 * Esiste per `target`: 3,3 GB dei 25 misurati, ma ricompilare un progetto Rust
 * costa minuti, mentre un `bun install` da cache locale costa secondi. Chi
 * lavora tutto il giorno sul guscio Tauri può volerlo tenere —
 * `TOPICS_WORKTREE_SLIM_SKIP=target` e resta dov'è.
 */
export function parseSlimSkip(raw: string | undefined): ReadonlySet<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Primo cancello, puro: questo nome di cartella è un artefatto rigenerabile?
 *
 * `hasMarker` risponde «esiste questo file dentro la cartella?» — iniettata
 * così la regola resta collaudabile senza toccare il disco.
 */
export function isSlimmableDirName(
  name: string,
  hasMarker: (file: string) => boolean,
  skip: ReadonlySet<string> = new Set(),
): boolean {
  if (skip.has(name)) return false;
  if (SLIM_DIR_NAMES.has(name)) return true;
  const marker = SLIM_DIR_MARKERS.get(name);
  return marker ? hasMarker(marker) : false;
}

export type SlimRefusal = "non ignorato da git" | "contiene file tracciati" | "git non ha risposto";

export interface SlimVerdict {
  /** Percorsi (relativi alla radice del worktree) che si possono cancellare. */
  purge: string[];
  /** Chi è stato scartato dal secondo cancello, e perché. */
  refused: { relPath: string; reason: SlimRefusal }[];
}

/**
 * Secondo cancello, puro: dei candidati trovati sul disco, quali sopravvivono
 * alla lettura di git.
 *
 * Entrambe le condizioni servono, e i file tracciati si guardano PER PRIMI —
 * non per sicurezza (l'ordine non cambia chi passa) ma per onestà del motivo:
 * `git check-ignore` non dichiara mai ignorato un percorso che l'indice
 * conosce, quindi un `.next` con dentro un file aggiunto a forza cadrebbe sul
 * primo controllo e verrebbe archiviato come «non ignorato», che è vero solo
 * per come git risponde e falso su cosa dice il `.gitignore`. Chi legge il log
 * per capire perché una cartella non si è liberata deve leggere la ragione
 * vera.
 */
export function pickSlimTargets(
  candidates: readonly string[],
  ignored: ReadonlySet<string>,
  trackedUnder: ReadonlySet<string>,
): SlimVerdict {
  const purge: string[] = [];
  const refused: { relPath: string; reason: SlimRefusal }[] = [];
  for (const relPath of candidates) {
    if (trackedUnder.has(relPath)) { refused.push({ relPath, reason: "contiene file tracciati" }); continue; }
    if (!ignored.has(relPath)) { refused.push({ relPath, reason: "non ignorato da git" }); continue; }
    purge.push(relPath);
  }
  return { purge, refused };
}

// ─────────────────────────────────────────────────────────────────────────

async function gitOut(cwd: string, args: string[], stdin?: string): Promise<{ out: string; code: number }> {
  try {
    const proc = spawnBounded(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
      timeoutMs: SPAWN_TIMEOUT.long,
    });
    const out = await new Response(proc.stdout).text();
    const code = (await proc.exited) ?? 128;
    return { out, code };
  } catch {
    return { out: "", code: 128 };
  }
}

/** `a/b` sempre, anche su Windows: è la forma che git parla. */
function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/**
 * Cerca gli artefatti, potando ai match: dentro un `node_modules` non si entra
 * (ci sono decine di migliaia di file e nessun altro candidato che ci
 * interessi), e dentro `.git` nemmeno.
 *
 * I symlink non vengono mai seguiti né rimossi: `readdir(withFileTypes)` marca
 * un link a directory come `isSymbolicLink()`, non come `isDirectory()`, quindi
 * il filtro qui sotto li esclude entrambi i sensi. Un `node_modules` che è un
 * link (workspace pnpm/bun) non costa spazio suo: non è il nostro problema.
 */
export interface SlimOptions {
  /** Also the names of `SLIM_DIR_SIBLING_PROOFS`, when their proof sits next to them. */
  siblingProofs?: boolean;
  /**
   * The cargo binary that empties a cargo `target` (`cargo clean`), for callers
   * that ask (the idle sweep: `resolveCargo()`). `null` or absent: `rm`, as before.
   */
  cargo?: string | null;
}

/**
 * Where cargo is, for a job that does not inherit a login shell.
 *
 * launchd starts the nightly sweep with a bare PATH (`/usr/bin:/bin:...`) and
 * rustup installs into `~/.cargo/bin`, so `Bun.which` alone would miss it on the
 * very machine the sweep is for. `$CARGO` first (cargo itself sets it), then PATH,
 * then rustup's default home. `null`: no cargo, the caller falls back to `rm`.
 */
export function resolveCargo(env: Record<string, string | undefined> = process.env): string | null {
  if (env.CARGO && existsSync(env.CARGO)) return env.CARGO;
  const onPath = Bun.which("cargo", { PATH: env.PATH ?? "" });
  if (onPath) return onPath;
  const home = env.CARGO_HOME ?? join(env.HOME ?? homedir(), ".cargo");
  const bin = join(home, "bin", process.platform === "win32" ? "cargo.exe" : "cargo");
  return existsSync(bin) ? bin : null;
}

/**
 * `cargo clean` on ONE `target` folder, the way the card asks for it: cargo knows
 * its own build directory. Only for a `target` with a `Cargo.toml` next to it; the
 * target dir is passed explicitly so cargo never empties another one (a workspace
 * root, `CARGO_TARGET_DIR`). True only when cargo exited 0 AND the folder is gone:
 * anything else and the caller falls back to `rm`, which the scan already proved
 * safe (`CACHEDIR.TAG` inside, ignored by git, nothing tracked).
 */
async function cargoClean(cargo: string, abs: string): Promise<boolean> {
  const manifest = join(dirname(abs), "Cargo.toml");
  if (basename(abs) !== "target" || !existsSync(manifest)) return false;
  try {
    const proc = spawnBounded([cargo, "clean", "--offline", "--manifest-path", manifest, "--target-dir", abs], {
      cwd: dirname(abs),
      stdout: "ignore",
      stderr: "ignore",
      timeoutMs: SPAWN_TIMEOUT.write,
    });
    const code = await proc.exited;
    return code === 0 && !existsSync(abs);
  } catch {
    return false; // cargo did not start: rm will do
  }
}

/** A file with a precious name somewhere below `dir`: such a folder is work, not output. */
function containsPrecious(dir: string): boolean {
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return true; // unreadable is never "nothing inside"
    }
    for (const e of entries) {
      const abs = join(cur, e.name);
      if (e.isDirectory()) stack.push(abs);
      else if (isPrecious(e.name)) return true;
    }
  }
  return false;
}

async function scanCandidates(root: string, skip: ReadonlySet<string>, opts: SlimOptions = {}): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // permessi, cartella sparita sotto di noi: non è un motivo per fallire
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === ".git") continue;
      const abs = join(dir, e.name);
      if (isSlimmableDirName(e.name, (marker) => existsSync(join(abs, marker)), skip)) {
        found.push(toPosix(relative(root, abs)));
        continue; // pota: dentro un artefatto non c'è niente da cercare
      }
      const sibling = opts.siblingProofs && !skip.has(e.name) ? SLIM_DIR_SIBLING_PROOFS.get(e.name) : undefined;
      if (sibling && existsSync(join(dir, sibling)) && !containsPrecious(abs)) {
        found.push(toPosix(relative(root, abs)));
        continue;
      }
      if (depth < MAX_DEPTH) await walk(abs, depth + 1);
    }
  }
  await walk(root, 1);
  return found;
}

/**
 * Byte occupati, contati come li conta `du`: blocchi allocati, non dimensione
 * apparente. Su un `node_modules` fatto di decine di migliaia di file minuscoli
 * le due misure differiscono di parecchio, e quella che libera spazio davvero è
 * la prima.
 */
export async function directorySizeBytes(dir: string): Promise<number> {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const abs = join(cur, e.name);
      if (e.isDirectory()) { stack.push(abs); continue; }
      try {
        const st = await lstat(abs);
        total += typeof st.blocks === "number" && st.blocks >= 0 ? st.blocks * 512 : st.size;
      } catch { /* sparito nel frattempo: vale zero */ }
    }
  }
  return total;
}

/** Who emptied a folder: `cargo clean` for a cargo `target` when cargo is there, `rm` otherwise. */
export type SlimVia = "cargo clean" | "rm";

export interface SlimResult {
  /** Cartelle rimosse, con i byte liberati da ciascuna e chi le ha tolte. */
  removed: { relPath: string; bytes: number; via: SlimVia }[];
  /** Totale liberato. */
  bytes: number;
  /** Candidati fermati dal cancello di git (non si sono toccati). */
  refused: { relPath: string; reason: SlimRefusal }[];
  /** Rimozioni fallite (permessi, corsa con un altro processo). */
  errors: { relPath: string; message: string }[];
}

const EMPTY: SlimResult = { removed: [], bytes: 0, refused: [], errors: [] };

/**
 * Butta gli artefatti rigenerabili di UN worktree, lasciando in piedi tutto il
 * resto: la cartella, il branch, i commit, i file tracciati, il lavoro non
 * committato.
 *
 * Non decide MAI da sola se è il momento giusto: il chiamante (la consegna di
 * una card, la passata del GC) ha già stabilito che nessun turno sta girando lì
 * dentro e che nessuna anteprima viva ci si appoggia. Qui si guarda solo se è
 * SICURO, mai se è opportuno.
 */
export async function slimWorktree(root: string, skip: ReadonlySet<string> = new Set(), opts: SlimOptions = {}): Promise<SlimResult> {
  if (!existsSync(root)) return EMPTY;

  const candidates = await scanCandidates(root, skip, opts);
  if (candidates.length === 0) return EMPTY;

  // Cancello 1 — git dichiara ignorato. `check-ignore` esce 1 quando nessun
  // percorso è ignorato: non è un errore, è la risposta "nessuno".
  const ci = await gitOut(root, ["check-ignore", "-z", "--stdin"], candidates.join("\0"));
  if (ci.code !== 0 && ci.code !== 1) return { ...EMPTY, refused: candidates.map((relPath) => ({ relPath, reason: "non ignorato da git" as const })) };
  const ignored = new Set(ci.out.split("\0").filter(Boolean).map(toPosix));

  // Cancello 2 — nessun file tracciato là sotto. Un `git add -f` dentro un
  // percorso ignorato è raro e legale, ed è l'unico modo in cui cancellare
  // sporcherebbe `git status`.
  const ls = await gitOut(root, ["ls-files", "-z", "--", ...candidates]);
  // FAIL CLOSED, like gate 1. `gitOut` turns a git that does not answer (deadline,
  // missing binary) into code 128 with an empty output, and an empty list reads as
  // "nothing tracked down there": the guard would skip and the directories would
  // be deleted on the strength of a question git never answered. Any code other
  // than 0 means we do not know: nothing is touched.
  if (ls.code !== 0) return { ...EMPTY, refused: candidates.map((relPath) => ({ relPath, reason: "git non ha risposto" as const })) };
  const trackedFiles = ls.out.split("\0").filter(Boolean).map(toPosix);
  const trackedUnder = new Set(
    candidates.filter((c) => trackedFiles.some((f) => f === c || f.startsWith(`${c}/`))),
  );

  const { purge, refused } = pickSlimTargets(candidates, ignored, trackedUnder);

  const removed: SlimResult["removed"] = [];
  const errors: { relPath: string; message: string }[] = [];
  let bytes = 0;
  for (const relPath of purge) {
    const abs = join(root, relPath);
    const size = await directorySizeBytes(abs);
    if (opts.cargo && await cargoClean(opts.cargo, abs)) {
      removed.push({ relPath, bytes: size, via: "cargo clean" });
      bytes += size;
      continue;
    }
    try {
      await rm(abs, { recursive: true, force: true });
      removed.push({ relPath, bytes: size, via: "rm" });
      bytes += size;
    } catch (err) {
      errors.push({ relPath, message: (err as Error)?.message ?? String(err) });
    }
  }
  return { removed, bytes, refused, errors };
}

/** MB con una cifra, per i log e i commenti — `1,4 GB` non serve a nessuno qui. */
export function formatMb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

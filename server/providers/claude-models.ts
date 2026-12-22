/**
 * Which Claude models the INSTALLED CLI actually accepts.
 *
 * `listModels()` used to return a list typed by hand in this repo. That list is
 * wrong the day Anthropic ships a model and stays wrong until someone notices:
 * on 2026-07-29 it still advertised `claude-opus-4-8` as the newest Opus and
 * knew nothing about the 1M-context variants (`claude-opus-5[1m]`), so no path
 * through the app could put a session on a 1M window — the picker simply had no
 * such entry.
 *
 * The CLI has no `models list` command and no manifest, but it does ship the
 * table: the model ids are string literals inside the binary. So we scan it.
 * Ugly on paper, but it is the ONLY source that (a) matches the binary we are
 * about to spawn and (b) knows about the `[1m]` suffix, which is a CLI-side
 * convention and does not exist in the public `/v1/models` API listing.
 *
 * Everything here is defensive: a binary we cannot read, a future layout, a
 * scan that finds nothing → `FALLBACK_MODELS`. The picker is never empty.
 */

import { createReadStream, statSync } from "fs";

/** Used when the scan cannot run or comes back empty. Newest-known-first. */
export const FALLBACK_MODELS = [
  "claude-opus-5",
  "claude-opus-5[1m]",
  "claude-sonnet-5",
  "claude-sonnet-5[1m]",
  "claude-haiku-5-5",
  "claude-haiku-4-5",
  "claude-fable-5",
];

/** Family order in the picker: strongest first, matching the CLI's own order. */
const FAMILY_ORDER = ["opus", "sonnet", "haiku", "fable"];

/** How many versions per family survive the cut (newest first). */
const GENERATIONS_PER_FAMILY = 2;

interface ParsedModel {
  id: string;
  family: string;
  major: number;
  minor: number;
  /** true = the 1M-context beta variant of the same version. */
  long: boolean;
  /** true = `claude-opus-4` — a bare-major alias with no minor component. */
  bare: boolean;
}

function parseModelId(id: string): ParsedModel | null {
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?(\[1m\])?$/.exec(id.trim());
  if (!m) return null;
  return {
    id,
    family: m[1]!,
    major: Number(m[2]),
    minor: m[3] === undefined ? 0 : Number(m[3]),
    long: Boolean(m[4]),
    bare: m[3] === undefined,
  };
}

/**
 * Il modello più recente di una famiglia fra quelli passati, o `null` se quella
 * famiglia non c'è.
 *
 * Sta qui perché è la stessa domanda del resto del file — quale id di questa
 * famiglia — e perché i chiamanti l'alternativa ce l'avevano già e faceva
 * danni: scrivere l'id a mano. `claude-opus-4-8` inchiodato nel dispatcher ha
 * mandato ogni agente su Opus 4.8 per settimane dopo l'arrivo di Opus 5, senza
 * un errore né un log.
 *
 * Le varianti `[1m]` sono lo stesso modello servito con la finestra lunga — una
 * MODALITÀ, non una capacità superiore. Di default vince l'id nudo; con
 * `preferLong` vince la finestra da un milione (vedi `longVariantOf`).
 */
export function newestOfFamily(
  family: string,
  available: readonly string[],
  opts?: { preferLong?: boolean },
): string | null {
  let best: ParsedModel | null = null;
  for (const id of available) {
    const p = parseModelId(id);
    if (!p || p.family !== family) continue;
    if (
      best === null ||
      p.major > best.major ||
      (p.major === best.major && p.minor > best.minor) ||
      (p.major === best.major && p.minor === best.minor && best.long && !p.long)
    ) {
      best = p;
    }
  }
  if (!best) return null;
  return opts?.preferLong ? longVariantOf(best.id, available) : best.id;
}

/**
 * L'id con la finestra da 1M corrispondente a `id`, se questo host la può
 * servire; altrimenti `id` invariato.
 *
 * Non basta appendere `[1m]` a tutto: il suffisso è servito dal beta
 * `context-1m-2025-08-07`, che NON copre ogni famiglia. Misurato il 3 agosto
 * 2026 sulla CLI 2.1.220: `claude-opus-5[1m]` e `claude-sonnet-5[1m]`
 * rispondono a un prompt da 250k token, mentre `claude-haiku-4-5[1m]` muore con
 * un 400 «The long context beta is not yet available for this subscription» —
 * cioè a turno già partito, come errore in faccia all'umano.
 *
 * Quindi la domanda «questa famiglia regge il milione?» non si risponde con una
 * lista scritta a mano (che invecchia come è già invecchiato `claude-opus-4-8`
 * inchiodato nel dispatcher): si guarda se la CLI annuncia ALMENO UN id `[1m]`
 * di quella famiglia. Se lo annuncia, la finestra lunga è disponibile e la si
 * chiede anche per la versione più recente, che il suo gemello `[1m]` può non
 * averlo ancora nella tabella del binario (`claude-sonnet-5[1m]` funziona pur
 * non comparendo nello scan). Se non lo annuncia — haiku, e fable che il
 * milione ce l'ha già di suo — si resta sull'id nudo.
 */
export function longVariantOf(id: string, available: readonly string[]): string {
  const p = parseModelId(id);
  if (!p) return id;
  if (p.long) return id;
  const familySupportsLong = available.some((other) => {
    const q = parseModelId(other);
    return q?.family === p.family && q.long;
  });
  return familySupportsLong ? `${p.id}[1m]` : p.id;
}

/** La famiglia di un id (`claude-opus-5[1m]` → `opus`), o `null` se non è un
 *  id Claude riconoscibile. */
export function familyOf(id: string): string | null {
  return parseModelId(id)?.family ?? null;
}

/**
 * Raw ids → the shortlist a human should see. Pure, so the messy part is
 * testable without a 256MB binary on disk.
 *
 * Two rules do the work:
 *  • a bare-major id is dropped when a minor of the SAME major exists
 *    (`claude-opus-4` is just an alias for the 4.x series once `claude-opus-4-8`
 *    is on the list — but `claude-opus-5` stays, since there is no `5-x`);
 *  • only the newest `GENERATIONS_PER_FAMILY` versions per family survive, each
 *    followed by its `[1m]` variant when the CLI knows one.
 */
export function selectCurrentModels(ids: Iterable<string>): string[] {
  const parsed: ParsedModel[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (seen.has(raw)) continue;
    seen.add(raw);
    const p = parseModelId(raw);
    if (p) parsed.push(p);
  }
  if (parsed.length === 0) return [];

  // A version is "real" if any id for it carries a minor component.
  const hasMinor = new Set(parsed.filter((p) => !p.bare).map((p) => `${p.family}-${p.major}`));
  const kept = parsed.filter((p) => !(p.bare && hasMinor.has(`${p.family}-${p.major}`)));

  const out: string[] = [];
  for (const family of FAMILY_ORDER) {
    const versions = new Map<string, ParsedModel[]>();
    for (const p of kept) {
      if (p.family !== family) continue;
      const key = `${p.major}.${p.minor}`;
      const bucket = versions.get(key);
      if (bucket) bucket.push(p);
      else versions.set(key, [p]);
    }
    const ordered = [...versions.entries()]
      .sort((a, b) => {
        const [aMaj, aMin] = a[0].split(".").map(Number) as [number, number];
        const [bMaj, bMin] = b[0].split(".").map(Number) as [number, number];
        return bMaj - aMaj || bMin - aMin;
      })
      .slice(0, GENERATIONS_PER_FAMILY);
    for (const [, bucket] of ordered) {
      // Base id before its long-window twin, so the plain model leads.
      for (const p of bucket.sort((a, b) => Number(a.long) - Number(b.long))) out.push(p.id);
    }
  }
  return out;
}

/** Comfortably longer than any model id, so a hit is never truncated. */
const WINDOW = 48;

/**
 * A model id, anchored at a hit. The boundary guards matter: without the
 * trailing one, `claude-opus-4-20250514` (a dated alias) would yield the bogus
 * prefix `claude-opus-4-20`, and `claude-fable-5.md` (a doc filename) would
 * yield `claude-fable-5` from a match that is not a model reference. Minor
 * versions are capped at two digits for the same reason.
 *
 * A LETTER after the id is a boundary, not a continuation. Claude Code 2.1.354
 * packs its string table with no separator, so ids sit glued to the next
 * string: `claude-haiku-5-5claude-sonnet-5-5anthropic.`,
 * `inderclaude-sonnet-5[1m]claude-sonnet-5-6tier_8_40`. The old guard refused
 * a following letter and the picker lost Sonnet 5.6, Sonnet 5.5 and Haiku 5.5.
 * What still continues an id is a digit, `.`, `-` or `[`: the near-misses above.
 */
const MODEL_ID_AT_START = /^claude-(?:opus|sonnet|haiku|fable)-\d{1,2}(?:-\d{1,2})?(?:\[1m\])?(?![\d.\-[])/;

/** A char that makes a hit the tail of a longer token (`anthropic.claude-…`, `x-claude-…`). Letters and digits are glue, see above. */
const CONTINUES_TOKEN = /[.\-[]/;

const NEEDLE = Buffer.from("claude-", "latin1");

/**
 * Collect ids from one buffer. `final` = this is the last buffer, so a match
 * running to the very end is real; mid-stream those are left to the next chunk
 * (which re-scans them with their trailing bytes attached) — otherwise a hit
 * cut by the chunk edge could match a bogus prefix like `claude-opus-4-2` out
 * of `claude-opus-4-20250514`.
 */
function collectFrom(buf: Buffer, final: boolean, into: CliScan): void {
  let from = 0;
  for (;;) {
    const idx = buf.indexOf(NEEDLE, from);
    if (idx === -1) break;
    from = idx + 1;
    if (!final && idx + WINDOW > buf.length) break;
    const text = buf.subarray(idx, idx + WINDOW).toString("latin1");
    // Every hit is kept as raw bytes: `cliHasModel` asks them about an id the
    // live list names, whatever sits before it.
    into.hits.add(text);
    // The char BEFORE the hit decides whether this is an id or the tail of a
    // longer token (a dotted vendor prefix, a dashed name). A letter or a digit
    // is the previous string glued on, see MODEL_ID_AT_START.
    if (idx > 0 && CONTINUES_TOKEN.test(String.fromCharCode(buf[idx - 1]!))) continue;
    const m = MODEL_ID_AT_START.exec(text);
    if (m) into.ids.add(m[0]);
  }
}

/** What one pass over the binary found: the ids it parsed, and the raw bytes after every `claude-`. */
interface CliScan {
  ids: Set<string>;
  hits: Set<string>;
}

/**
 * Whether the binary's bytes contain `id` as a whole id. This is the gate for
 * an id only the live list knows: the CLI can run a model only if its own
 * table names it (the API listing a model the installed CLI predates is not
 * enough, see the 400 of September in native/model-catalog.ts).
 */
export function cliHasModel(hits: Iterable<string>, id: string): boolean {
  for (const hit of hits) {
    if (hit.startsWith(id) && !/^[\d.\-[]/.test(hit.slice(id.length))) return true;
  }
  return false;
}

/**
 * The CLI's catalog: what the scan parsed plus every live id the bytes contain,
 * through the same cut (`selectCurrentModels`). An id only the API knows stays out.
 */
export function cliCatalog(scan: { ids: Iterable<string>; hits: Iterable<string> }, live: readonly string[]): string[] {
  const hits = [...scan.hits];
  return selectCurrentModels([...scan.ids, ...live.filter((id) => cliHasModel(hits, id))]);
}

/**
 * Scan a CLI binary (or JS bundle) for model-id literals. Never throws.
 *
 * Runs `Buffer.indexOf("claude-")` (native memchr-class search) and only
 * decodes the ~48 bytes around each hit. Regexing the whole file as latin1
 * text instead costs ~18s on the 256MB native binary — long enough that the
 * first provider-snapshot request would visibly hang.
 */
export async function scanCliForModelIds(cliPath: string): Promise<string[]> {
  return [...(await scanCli(cliPath)).ids];
}

async function scanCli(cliPath: string): Promise<CliScan> {
  const found: CliScan = { ids: new Set(), hits: new Set() };

  await new Promise<void>((resolve) => {
    let stream: ReturnType<typeof createReadStream>;
    try {
      stream = createReadStream(cliPath, { highWaterMark: 8 * 1024 * 1024 });
    } catch {
      resolve();
      return;
    }
    // Carry the tail of each chunk into the next one: an id straddling a chunk
    // boundary would otherwise be split in half and lost.
    let tail: Buffer = Buffer.alloc(0);
    stream.on("data", (chunk: string | Buffer) => {
      const incoming = Buffer.from(chunk as Buffer);
      const buf = tail.length ? Buffer.concat([tail, incoming]) : incoming;
      collectFrom(buf, false, found);
      tail = Buffer.from(buf.subarray(Math.max(0, buf.length - WINDOW)));
    });
    stream.on("error", () => resolve());
    stream.on("close", () => { collectFrom(tail, true, found); resolve(); });
    stream.on("end", () => { collectFrom(tail, true, found); resolve(); });
  });
  return found;
}

interface CacheEntry {
  /** Identity of the scanned file: a CLI upgrade must invalidate this. */
  key: string;
  scan: CliScan;
  models: string[];
}

let cache: CacheEntry | null = null;
let inflight: Promise<CliScan> | null = null;

function cacheKeyFor(cliPath: string): string {
  try {
    const st = statSync(cliPath);
    return `${cliPath}:${st.size}:${st.mtimeMs}`;
  } catch {
    return `${cliPath}:missing`;
  }
}

/**
 * The models the installed CLI accepts, newest-first, cached until the binary
 * changes (a CLI upgrade swaps path/mtime, so the next call rescans).
 *
 * The scan reads a few hundred MB once per CLI version; concurrent callers
 * share the same in-flight promise instead of each starting their own.
 */
export async function discoverClaudeModels(cliPath: string, live: readonly string[] = []): Promise<string[]> {
  // A bare command name (resolveCliPath's last resort, PATH `claude`) is not a file we can read:
  // resolve it through PATH first. Without this a node whose CLI lives only on PATH scanned
  // nothing and advertised FALLBACK_MODELS, so cards pinned to newer ids never went there.
  const file = cliPath.includes("/") || cliPath.includes("\\") ? cliPath : (Bun.which(cliPath, { PATH: process.env.PATH ?? "" }) ?? cliPath);
  const key = cacheKeyFor(file);
  let scan = cache && cache.key === key ? cache.scan : null;
  if (!scan) {
    inflight ??= scanCli(file)
      .catch((): CliScan => ({ ids: new Set(), hits: new Set() }))
      .finally(() => { inflight = null; });
    scan = await inflight;
  }
  // The live list changes without the binary changing: the union is recomputed, the scan is not.
  let models = cliCatalog(scan, live);
  if (models.length === 0) models = [...FALLBACK_MODELS];
  cache = { key, scan, models };
  return models;
}

/**
 * La lista già scoperta, senza aspettare (e senza far partire) uno scan.
 *
 * Serve a chi decide un default in un punto SINCRONO — lo spawn di una chat —
 * e che altrimenti dovrebbe ripiegare per sempre su `FALLBACK_MODELS`, cioè su
 * una lista scritta a mano: esattamente il modo in cui questo repo è rimasto su
 * Opus 4.8 per settimane. Con la cache calda (la popola il primo `/api/providers`)
 * il default segue la CLI installata; a freddo il chiamante usa il fallback.
 */
export function cachedClaudeModels(): string[] | null {
  return cache?.models ?? null;
}

/**
 * Il modello di una CHAT quando nessuno ne ha scelto uno: né il topic, né il
 * picker, né le impostazioni. Era `claude-sonnet-5`, cioè ogni conversazione
 * aperta senza toccare il selettore partiva un gradino sotto lo standard
 * dichiarato ovunque nel repo («l'umano lavora normalmente su opus») — e in
 * silenzio, perché il picker mostra il modello scelto, non quello ripiegato.
 *
 * Opus più recente **con la finestra da 1M**, non da 200k: un id nudo è da 200k
 * anche sulla generazione 5, e il default deve essere la finestra grande (scelta
 * esplicita di Attilio, 3 agosto 2026). L'id non è scritto a mano — famiglia +
 * `preferLong` sulla lista che la CLI annuncia davvero, con `FALLBACK_MODELS`
 * solo a cache fredda.
 *
 * Vive QUI e non nel provider che la usa perché non ha più un solo lettore: un
 * pin vuoto su `topics.model` non vuol dire «nessun modello», vuol dire QUESTO,
 * e chiunque debba dimensionare la finestra di una chat senza pin deve poter
 * fare la stessa domanda. Quando stava chiusa in `claude-code.ts`,
 * `scripts/token-live.ts` leggeva il pin grezzo, cadeva sul nome nudo che la CLI
 * scrive nel transcript e stampava 288% di riempimento.
 */
export function defaultChatModel(): string {
  const available = cachedClaudeModels() ?? FALLBACK_MODELS;
  return (
    newestOfFamily("opus", available, { preferLong: true })
    ?? newestOfFamily("opus", FALLBACK_MODELS, { preferLong: true })
    ?? "claude-opus-5[1m]"
  );
}

// Niente `resetClaudeModelCache()`: era nato come test seam e nessun test l'ha
// mai chiamato (`claude-models.test.ts` costruisce il suo scenario e legge il
// risultato). Un seam senza test non è un'interfaccia, è una funzione che
// azzera una cache di produzione e che nessuno controlla.

/**
 * MSEL-09: which Claude models are the current generation of their family.
 * Current = the newest version of each family (`newestOfFamily`), its `[1m]`
 * twin included; every older version is `older` and folds under the selector's
 * fold of other models. An id this parser does not read stays current:
 * nothing is folded on a guess. Only `generation`: no descriptions written by
 * hand (the hand-written catalog of CommandMenu was removed on purpose).
 */
export function claudeModelGenerations(models: readonly string[]): Record<string, { generation: 'current' | 'older' }> {
  const out: Record<string, { generation: 'current' | 'older' }> = {};
  for (const id of models) {
    const p = parseModelId(id.replace(/-\d{8}$/, ''));
    if (!p) continue;
    const newest = parseModelId(newestOfFamily(p.family, models.map((m) => m.replace(/-\d{8}$/, ''))) ?? '');
    const current = !newest || (p.major === newest.major && p.minor === newest.minor);
    out[id] = { generation: current ? 'current' : 'older' };
  }
  return out;
}

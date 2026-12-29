/**
 * Le credenziali OAuth con cui il runtime nativo parla ad Anthropic.
 *
 * PERCHÉ ESISTE QUESTO FILE, che è la domanda vera. Fino a oggi ogni turno di
 * Topics passava da una CLI: `claude`, `codex`, o un adattatore ACP. La CLI
 * teneva le credenziali, faceva il refresh, parlava con l'API — e noi le
 * parlavamo attraverso stdio, pagando un processo Node INTERO per sessione
 * (~206 MB misurati). Il runtime nativo toglie il tramite: chiama l'API in
 * proprio, e allora deve saper fare da sé la cosa che la CLI faceva per noi.
 *
 * DA DOVE ARRIVANO I TOKEN, e perché NON li chiediamo noi. Il login lo fa
 * l'utente con la CLI ufficiale (`claude` → `/login`), che scrive il risultato
 * in `~/.claude/.credentials.json`. Qui si LEGGE quel file: non c'è un flusso
 * di login dentro Topics, non c'è una finestra che chiede le credenziali di
 * Claude, non c'è niente che assomigli a un login offerto da noi. È una scelta
 * deliberata e sta scritta qui perché non venga «semplificata» un domani da chi
 * trova scomodo dipendere da un file altrui.
 *
 * IL REFRESH INVECE È NOSTRO, e va spiegato perché sembra in contraddizione.
 * Un access token dura 8 ore; scaduto quello, senza refresh il runtime muore
 * finché l'utente non riapre la CLI. Rinnovare un token che l'utente ci ha già
 * concesso è manutenzione della sessione che ha aperto lui, non un login nuovo:
 * nessuna credenziale viene chiesta, nessuna schermata di consenso appare.
 *
 * SI SCRIVE DOVE SI È LETTO. Il refresh token RUOTA a ogni rinnovo: quello
 * vecchio muore. Se leggessimo da `~/.claude` senza riscriverci, il primo
 * refresh nostro invaliderebbe silenziosamente la CLI dell'utente — che
 * scoprirebbe di essere sloggato al prossimo `claude`, senza capire perché.
 * È già successo: un test che rinnovava senza salvare ha lasciato un file di
 * credenziali morto per otto ore (2026-08-16).
 */

import { existsSync, readFileSync, writeFileSync, openSync, closeSync, unlinkSync, constants as fsConstants } from "fs";
import { claudeCliUserAgent } from "./cli-user-agent";
import { homedir, userInfo } from "os";
import { join } from "path";
import { spawnSync } from "child_process";
import { runBounded } from "../../lib/bounded-spawn";
import { writeFileAtomic } from "../../lib/atomic-write";
import { createSecretCache, forgetSecrets, isLastingAnswer, keychainStamp, readSecretFile } from "../../lib/secret-cache";
import { defaultKeychainUnlocked } from "../../lib/keychain-unlocked";
import { addKeychainItem, itemToRewrite } from "./keychain-write";

/**
 * Il client id di Claude Code. Non è un segreto (sta in chiaro in ogni
 * installazione della CLI) ed è pubblico per costruzione: in OAuth PKCE il
 * client id identifica l'applicazione, non autentica nessuno.
 */
const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

/**
 * L'endpoint del rinnovo. NON è `console.anthropic.com`: quello risponde 403
 * da Cloudflare (error 1010, «browser signature») a qualunque client che non
 * sia un browser. Il dominio giusto è `platform.claude.com`, e ci si arriva
 * solo con gli header sotto — verificato il 2026-08-16.
 *
 * OAUTH_TOKEN_URL_OVERRIDE: usata solo nei test per puntare a un server finto,
 * e accettata SOLO se punta al loopback.
 *
 * Il vincolo non e' formale. Questo e' l'indirizzo a cui viene spedito il
 * REFRESH TOKEN, cioe' la credenziale piu' preziosa della macchina: senza
 * vincolo, una variabile d'ambiente qualunque — un `.env` copiato, uno script
 * di comodo, una riga in un profilo di shell — la manderebbe altrove, e la
 * risposta finirebbe scritta nel file delle credenziali dell'utente. Il test
 * che la usa alza un server finto su 127.0.0.1, quindi il vincolo non gli costa
 * niente; a un attaccante toglie tutto.
 */
function tokenUrlFromEnv(raw: string | undefined, name = "OAUTH_TOKEN_URL_OVERRIDE", secret = "il refresh token"): string | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname;
  const loopback = host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
  if (!loopback) {
    console.warn(
      `[auth] ${name} ignorata: "${raw}" non punta al loopback. ` +
      `Quell'indirizzo riceverebbe ${secret}.`,
    );
    return null;
  }
  return raw;
}

export const OAUTH_TOKEN_URL_DEFAULT = "https://platform.claude.com/v1/oauth/token";
const TOKEN_URL = tokenUrlFromEnv(process.env.OAUTH_TOKEN_URL_OVERRIDE) ?? OAUTH_TOKEN_URL_DEFAULT;
export { tokenUrlFromEnv };

/** Gli scope che la CLI chiede, e che il rinnovo deve richiedere identici. */
const SCOPES = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

/**
 * Quanto prima della scadenza si rinnova. Cinque minuti: abbastanza da non
 * farsi cogliere a metà di un turno lungo, poco abbastanza da non rinnovare di
 * continuo. Un turno che dura più di così ha comunque il suo retry.
 */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export interface OAuthCredentials {
  accessToken: string;
  refreshToken: string;
  /** Millisecondi epoch. */
  expiresAt: number;
  scopes?: string[];
  subscriptionType?: string;
  /** The CLI's rate-limit tier, e.g. `default_claude_max_20x`: it says which
   *  Max a `max` subscription is. Read for the user menu, never sent as is. */
  rateLimitTier?: string;
}

/** Dove cerchiamo le credenziali, in ordine di preferenza. */
function credentialPaths(): string[] {
  // `HOME` PRIMA di `homedir()`, e non e' un dettaglio da test: su macOS
  // `os.homedir()` legge la home dal database degli utenti e IGNORA `HOME`,
  // quindi un processo che gira con una home diversa da quella dell'utente di
  // login (un servizio, un container, un runner) cercherebbe le credenziali
  // dove non stanno. E' anche l'unico modo di provare i due esiti opposti di
  // `connected` senza dipendere dalla macchina che esegue i test.
  const home = process.env.HOME || homedir();
  return [
    join(home, ".claude", ".credentials.json"),
    join(home, ".jcode", "auth.json"),
  ];
}

// ─── THE KEYCHAIN, where Claude Code actually keeps the token on macOS ──────
//
// The two files above are not where the CLI writes on a Mac: it uses the
// login Keychain, item "Claude Code-credentials", account = the user. The
// file `~/.claude/.credentials.json` is a leftover of an older login: on this
// machine, on 2026-09-03, it held a token revoked 63 days earlier, while the
// Keychain and `~/.jcode/auth.json` held the live one. Reading only the files
// means depending on jcode mirroring the Keychain, and the 401 of that morning
// ("OAuth access token has been revoked", 300ms after Enter) was exactly the
// lag between the CLI rotating the pair and the mirror catching up.
//
// So the Keychain is a candidate too, and the FIRST one: it is the CLI's own
// store, and reading it makes the server see a rotation the moment it happens.
// A renewal done from a Keychain-sourced credential is written BACK to the
// Keychain, because the refresh token rotates and the CLI must find the new
// pair where it looks (writing it anywhere else logs the CLI out).
//
// ON BY DEFAULT on macOS, OFF under `bun test` (NODE_ENV=test): the tests run
// with a temporary HOME and fake credential files, and a candidate that
// ignores HOME would hand them the real token. `TOPICS_CREDENTIALS_KEYCHAIN=0`
// turns it off on a machine; `=1` forces it on (tests that fake `security`).
// Reading it costs one `security` spawn (~30ms) per turn, not per round, and
// the turn's path asks it ASYNCHRONOUSLY (T16): through `spawnSync` those 30ms
// stopped the server's only loop, every other chat and every frame being
// streamed, on every turn. The synchronous runner is left to the callers that
// are synchronous by contract (`hasCredentials`, the plan in the snapshot) and
// to the write of a renewal.
const KEYCHAIN_SERVICE = "Claude Code-credentials";
/** The pseudo-path that marks a Keychain-sourced credential for lock and write. */
export const KEYCHAIN_SOURCE = `keychain:${KEYCHAIN_SERVICE}`;

export interface KeychainRunResult { status: number | null; stdout: string; stderr: string }
export type KeychainRunner = (cmd: string, args: string[], stdin?: string) => KeychainRunResult;
/** The same question, answered without stopping the loop: the one a turn asks. */
export type KeychainRunnerAsync = (cmd: string, args: string[]) => Promise<KeychainRunResult>;

const defaultRunner: KeychainRunner = (cmd, args, stdin) => {
  const r = spawnSync(cmd, args, { encoding: "utf-8", timeout: 5_000, input: stdin });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
// Same command, same 5s deadline. A deadline or a missing binary reads as
// `status: null`, as it did from `spawnSync`.
const defaultAsyncRunner: KeychainRunnerAsync = async (cmd, args) => {
  const r = await runBounded([cmd, ...args], { stdout: "pipe", stderr: "pipe", timeoutMs: 5_000 });
  if (r.timedOut) console.warn("[auth] Keychain read skipped: no answer within 5 s");
  return { status: r.exitCode, stdout: r.stdout, stderr: r.stderr };
};
let _runner: KeychainRunner = defaultRunner;
let _runnerAsync: KeychainRunnerAsync = defaultAsyncRunner;
/**
 * Tests inject a fake `security`; `null` restores the real one. Without `runAsync` the asynchronous
 * path answers through the same fake, so one fake serves both; a test that tells them apart passes both.
 * @internal
 */
export function setKeychainRunnerForTests(run: KeychainRunner | null, runAsync?: KeychainRunnerAsync): void {
  forgetSecrets();
  _runner = run ?? defaultRunner;
  _runnerAsync = runAsync ?? (run ? async (cmd, args) => run(cmd, args) : defaultAsyncRunner);
}

export function keychainEnabled(): boolean {
  if (process.platform !== "darwin") return false;
  const flag = process.env.TOPICS_CREDENTIALS_KEYCHAIN;
  if (flag === "1") return true;
  if (flag === "0") return false;
  return process.env.NODE_ENV !== "test";
}

// ONE SERVICE, POSSIBLY TWO ITEMS. The Keychain keys an item by service AND
// account, and `find-generic-password -s` without `-a` returns whichever item
// it meets first. On 2026-09-13 there were two: the live pair under the login
// user (the account vdm writes, `platform.mjs` `currentUser()`) and a blank one
// under account "unknown" (every token an empty string), created 2026-09-11
// 21:42Z. The service-only lookup returned the blank one for 35 hours: this
// runtime fell back to a stale `~/.jcode/auth.json` and every turn died on
// `invalid_grant`, and the jcode mirror synced nothing. So the login user's
// item is asked for first, and an item without a usable pair never shadows one
// that has it.
// Not `os.userInfo()` alone: under Bun, with USER unset (`env -i`), it answers
// "unknown" instead of reading the user database, and that is exactly how the
// blank item got its account (Claude Code 2.1.269, a Bun binary, launched with
// `env -i` by a test agent). A lookup under "unknown" would find that item again.
function loginUser(): string {
  const fromEnv = process.env.USER || process.env.LOGNAME;
  if (fromEnv) return fromEnv;
  try {
    const name = userInfo().username;
    return name && name !== "unknown" ? name : "";
  } catch { return ""; }
}

/** `-a` values to try, most specific first; `null` means "any account". */
export function keychainAccountsToTry(): Array<string | null> {
  const user = loginUser();
  return user ? [user, null] : [null];
}

function keychainLookup(account: string | null, withSecret: boolean): string[] {
  const args = ["find-generic-password", "-s", KEYCHAIN_SERVICE];
  if (account) args.push("-a", account);
  if (withSecret) args.push("-w");
  return args;
}

// One `security` per lookup and per change of the Keychain (secret-cache.ts).
const _lookups = createSecretCache<KeychainRunResult>();
/** A locked Keychain is not asked: `security` would open the password dialog. */
const LOCKED: KeychainRunResult = { status: null, stdout: "", stderr: "keychain locked" };
let _unlocked: () => boolean | null = defaultKeychainUnlocked;
/** @internal */
export function setKeychainUnlockedForTests(probe: (() => boolean | null) | null): void {
  _unlocked = probe ?? defaultKeychainUnlocked;
}

const keychainClosed = (): boolean => _unlocked() === false;

/**
 * A renewal rotates the refresh token, and a locked Keychain cannot take the new
 * pair back. The files are no way around it: `~/.jcode/auth.json` mirrors the
 * same pair, so renewing from there leaves a spent token in the Keychain. While
 * it is locked nothing is renewed, whatever the source.
 */
export const keychainLockedOut = (): boolean => keychainEnabled() && keychainClosed();
const LOCKED_RENEWAL = "OAUTH_KEYCHAIN_LOCKED: the Keychain is locked, so the Claude credentials cannot be renewed. Unlock it and retry.";

function keptLookup(args: string[], stamp: string | null): KeychainRunResult | null {
  return _lookups.get(args.join("\0"), stamp, keychainClosed) ?? (keychainClosed() ? LOCKED : null);
}

function keepLookup(args: string[], stamp: string | null, r: KeychainRunResult): KeychainRunResult {
  if (isLastingAnswer(r.status)) _lookups.set(args.join("\0"), stamp, r);
  return r;
}

export function findKeychainItem(account: string | null, withSecret: boolean): KeychainRunResult {
  const args = keychainLookup(account, withSecret);
  // The stamp is taken BEFORE the read: a change during it is seen by the next one.
  const stamp = keychainStamp();
  return keptLookup(args, stamp) ?? keepLookup(args, stamp, _runner("security", args));
}

async function findKeychainItemAsync(account: string | null, withSecret: boolean): Promise<KeychainRunResult> {
  const args = keychainLookup(account, withSecret);
  const stamp = keychainStamp();
  return keptLookup(args, stamp) ?? keepLookup(args, stamp, await _runnerAsync("security", args));
}

/** The usable pair in one lookup's answer; `null` for no item, a blank one, or an unreadable one. */
function keychainItemCredentials(r: KeychainRunResult): (OAuthCredentials & { sourcePath: string }) | null {
  if (r.status !== 0 || !r.stdout.trim()) return null;
  try {
    const parsed = parseAnyFormat(JSON.parse(r.stdout.trim()));
    return parsed ? { ...parsed, sourcePath: KEYCHAIN_SOURCE } : null;
  } catch { return null; }
}

export function readKeychainCredentials(): (OAuthCredentials & { sourcePath: string }) | null {
  for (const account of keychainAccountsToTry()) {
    const found = keychainItemCredentials(findKeychainItem(account, true));
    if (found) return found;
  }
  return null;
}

/** `readKeychainCredentials` without stopping the loop: the accounts in the same order. */
async function readKeychainCredentialsAsync(): Promise<(OAuthCredentials & { sourcePath: string }) | null> {
  for (const account of keychainAccountsToTry()) {
    const found = keychainItemCredentials(await findKeychainItemAsync(account, true));
    if (found) return found;
  }
  return null;
}

/**
 * The account of the item a renewal must update: the login user's when that
 * item holds a usable pair (it is the one `readKeychainCredentials` read),
 * otherwise what the service-only lookup reports, otherwise the login user.
 */
function keychainAccount(): string {
  const user = loginUser();
  if (user) {
    const own = findKeychainItem(user, true);
    try {
      if (own.status === 0 && parseAnyFormat(JSON.parse(own.stdout.trim()))) return user;
    } catch { /* not a usable item: fall through */ }
  }
  const r = findKeychainItem(null, false);
  const m = r.status === 0 ? /"acct"<blob>="([^"]+)"/.exec(r.stdout) : null;
  if (m?.[1]) return m[1];
  return user || "claude";
}

/**
 * Written the way the CLI writes it: the whole item is one JSON document and
 * the sibling keys (`mcpOAuth`, `scopes`, `subscriptionType`, `rateLimitTier`)
 * are the CLI's, so they are preserved and only the rotating pair changes.
 * `-U` updates the item in place instead of adding a duplicate.
 */
export function writeKeychainCredentials(next: OAuthCredentials): void {
  // Stopped before any `security`: on a locked Keychain it opens the password dialog.
  if (keychainClosed()) throw new Error("keychain write failed: the keychain is locked");
  // The item is rewritten whole: its sibling keys are read now, not from memory.
  forgetSecrets();
  const account = keychainAccount();
  const doc = itemToRewrite(findKeychainItem(account, true));
  const previous = (doc.claudeAiOauth && typeof doc.claudeAiOauth === "object" ? doc.claudeAiOauth : {}) as Record<string, unknown>;
  doc.claudeAiOauth = {
    ...previous,
    accessToken: next.accessToken,
    refreshToken: next.refreshToken,
    expiresAt: next.expiresAt,
  };
  const r = addKeychainItem(_runner, KEYCHAIN_SERVICE, account, JSON.stringify(doc), () => {
    forgetSecrets();
    return keychainItemCredentials(findKeychainItem(account, true))?.refreshToken === next.refreshToken;
  });
  forgetSecrets();
  if (r.status !== 0) throw new Error(`keychain write failed: ${r.stderr.trim() || `exit ${r.status}`}`);
}

/**
 * Legge le credenziali dal file che ne ha di UTILIZZABILI.
 *
 * Due formati, perché i due file che le contengono sono scritti da due
 * programmi diversi e nessuno dei due è nostro. Si accetta ciò che si trova
 * invece di pretendere una forma: se un domani cambia, il runtime deve
 * degradare a «non autenticato», non esplodere.
 *
 * NON si prende la prima che si trova, ed è una lezione pagata. Su questa
 * macchina `~/.claude/.credentials.json` esisteva, era ben formato, e il suo
 * refresh token era morto da 45 giorni: prendendolo per primo il runtime
 * falliva l'autenticazione pur avendo, nel file accanto, una credenziale
 * perfettamente viva. «C'è un file» e «c'è una credenziale che funziona» sono
 * due domande diverse.
 *
 * L'ordine quindi è: prima chi ha un access token ANCORA valido, poi chi ne ha
 * uno scaduto ma rinnovabile (si scoprirà provando), infine niente. Un access
 * token vivo è l'unica prova non ambigua che quella catena di credenziali è
 * ancora buona.
 */
export function readCredentials(opts: { keychain?: boolean } = {}): OAuthCredentials | null {
  const kc = keychainEnabled() && opts.keychain !== false ? readKeychainCredentials() : null;
  return pickCredentials(kc ? [kc, ...fileCredentials()] : fileCredentials());
}

/**
 * `readCredentials` for the snapshot (provider diagnosis, plan labels): the same candidates in the
 * same order, the Keychain asked without stopping the loop and with a deadline. A Keychain that does
 * not answer reads as "no item" for this beat, and the skip is logged by the runner.
 */
export async function readCredentialsOffLoop(): Promise<OAuthCredentials | null> {
  const kc = keychainEnabled() ? await readKeychainCredentialsAsync() : null;
  return pickCredentials(kc ? [kc, ...fileCredentials()] : fileCredentials());
}

/**
 * `readCredentials` for the turn's path: the same candidates in the same order,
 * the Keychain asked without stopping the loop. Read on every call, as before:
 * an account switched with the CLI counts from the next turn.
 */
async function readCredentialsAsync(): Promise<OAuthCredentials | null> {
  const candidates = await allCandidatesAsync();
  const usable = candidates.filter((c) => !isExhausted(c));
  if (candidates.length > 0 && usable.length === 0) throw allAccountsExhausted(candidates);
  return pickCredentials(usable);
}

// ─── ACCOUNT FAILOVER: a spent account is skipped until its reset ───────────
//
// A credential source is an account. When the API says the plan and the credit
// balance are spent (400 `credit balance is too low`, or a 429 whose usage
// window has a published end), the account that sent the request is marked
// spent until that moment and the turn goes on with the next one, in the same
// round, with the same history. Only when every account is spent does the turn
// stop, and the error names them all and says when the first one frees up.
// The mark lives in memory: a restart asks the API again, which is cheap.

type Candidate = OAuthCredentials & { sourcePath: string };

/** When a 400 gives no end (credit exhaustion publishes none), the account is tried again after this. */
export const EXHAUSTED_FALLBACK_MS = 30 * 60_000;

const _exhausted = new Map<string, number>();

/** The chain a credential belongs to: the refresh token survives access-token renewals. */
function accountKey(c: OAuthCredentials): string {
  return c.refreshToken || c.accessToken;
}

function accountLabel(c: Candidate): string {
  const home = process.env.HOME || homedir();
  return c.sourcePath.startsWith(home) ? `~${c.sourcePath.slice(home.length).replace(/\\/g, "/")}` : c.sourcePath;
}

function isExhausted(c: OAuthCredentials): boolean {
  const untilMs = _exhausted.get(accountKey(c));
  if (untilMs === undefined) return false;
  if (untilMs > Date.now()) return true;
  _exhausted.delete(accountKey(c));
  return false;
}

export class AllAccountsExhaustedError extends Error {
  constructor(message: string, readonly untilMs: number) {
    super(message);
    this.name = "AllAccountsExhaustedError";
  }
}

function allAccountsExhausted(candidates: Candidate[]): AllAccountsExhaustedError {
  const marks = candidates.map((c) => ({ label: accountLabel(c), untilMs: _exhausted.get(accountKey(c)) ?? 0 }));
  const first = Math.min(...marks.map((m) => m.untilMs));
  const names = marks.map((m) => `${m.label} (until ${new Date(m.untilMs).toISOString()})`).join(", ");
  return new AllAccountsExhaustedError(
    `API 429: usage window exhausted, resets at ${new Date(first).toISOString()}: every account is spent: ${names}`,
    first,
  );
}

/** Every credential found, the Keychain items first, one per chain. */
async function allCandidatesAsync(): Promise<Candidate[]> {
  const all: Candidate[] = [];
  if (keychainEnabled()) {
    for (const account of keychainAccountsToTry()) {
      const found = keychainItemCredentials(await findKeychainItemAsync(account, true));
      if (found) all.push(found);
    }
  }
  all.push(...fileCredentials());
  const seen = new Set<string>();
  return all.filter((c) => {
    const key = accountKey(c);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The API refused `staleToken` for want of quota or credit: marks its account
 * spent until `untilMs` (a default cooldown when null) and returns the next
 * account's token. Null when the token belongs to no known account (nothing to
 * switch from). Throws `AllAccountsExhaustedError` when no account is left.
 */
export async function switchAccountAfterExhaustion(staleToken: string, untilMs: number | null): Promise<string | null> {
  const spent = (await allCandidatesAsync()).find((c) => c.accessToken === staleToken);
  if (!spent) return null;
  _exhausted.set(accountKey(spent), untilMs ?? Date.now() + EXHAUSTED_FALLBACK_MS);
  return await getAccessToken();
}

/** @internal */
export function resetExhaustedAccountsForTests(): void {
  _exhausted.clear();
}

function fileCredentials(): Array<OAuthCredentials & { sourcePath: string }> {
  const candidates: Array<OAuthCredentials & { sourcePath: string }> = [];
  for (const path of credentialPaths()) {
    try {
      const raw = JSON.parse(readSecretFile(path));
      const parsed = parseAnyFormat(raw);
      if (parsed) candidates.push({ ...parsed, sourcePath: path });
    } catch {
      // File assente o illeggibile: si prova il prossimo. Non è un guasto —
      // è la macchina di chi non ha mai fatto login.
    }
  }
  return candidates;
}

function pickCredentials(candidates: Array<OAuthCredentials & { sourcePath: string }>): OAuthCredentials | null {
  if (candidates.length === 0) return null;
  const now = Date.now();
  // Un access token ancora valido vince su tutto: è l'unica prova certa.
  const live = candidates.find((c) => c.expiresAt - now > REFRESH_MARGIN_MS);
  if (live) return live;
  // Nessuno vivo: si tenta il rinnovo sul meno vecchio, che è quello con più
  // probabilità di avere un refresh token ancora buono.
  return candidates.sort((a, b) => b.expiresAt - a.expiresAt)[0]!;
}

/** Da dove sono state lette le ultime credenziali, per riscriverci sopra. */
let _sourcePath: string | null = null;

function parseAnyFormat(raw: unknown): OAuthCredentials | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, any>;

  // Formato Claude Code: { claudeAiOauth: { accessToken, refreshToken, expiresAt } }
  const cc = o.claudeAiOauth;
  // Il token di `claude setup-token` non ha refresh token ma vale (scartarlo: invalid_grant su Jarvis, 04/11).
  if (cc?.accessToken && (cc?.refreshToken || cc?.refreshToken === null)) {
    return {
      accessToken: cc.accessToken,
      refreshToken: cc.refreshToken ?? "",
      expiresAt: Number(cc.expiresAt) || 0,
      scopes: cc.scopes,
      subscriptionType: cc.subscriptionType,
      rateLimitTier: cc.rateLimitTier,
    };
  }

  // Formato jcode: { anthropic_accounts: [{ access, refresh, expires }] }
  const acct = Array.isArray(o.anthropic_accounts) ? o.anthropic_accounts[0] : null;
  if (acct?.access && acct?.refresh) {
    return {
      accessToken: acct.access,
      refreshToken: acct.refresh,
      expiresAt: Number(acct.expires) || 0,
    };
  }

  return null;
}

/**
 * Riscrive le credenziali NEL FORMATO del file da cui venivano.
 *
 * Preserva il resto del contenuto: quei file non sono nostri e contengono
 * campi che non conosciamo (altri account, preferenze). Si tocca solo ciò che
 * il rinnovo ha cambiato.
 *
 * Scrittura atomica (tmp + rename) e permessi 0600: un file di credenziali
 * scritto a metà da un crash è un utente sloggato, e leggibile dal resto del
 * sistema è peggio ancora.
 *
 * Esportata per una ragione sola: è il codice che tocca i file di credenziali
 * VERI dell'utente, e il ramo che lo esegue (token scaduto) non gira quasi mai
 * — su una macchina con un token fresco resta silenzioso per otto ore, e il
 * giorno che sbaglia lascia sloggata la CLI. Provarlo su file finti è l'unico
 * modo di sapere che funziona prima che serva.
 */
export function writeCredentials(path: string, next: OAuthCredentials): void {
  if (path === KEYCHAIN_SOURCE) { writeKeychainCredentials(next); return; }
  let doc: Record<string, any> = {};
  try { doc = JSON.parse(readFileSync(path, "utf-8")); } catch { /* si riscrive da zero */ }

  if (doc.claudeAiOauth) {
    doc.claudeAiOauth = {
      ...doc.claudeAiOauth,
      accessToken: next.accessToken,
      refreshToken: next.refreshToken,
      expiresAt: next.expiresAt,
    };
  } else if (Array.isArray(doc.anthropic_accounts) && doc.anthropic_accounts[0]) {
    doc.anthropic_accounts[0] = {
      ...doc.anthropic_accounts[0],
      access: next.accessToken,
      refresh: next.refreshToken,
      expires: next.expiresAt,
    };
  } else {
    doc.claudeAiOauth = {
      accessToken: next.accessToken,
      refreshToken: next.refreshToken,
      expiresAt: next.expiresAt,
    };
  }

  // Atomic, with the temp beside the target (see atomic-write.ts). Nothing is
  // left in the temp folder: the old `mkdtempSync(tmpdir())` made one per renewal.
  writeFileAtomic(path, JSON.stringify(doc, null, 2), { mode: 0o600 });
}

/**
 * Lucchetto fra processi sul file delle credenziali.
 *
 * PROTOCOLLO. Il lock è un file `<cred>.lock` creato con O_EXCL: il kernel
 * garantisce che uno solo ci riesce, anche fra processi diversi sullo stesso
 * filesystem. Chi non riesce attende, rileggendo il file ogni LOCK_RETRY_MS
 * millisecondi, fino a LOCK_TIMEOUT_MS. Dopo LOCK_STALE_MS il lock viene
 * considerato abbandonato (processo morto) e rimosso.
 *
 * DOUBLE-CHECK. Dopo aver preso il lock si RILEGGE le credenziali: se nel
 * frattempo un altro processo ha già rinnovato, il token sul disco è già fresco
 * e non si fa un secondo rinnovo — si usa quello.
 *
 * `_inFlight` resta per il caso intra-processo (dieci sessioni nello stesso
 * server che partono insieme): è il percorso veloce, senza I/O di lock.
 */
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 20_000;
const LOCK_RETRY_MS = 50;
// Leave time to persist the rotating pair before another process may regard
// our lock as abandoned. The signal also bounds response-body consumption.
export const OAUTH_REFRESH_TIMEOUT_MS = 10_000;

function lockPath(credPath: string): string {
  // The Keychain has no file to sit next to: its lock lives beside the CLI's
  // legacy file, the one path every process on this machine agrees on.
  if (credPath === KEYCHAIN_SOURCE) return join(process.env.HOME || homedir(), ".claude", ".credentials.keychain.lock");
  return credPath + ".lock";
}

/** Tenta di prendere il lock. Ritorna true se riesce, false se il timeout scade. */
async function acquireLock(credPath: string): Promise<boolean> {
  const lp = lockPath(credPath);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      // O_EXCL garantisce atomicità: uno solo fra tutti i processi ci riesce.
      const fd = openSync(lp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return true;
    } catch (e: unknown) {
      // EEXIST = qualcun altro lo tiene. Si controlla se è stantio.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw e;

      // Controlla se il lock è stantio (processo morto).
      try {
        const meta = JSON.parse(readFileSync(lp, "utf-8")) as { pid: number; at: number };
        if (Date.now() - meta.at > LOCK_STALE_MS) {
          // Lock abbandonato: lo rimuoviamo. Se due processi lo rilevano
          // insieme, il loser di unlink ottiene ENOENT e ricomincia il loop.
          try { unlinkSync(lp); } catch { /* già rimosso da un altro */ }
          continue;
        }
      } catch { /* lock sparito o illeggibile: si riprova */ }

      await new Promise<void>((res) => setTimeout(res, LOCK_RETRY_MS));
    }
  }
  return false;
}

function releaseLock(credPath: string): void {
  try { unlinkSync(lockPath(credPath)); } catch { /* già rimosso */ }
}

/**
 * Rinnova l'access token usando il refresh token.
 *
 * Gli header non sono decorativi: senza `user-agent` e `anthropic-beta`
 * Cloudflare risponde 403 prima ancora che Anthropic veda la richiesta. Sono
 * stati trovati per tentativi il 2026-08-16 e sono il motivo per cui questa
 * funzione ha una forma così precisa.
 */
export async function refreshCredentials(current: OAuthCredentials): Promise<OAuthCredentials> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    signal: AbortSignal.timeout(OAUTH_REFRESH_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": claudeCliUserAgent(),
      "anthropic-beta": "oauth-2025-04-20,claude-code-20250219",
    },
    body: JSON.stringify({
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
      client_id: CLIENT_ID,
      scope: SCOPES,
    }),
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`OAUTH_REFRESH_FAILED ${res.status}: ${detail.slice(0, 200)}`);
  }

  const out = (await res.json()) as Record<string, any>;
  return {
    accessToken: out.access_token,
    // Il refresh token RUOTA: tenere il vecchio significa perdere l'accesso al
    // prossimo rinnovo. Si prende quello nuovo, sempre.
    refreshToken: out.refresh_token ?? current.refreshToken,
    expiresAt: Date.now() + Number(out.expires_in ?? 28800) * 1000,
    scopes: typeof out.scope === "string" ? out.scope.split(" ") : current.scopes,
    subscriptionType: current.subscriptionType,
    rateLimitTier: current.rateLimitTier,
  };
}

/**
 * A RENEWED PAIR THE DISK REFUSED.
 *
 * The refresh token rotates: the moment the token endpoint answers, the one
 * still on disk is dead. If the write then fails (Keychain locked, read-only
 * file, full disk), the only live refresh token on this machine is the one in
 * memory. Returning it and forgetting it, as before, meant the next renewal
 * re-read the dead one from disk and failed: a /login, and the CLI logged out.
 *
 * So the pair is kept here, preferred over the disk, and every read retries
 * the write until it lands. It is dropped only when the write succeeds or when
 * the source it belongs to now holds a different chain (a new /login there).
 * `replacedRefresh` is what that source held when the write failed: anything
 * else there means somebody wrote after us.
 */
let _unsaved: {
  creds: OAuthCredentials;
  sourcePath: string;
  replacedRefresh: string | null;
  error: string;
} | null = null;

/** Why the last renewal is still only in memory, or `null` if it is saved. */
export function unsavedCredentialsError(): string | null {
  return _unsaved ? _unsaved.error : null;
}

/** The credentials stored at ONE source, whatever the other sources hold. */
async function readSource(sourcePath: string): Promise<OAuthCredentials | null> {
  if (sourcePath === KEYCHAIN_SOURCE) return readKeychainCredentialsAsync();
  try { return parseAnyFormat(JSON.parse(readSecretFile(sourcePath))); }
  catch { return null; }
}

/**
 * Is the source GONE (a logout), rather than unreadable for now? A file source
 * that does not exist, or a Keychain service with no item at all (`security`
 * answers 44, errSecItemNotFound; a locked Keychain answers otherwise and is
 * only "unreadable for now").
 */
async function sourceVanished(sourcePath: string): Promise<boolean> {
  if (sourcePath === KEYCHAIN_SOURCE) return (await findKeychainItemAsync(null, false)).status === 44;
  return !existsSync(sourcePath);
}

function describeWriteError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `renewedFrom` is the refresh token the renewal spent, i.e. what the source
 * held when it was read. Re-reading the source here instead gave `null` when
 * the write failed because the source had just become unreadable (a Keychain
 * that locked between the read and the write), and a `null` made the very
 * chain we renewed look like a new /login: the only live pair was dropped.
 */
function rememberUnsaved(sourcePath: string, next: OAuthCredentials, err: unknown, renewedFrom: string): void {
  const replacedRefresh = _unsaved?.sourcePath === sourcePath
    ? _unsaved.replacedRefresh
    : renewedFrom;
  const error = `OAUTH_CREDENTIALS_NOT_SAVED: rinnovo riuscito ma non salvato in ${sourcePath}: ${describeWriteError(err)}`;
  _unsaved = { creds: next, sourcePath, replacedRefresh, error };
  // Never the token itself: the path and the reason are enough to act on.
  console.error(`[auth] ${error}. Tengo le credenziali in memoria e riprovo a ogni richiesta.`);
}

/**
 * The credentials to use: the unsaved pair if there is one (after one more
 * attempt at saving it), else whatever `readCredentials` picks.
 */
async function currentCredentials(): Promise<(OAuthCredentials & { sourcePath?: string }) | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const pending = _unsaved;
    if (!pending) break;
    const onSource = await readSource(pending.sourcePath);
    // A source that VANISHED was changed elsewhere too: a logout deleted
    // it, and writing our pair back would undo the logout.
    const vanished = onSource ? false : await sourceVanished(pending.sourcePath);
    // The reads above wait on `security`, and a renewal may have replaced or
    // saved the pending pair meanwhile. Deciding on the pair we started from
    // would write a spent pair back over the renewed one, or drop the renewed
    // one: read again for the state that is there now.
    if (_unsaved !== pending) continue;
    const changedElsewhere = onSource
      ? onSource.refreshToken !== pending.replacedRefresh && onSource.refreshToken !== pending.creds.refreshToken
      : vanished;
    if (changedElsewhere) {
      // A new chain was written there by somebody else: ours is moot.
      _unsaved = null;
    } else if (onSource && onSource.refreshToken === pending.creds.refreshToken) {
      _unsaved = null;
    } else {
      try {
        writeCredentials(pending.sourcePath, pending.creds);
        _unsaved = null;
        console.warn(`[auth] credenziali rinnovate salvate in ${pending.sourcePath} al nuovo tentativo.`);
      } catch (err) {
        pending.error = `OAUTH_CREDENTIALS_NOT_SAVED: rinnovo riuscito ma non salvato in ${pending.sourcePath}: ${describeWriteError(err)}`;
      }
      return { ...pending.creds, sourcePath: pending.sourcePath };
    }
    break;
  }
  return await readCredentialsAsync() as (OAuthCredentials & { sourcePath?: string }) | null;
}

/** Un rinnovo alla volta DENTRO il processo: dieci sessioni che partono insieme non ne fanno dieci. */
let _inFlight: Promise<OAuthCredentials> | null = null;

/**
 * Un access token valido, rinnovandolo se serve.
 *
 * È l'unica funzione che il resto del runtime chiama. Restituisce `null` quando
 * non c'è nessuna credenziale: il provider lo traduce in «non connesso», che è
 * ciò che vede chi non ha mai fatto login con la CLI.
 *
 * SERIALIZZAZIONE FRA PROCESSI. Il refresh token RUOTA a ogni rinnovo: due
 * processi che rinnovano in parallelo si invalidano a vicenda e chiunque tenga
 * il token precedente (compreso il server vivo su :3333) ottiene 401. Il lock
 * O_EXCL sul file `.lock` affiancato alle credenziali garantisce che un solo
 * processo alla volta esegua il rinnovo. Dopo aver preso il lock si RILEGGE il
 * file: se nel frattempo qualcun altro ha già rinnovato, si usa il suo token
 * senza fare una seconda richiesta (double-check).
 */
export async function getAccessToken(): Promise<string | null> {
  const creds = await currentCredentials();
  if (!creds) return null;
  if (creds.sourcePath) _sourcePath = creds.sourcePath;

  const fresh = creds.expiresAt - Date.now() > REFRESH_MARGIN_MS;
  if (fresh) return creds.accessToken;
  // Senza refresh token non c'è niente da rinnovare: si usa il token, e se è morto lo dice l'API.
  if (!creds.refreshToken) return creds.accessToken;
  if (keychainLockedOut()) {
    if (creds.expiresAt > Date.now()) return creds.accessToken;
    throw new Error(LOCKED_RENEWAL);
  }

  const next = await renewSerialized(creds, (c) => c.expiresAt - Date.now() <= REFRESH_MARGIN_MS);
  return next.accessToken;
}

/**
 * The renewal itself, serialized twice over: one Promise per process (ten
 * sessions starting together do not renew ten times) and one lock per file
 * (two processes do not renew the same refresh token, which rotates).
 *
 * `stillStale` is the double-check run after the lock is taken: the file is
 * re-read, and if whoever held the lock before us already left a usable
 * credential there, we take that and make no request. What "usable" means
 * depends on why we came: past its expiry margin (the clock) or the very token
 * the API just refused (a 401). The two callers pass their own question.
 */
function renewSerialized(
  creds: OAuthCredentials,
  stillStale: (c: OAuthCredentials) => boolean,
): Promise<OAuthCredentials> {
  // Intra-process fast path: one Promise for everybody.
  if (_inFlight) return _inFlight;

  _inFlight = (async () => {
    const sourcePath = _sourcePath;

    // A rotating token must never be renewed without a place to lock and save.
    if (!sourcePath) {
      throw new Error("OAUTH_REFRESH_SOURCE_MISSING: impossibile salvare le credenziali rinnovate.");
    }

    // Inter-process lock: one process at a time performs the renewal.
    const acquired = await acquireLock(sourcePath);
    try {
      // DOUBLE-CHECK: re-read the file after taking the lock. If another
      // process already renewed, what is on disk is already good.
      const reread = await currentCredentials();
      if (reread && !stillStale(reread)) {
        return reread;
      }

      // A timeout is not lock ownership. Re-read above first, since the owner
      // may have finished just as our wait expired, then fail without rotating
      // the same refresh token concurrently or unlinking the owner's lock.
      if (!acquired) {
        throw new Error("OAUTH_REFRESH_LOCK_TIMEOUT: rinnovo delle credenziali già in corso; riprova tra poco.");
      }

      const spent = reread ?? creds;
      // Asked again here: it may have locked while we waited for the file lock.
      if (keychainLockedOut()) throw new Error(LOCKED_RENEWAL);
      const next = await refreshCredentials(spent);
      // Written WHERE it was read: see the header. A renewal that is not saved
      // logs the user's CLI out, so a failed write keeps the pair in memory
      // and retries (see `_unsaved`).
      try {
        writeCredentials(sourcePath, next);
        _unsaved = null;
      } catch (err) {
        rememberUnsaved(sourcePath, next, err, spent.refreshToken);
      }
      return next;
    } finally {
      if (acquired) releaseLock(sourcePath);
    }
  })().finally(() => { _inFlight = null; });

  return _inFlight;
}

/**
 * After a refusal the secrets are read again. While the Keychain is locked they
 * cannot be: the copy in memory is all there is, so it stays.
 */
export function forgetRefusedSecrets(): void {
  if (!keychainLockedOut()) forgetSecrets();
}

/**
 * A 401 ON A TOKEN THAT LOOKED FRESH.
 *
 * `getAccessToken` renews on the clock, five minutes before `expiresAt`. But
 * the API revokes an access token the moment somebody uses the refresh token
 * that issued it, and that somebody is usually the user's own CLI, which then
 * writes the NEW pair to the same file. Measured on 2026-09-03
 * (topic:9cb7c969): `API 401: OAuth access token has been revoked` 300ms after
 * the user's message, with a perfectly good token sitting on disk the whole
 * time. The turn died on a credential that was one `readFileSync` away.
 *
 * So the recovery is, in order: re-read the file (somebody may already have
 * done the work); if the file still carries the very token that failed, renew
 * it ourselves through the usual lock. `null` means neither worked, which is
 * the one case where the refresh token itself is gone and only a new /login
 * fixes it. The caller says so in the chat instead of retrying forever.
 */
export async function recoverAfter401(staleToken: string): Promise<string | null> {
  forgetRefusedSecrets();
  const onDisk = await currentCredentials();
  if (!onDisk) return null;
  if (onDisk.sourcePath) _sourcePath = onDisk.sourcePath;
  if (onDisk.accessToken !== staleToken) return onDisk.accessToken;
  try {
    const next = await renewSerialized(onDisk, (c) => c.accessToken === staleToken);
    return next.accessToken;
  } catch (err) {
    console.warn(`[auth] renewal after a 401 failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * C'è una credenziale utilizzabile su questa macchina? (senza rinnovarla)
 *
 * Synchronous by contract: it is the `connected` getter of the native provider,
 * asked at least twice per turn (the topic's provider, the stream's transport)
 * and on every recompute of the default provider. The answer is the one of
 * `readCredentials() !== null`, "is there any candidate", so the files are asked
 * first: they cost no process, and the Keychain is answered from a memory
 * refreshed asynchronously with a deadline (never a process on the caller's turn).
 */
export function hasCredentials(): boolean {
  if (fileCredentials().length > 0) return true;
  if (!keychainEnabled()) return false;
  // The Keychain is answered from memory: a `security` that hangs on a saturated Mac (20/12/2026)
  // must not stop the loop from the `connected` getter. The reading is refreshed off the loop.
  if (_keychainPresent === null || Date.now() - _keychainPresentAt > KEYCHAIN_PRESENCE_TTL_MS) void refreshKeychainPresence();
  return _keychainPresent ?? false;
}

/** How long the remembered answer of "is there an item in the Keychain" counts as current. */
const KEYCHAIN_PRESENCE_TTL_MS = 30_000;
let _keychainPresent: boolean | null = null;
let _keychainPresentAt = 0;
let _keychainPresentInflight: Promise<boolean> | null = null;

/**
 * Asks the Keychain, without stopping the loop and with the runner's deadline, whether it holds a usable
 * pair, and remembers the answer for `hasCredentials`. One question at a time. A question that does not
 * answer reads as "no item" for this round, and the runner logs the skip.
 */
export function refreshKeychainPresence(): Promise<boolean> {
  if (!keychainEnabled()) return Promise.resolve(false);
  if (_keychainPresentInflight) return _keychainPresentInflight;
  _keychainPresentInflight = readKeychainCredentialsAsync()
    .then((kc) => kc !== null, () => false)
    .then((present) => {
      _keychainPresent = present;
      _keychainPresentAt = Date.now();
      return present;
    })
    .finally(() => { _keychainPresentInflight = null; });
  return _keychainPresentInflight;
}

/**
 * `hasCredentials` for BOOT ONLY (the provider registry, before the server listens): the Keychain is
 * asked once, synchronously, and the answer primes the memory the getter reads afterwards.
 */
export function hasCredentialsAtBoot(): boolean {
  if (fileCredentials().length > 0) return true;
  if (!keychainEnabled()) return false;
  _keychainPresent = readKeychainCredentials() !== null;
  _keychainPresentAt = Date.now();
  return _keychainPresent;
}

/** @internal */
export function resetKeychainPresenceForTests(): void {
  _keychainPresent = null;
  _keychainPresentAt = 0;
  _keychainPresentInflight = null;
}

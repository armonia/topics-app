/**
 * MAC BRIDGE: what a cloud card may take from this Mac, without ever exposing
 * the Mac to the internet.
 *
 * A Claude Code cloud session reaches an MCP server only through a public
 * https URL (a claude.ai connector or a remote `.mcp.json` entry): a live bridge
 * would mean opening this machine to the internet, a decision kept for a person.
 * So the bridge has NO listener. It works on the two channels this Mac already
 * owns and opens itself, outbound:
 *  - BEFORE launch: the files the card names (allowlist, denylist wins, byte
 *    caps) travel inside the session's first message (`buildPack`);
 *  - DURING the run: the session asks for a CLOSED action by writing one line
 *    (`[[mac-bridge screenshot token=... url=...]]`) in its own output; the Mac
 *    reads the session's events, runs the action (Playwright headless) and
 *    answers by attaching the file to the card's thread and messaging the session.
 *
 * Security rules, all of them in this file:
 *  - OFF by default (`TOPICS_MAC_BRIDGE=1` switches it on);
 *  - read only, no arbitrary command: one closed action (a headless screenshot
 *    of a public https page); a branch missing from origin already travels
 *    as a git bundle on the existing `branchBundle` road of the remote lane;
 *  - every path is resolved (symlinks included) and must land inside an
 *    allowlisted root; the denylist is checked on both the asked and the real
 *    path and always wins;
 *  - one token per card, bound to that card and expiring with it: a token of
 *    another card, an expired one or one of a finished run gets 401;
 *  - byte and request limits per card, one audit line per read in the thread.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import type { Browser, LaunchOptions } from "playwright-core";
import { isPrivateIpv4, isPrivateIpv6 } from "../browser-framing";
import { startEgressProxy, type DialOptions } from "../lib/egress-proxy";
import { ipv4ToInt } from "../lib/ipv6";
import { asksVisualProof, oneShotCovers, type VisualProofCard } from "./visual-proof-ask";

export interface BridgeConfig {
  enabled: boolean;
  home: string;
  /** Absolute roots a read may land in (after symlinks are resolved). */
  allowRoots: string[];
  /** HMAC key of the card tokens: random per process, so a restart revokes every token. */
  secret: Buffer;
  maxFileBytes: number;
  maxPackBytes: number;
  maxRequestsPerCard: number;
  /** A card token lives at most this long, and never past the end of its run. */
  tokenTtlMs: number;
}

/** Folders of a card's repo the bridge may read: never the repo root, which holds data/ and local settings. */
export const REPO_READ_DIRS = ["server", "client", "shared", "docs", "tests", "scripts", "deploy", "openspec"] as const;

/** Default allowlist under the home folder: the card's repo is added per card. */
export const DEFAULT_ALLOW = ["bin", ".claude/setup"] as const;

/**
 * Always refused, whatever the allowlist says: keys, keychains, env files,
 * credentials, Topics' own daemon state, browser cookies, Mail, Messages, Photos.
 */
const DENY: RegExp[] = [
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)\.gnupg(\/|$)/,
  /(^|\/)Library\/Keychains(\/|$)/,
  /\.keychain(-db)?$/,
  /(^|\/)\.env(\.[^/]*)?$/,
  /\.env$/,
  /credential/i,
  /(^|\/)\.netrc$/,
  /(^|\/)\.aws(\/|$)/,
  /(^|\/)\.topics\/daemon-state\.json$/,
  /(^|\/)\.topics-server-env$/,
  /cookies/i,
  /(^|\/)Library\/Mail(\/|$)/,
  /(^|\/)Library\/Messages(\/|$)/,
  /(^|\/)Pictures\/Photos Library/,
  /(^|\/)Library\/Application Support\/(Google\/Chrome|Firefox|BraveSoftware|Arc|Microsoft Edge)(\/|$)/,
  /\.(pem|key|p12|pfx)$/,
  /id_(rsa|ed25519|ecdsa|dsa)/,
  /(^|\/)\.(npmrc|pypirc|pgpass|git-credentials)$/,
  /(^|\/)\.(kube|docker|gcloud|azure)(\/|$)/,
  /(^|\/)\.config\/(gh|op|gcloud)(\/|$)/,
  /(^|\/)\.git\/config$/,
  /secret/, // any name that says so, archives of them included
  /\.(tar|tgz|taz|gz|bz2|xz|zst|zip|7z|rar|dmg)$/, // an archive hides what the other rules look for in names
  /\.tar\.[a-z0-9]+$/,
  /(^|\/)data(\/|$)/, // the repo's runtime data: databases, provider tokens
  /\.db(-wal|-shm|-journal)?$/,
  /\.sqlite3?(-wal|-shm)?$/,
  /\.token$/,
  /(^|\/)\.claude\/settings[^/]*$/,
].map((re) => new RegExp(re.source, "i")); // the volume is case-insensitive on macOS: `.ENV` is `.env`

export function bridgeConfig(opts: {
  env?: Record<string, string | undefined>;
  home?: string;
  extraRoots?: readonly string[];
  secret?: Buffer;
} = {}): BridgeConfig {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  return {
    enabled: env.TOPICS_MAC_BRIDGE === "1",
    home,
    allowRoots: [...DEFAULT_ALLOW.map((p) => join(home, p)), ...(opts.extraRoots ?? [])].map((p) => normalize(p)),
    secret: opts.secret ?? randomBytes(32),
    maxFileBytes: 256 * 1024,
    maxPackBytes: 1024 * 1024,
    maxRequestsPerCard: 20,
    tokenTtlMs: 12 * 3_600_000,
  };
}

export function isDenied(path: string): boolean {
  return DENY.some((re) => re.test(path));
}

export type PathVerdict = { ok: true; real: string } | { ok: false; reason: string };

function within(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Real path of an allow root (a root that is itself a symlink still counts as itself). */
function realRoot(root: string): string {
  try { return realpathSync(root); } catch { return root; }
}

/**
 * Whether `asked` may be read for a card. `~/` expands to home, `..` is refused
 * outright (never normalised away), the denylist is checked first on the asked
 * path and again on the resolved one, and the resolved path must stay inside
 * an allow root: a symlink pointing out of the allowlist is refused.
 */
export function checkBridgePath(cfg: BridgeConfig, asked: string, extraRoots: readonly string[] = []): PathVerdict {
  if (!asked || asked.includes("\0")) return { ok: false, reason: "empty path" };
  if (asked.split(/[\\/]/).includes("..")) return { ok: false, reason: "'..' is not allowed" };
  const expanded = asked.startsWith("~/") ? join(cfg.home, asked.slice(2)) : asked;
  if (!isAbsolute(expanded)) return { ok: false, reason: "relative path" };
  const abs = resolve(expanded);
  if (isDenied(abs)) return { ok: false, reason: "denied" };
  const roots = [...cfg.allowRoots, ...extraRoots].map(normalize);
  if (!roots.some((r) => within(r, abs))) return { ok: false, reason: "outside the allowlist" };
  let real: string;
  try { real = realpathSync(abs); } catch { return { ok: false, reason: "not found" }; }
  if (isDenied(real)) return { ok: false, reason: "denied" };
  if (!roots.some((r) => within(realRoot(r), real) || within(r, real))) return { ok: false, reason: "symlink leaves the allowlist" };
  return { ok: true, real };
}

// ── tokens ──────────────────────────────────────────────────────────────────

function sign(cfg: BridgeConfig, payload: string): string {
  return createHmac("sha256", cfg.secret).update(payload).digest("base64url");
}

/** A token bound to one card, expiring at `min(now + ttl, runEndsAt)`. */
export function issueCardToken(cfg: BridgeConfig, cardId: string, now: number, runEndsAt?: number): string {
  const expiresAt = Math.min(now + cfg.tokenTtlMs, runEndsAt ?? Number.POSITIVE_INFINITY);
  const payload = `${cardId}.${expiresAt}`;
  return `${Buffer.from(payload).toString("base64url")}.${sign(cfg, payload)}`;
}

export type TokenVerdict = { status: 200 } | { status: 401; reason: string };

/** The card a token claims to be for (unverified: `verifyCardToken` decides). */
export function cardOfToken(token: string | null | undefined): string | null {
  const b64 = (token ?? "").split(".")[0];
  if (!b64) return null;
  const payload = Buffer.from(b64, "base64url").toString();
  const dot = payload.lastIndexOf(".");
  return dot > 0 ? payload.slice(0, dot) : null;
}

/**
 * 401 for: a malformed or forged token, a token of another card, an expired
 * one, or one whose card has no live run any more (`isLive`).
 */
export function verifyCardToken(
  cfg: BridgeConfig,
  token: string | null | undefined,
  cardId: string,
  now: number,
  isLive: (cardId: string) => boolean = () => true,
): TokenVerdict {
  const [b64, mac] = (token ?? "").split(".");
  if (!b64 || !mac) return { status: 401, reason: "malformed token" };
  const payload = Buffer.from(b64, "base64url").toString();
  const want = Buffer.from(sign(cfg, payload));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { status: 401, reason: "bad signature" };
  const dot = payload.lastIndexOf(".");
  const tokenCard = payload.slice(0, dot);
  const expiresAt = Number(payload.slice(dot + 1));
  if (tokenCard !== cardId) return { status: 401, reason: "token of another card" };
  if (!Number.isFinite(expiresAt) || now >= expiresAt) return { status: 401, reason: "token expired" };
  if (!isLive(cardId)) return { status: 401, reason: "card run is over" };
  return { status: 200 };
}

// ── what a card needs from this Mac ─────────────────────────────────────────

const CITED_PATH = /(?:^|[\s`'"(])((?:~\/|\/Users\/)[^\s`'")]+)/g;
/** Work only this machine can do whatever the bridge carries: native apps, Xcode, the Keychain, the real screen. */
const MAC_ONLY_WORK = /\bxcode\b|\bswiftui\b|\bappkit\b|\bkeychain\b|portachiavi|\blaunchctl\b|\blaunchd\b|LaunchAgents|schermo vero|real screen|\bcliclick\b|\bosascript\b/i; // allow-italian: words a card is written with

/** Another card's attachments live in this Mac's media folder; neither a node nor the bridge pack carries them. */
const CITED_CARD_ATTACHMENTS = /\b(?:attachments?|attached|allegat[oiae]|allegati)\b[^\n]{0,80}?\b(?=[a-f]*\d)[0-9a-f]{8}\b|\b(?=[a-f]*\d)[0-9a-f]{8}\b[^\n]{0,40}?\b(?:attachments?|allegat[oiae])\b/i; // allow-italian: the words a card is written with

/** The text that cites another card's attachments, or null. */
export function citedCardAttachments(text: string): string | null {
  return CITED_CARD_ATTACHMENTS.exec(text)?.[0].trim() ?? null;
}

/** The Mac paths a card's text names, trailing punctuation trimmed. */
export function citedMacPaths(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(CITED_PATH)) out.add(m[1]!.replace(/[.,:;]+$/, ""));
  return [...out];
}

/**
 * Does the bridge cover everything that keeps this card on the Mac? Yes when it
 * is on, the card does no native-Mac work, every Mac path it names is readable
 * through the allowlist, and a visual proof it asks for is one the screenshot
 * action can give (`oneShotCovers`: one shot of a public page).
 */
export function bridgeCovers(
  cfg: BridgeConfig,
  task: VisualProofCard,
  extraRoots: readonly string[] = [],
): boolean {
  if (!cfg.enabled) return false;
  const text = `${task.text ?? ""}\n${task.description ?? ""}`;
  if (MAC_ONLY_WORK.test(text)) return false;
  // The pack carries named paths, not another card's media folder: the cloud would not find those files.
  if (citedCardAttachments(text)) return false;
  if (asksVisualProof(task) && !oneShotCovers(task, isPrivateHost)) return false;
  return citedMacPaths(text).every((p) => checkBridgePath(cfg, p, extraRoots).ok);
}

// ── the pack: files that travel with the launch ─────────────────────────────

export interface AuditLine { cardId: string; action: "read" | "screenshot" | "refused"; target: string; bytes: number; reason?: string }

/** The one line a person reads in the card's thread for each bridge access. */
export function auditNote(a: AuditLine): string {
  if (a.action === "refused") return `Ponte Mac: rifiutato ${a.target} (${a.reason ?? "no"}).`; // allow-italian: text a person reads
  return `Ponte Mac: ${a.action} ${a.target} (${a.bytes} byte).`; // allow-italian: text a person reads
}

/**
 * The files a card names, read for the launch message. Directories and refused
 * paths are listed as refused; each file stops at `maxFileBytes`, the whole
 * pack at `maxPackBytes`. One audit line per access.
 */
export function buildPack(
  cfg: BridgeConfig,
  card: { id: string; text?: string | null; description?: string | null },
  audit: (a: AuditLine) => void,
  extraRoots: readonly string[] = [],
): string {
  if (!cfg.enabled) return "";
  const paths = citedMacPaths(`${card.text ?? ""}\n${card.description ?? ""}`);
  if (paths.length === 0) return "";
  let used = 0;
  const parts: string[] = [];
  for (const p of paths) {
    const v = checkBridgePath(cfg, p, extraRoots);
    if (!v.ok) { audit({ cardId: card.id, action: "refused", target: p, bytes: 0, reason: v.reason }); continue; }
    let st;
    try { st = statSync(v.real); } catch { continue; }
    if (!st.isFile()) { audit({ cardId: card.id, action: "refused", target: p, bytes: 0, reason: "not a file" }); continue; }
    const room = Math.min(cfg.maxFileBytes, cfg.maxPackBytes - used);
    if (room <= 0) { audit({ cardId: card.id, action: "refused", target: p, bytes: 0, reason: "pack size limit" }); break; }
    const bytes = readFileSync(v.real).subarray(0, room);
    used += bytes.length;
    audit({ cardId: card.id, action: "read", target: p, bytes: bytes.length });
    const cut = bytes.length < st.size ? ` (first ${bytes.length} of ${st.size} bytes)` : "";
    parts.push(`### ${p}${cut}\n\`\`\`\n${bytes.toString("utf8")}\n\`\`\``);
  }
  return parts.length ? `## Files from the Mac (read only, copied at launch)\n\n${parts.join("\n\n")}` : "";
}

/** The instructions a cloud session gets when the bridge is on for its card. */
export function bridgeInstructions(token: string): string {
  return [
    "## Mac bridge",
    "This Mac is not reachable from here. To get a screenshot or video of a page taken on the Mac, write this line alone in your reply, then wait for the answer message:",
    `[[mac-bridge screenshot token=${token} url=<https URL>]]`,
    "The file lands in the card's thread. Nothing else can be asked: no other files, no commands.",
  ].join("\n");
}

// ── closed actions asked during the run ─────────────────────────────────────

export interface BridgeRequest { action: "screenshot"; token: string; url: string }

const REQUEST = /\[\[mac-bridge (screenshot) token=([A-Za-z0-9_\-.]+) url=(\S+?)\]\]/g;

export function parseBridgeRequests(text: string): BridgeRequest[] {
  return [...text.matchAll(REQUEST)].map((m) => ({ action: m[1] as "screenshot", token: m[2]!, url: m[3]! }));
}

/** Takes the shot. Injected: the default uses Playwright headless. */
export type Shooter = (url: string, outPath: string) => Promise<void>;

export interface ShooterDeps {
  /** How the guard proxy resolves and dials; injected by tests to play a public host. */
  net?: Pick<DialOptions, "resolve" | "dial">;
  launch?: (options: LaunchOptions) => Promise<Browser>;
}

/** May a shot connect to this resolved address? */
function isPublicAddress(address: string): boolean {
  return !(address.includes(":") ? isPrivateIpv6(address) : isPrivateIpv4(address));
}

/**
 * The browser reaches the network only through a proxy of its own that resolves
 * each host, refuses private addresses and dials the address it checked. A
 * guard on the URL cannot do this: `page.route` sees only the first URL of a
 * redirect chain, and a public-looking name can resolve to loopback. The proxy
 * speaks CONNECT only, so a plain http request is refused too.
 */
export function createPlaywrightShooter(deps: ShooterDeps = {}): Shooter {
  return async (url, outPath) => {
    const launch = deps.launch ?? (async (options: LaunchOptions) => (await import("playwright-core")).chromium.launch(options));
    const proxy = await startEgressProxy({ dial: { ...deps.net, accept: isPublicAddress } });
    try {
      const { hostname, port, username, password } = new URL(proxy.url);
      // Playwright also sends loopback through a configured proxy, so no host skips the guard.
      const browser = await launch({
        headless: true,
        proxy: { server: `http://${hostname}:${port}`, username, password },
        // WebRTC is UDP and would not go through the proxy.
        args: ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
        await page.screenshot({ path: outPath, fullPage: true });
      } finally { await browser.close(); }
    } finally { void proxy.close(); }
  };
}

export const playwrightShooter: Shooter = createPlaywrightShooter();

export type ActionResult =
  | { status: 200; media: string; note: string }
  | { status: 401 | 400 | 429 | 500; note: string };

/**
 * Hosts a shot may never load: this Mac's loopback is the most trusted caller
 * of the Topics server (`tunnel.ts`), and the LAN is not the cloud's business.
 */
export function isPrivateHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  // Only a literal is judged by range: a name that starts with "fd" or "fc" is not a unique-local address.
  if (h.includes(":")) return isPrivateIpv6(h);
  return ipv4ToInt(h) !== null && isPrivateIpv4(h);
}

/**
 * The executor of the closed actions: verifies the token, the per-card request
 * limit and the URL (public https only), then takes the shot in a fresh
 * headless browser that carries nothing of the person's profile.
 */
export function createBridgeActions(deps: {
  cfg: BridgeConfig;
  outDir: string;
  shoot?: Shooter;
  now?: () => number;
  isLive?: (cardId: string) => boolean;
  audit: (a: AuditLine) => void;
}) {
  const shoot = deps.shoot ?? playwrightShooter;
  const now = deps.now ?? Date.now;
  const counts = new Map<string, number>();
  return {
    async handle(cardId: string, req: BridgeRequest): Promise<ActionResult> {
      if (!deps.cfg.enabled) return { status: 401, note: "bridge off" };
      const auth = verifyCardToken(deps.cfg, req.token, cardId, now(), deps.isLive);
      if (auth.status === 401) {
        deps.audit({ cardId, action: "refused", target: req.action, bytes: 0, reason: auth.reason });
        return { status: 401, note: auth.reason };
      }
      const n = (counts.get(cardId) ?? 0) + 1;
      counts.set(cardId, n);
      if (n > deps.cfg.maxRequestsPerCard) return { status: 429, note: "request limit reached" };
      let url: URL;
      try { url = new URL(req.url); } catch { return { status: 400, note: "bad url" }; }
      if (url.protocol !== "https:") return { status: 400, note: "only https urls" };
      if (isPrivateHost(url.hostname)) return { status: 400, note: "private or local host" };
      const out = join(deps.outDir, `${cardId.slice(0, 8)}-${now()}-${n}.png`);
      if (!within(deps.outDir, out) || out.includes(`..${sep}`)) return { status: 400, note: "bad output path" };
      try { await shoot(url.toString(), out); } catch (err) {
        return { status: 500, note: `screenshot failed: ${err instanceof Error ? err.message : String(err)}` };
      }
      const bytes = existsSync(out) ? statSync(out).size : 0;
      deps.audit({ cardId, action: "screenshot", target: url.toString(), bytes });
      return { status: 200, media: out, note: `Screenshot di ${url.toString()} fatta dal Mac.` }; // allow-italian: text a person reads
    },
    /** Only files this executor wrote may be fetched back as media. */
    ownsMedia(path: string): boolean {
      try { return within(deps.outDir, resolve(path)) && !lstatSync(path).isSymbolicLink(); } catch { return false; }
    },
  };
}

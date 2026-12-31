/**
 * THE OWNER'S OWN CHANNEL, outside the app (project quota limits, USAGE-30).
 *
 * `TOPICS_OWNER_ALERT_COMMAND` names a CLI as a JSON array of argv elements
 * (OUTBOUND-02): the recipient, subject and body never arrive as one shell
 * string, so a quote or a newline in generated text lands as one literal
 * argument, never as a second command. The TEXT (the alert's words) goes on
 * the child's STDIN instead of argv, because it is the one part with no fixed
 * shape. Empty or unset = no process at all, which is this feature's default
 * on a fresh install.
 */
import { usageWords, type UsageLocale } from "../../shared/usage-amount";
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";

/** Parses `TOPICS_OWNER_ALERT_COMMAND`: a JSON array of non-empty strings, or `null` (no alert configured). */
export function parseOwnerAlertCommand(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const raw = env.TOPICS_OWNER_ALERT_COMMAND;
  if (!raw) return null;
  let argv: unknown;
  try { argv = JSON.parse(raw); } catch { return null; }
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === "string" && a)) return null;
  return argv as string[];
}

// launchd's PATH carries neither of these (OUTBOUND-02): an executable named
// without a `/` is looked up here before falling back to PATH itself.
const EXTRA_BIN_DIRS = ["/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".local", "bin")];

function resolveExecutable(name: string, extraDirs: string[] = EXTRA_BIN_DIRS): string {
  if (name.includes("/")) return name;
  for (const dir of extraDirs) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return name; // let the OS try PATH; a missing one surfaces as a spawn error, logged by the caller
}

export interface SendOwnerAlertOptions {
  /** Injected for tests. */
  spawn?: typeof nodeSpawn;
  resolve?: (name: string) => string;
}

/**
 * Runs the configured command once, with `text` on stdin. Never throws and
 * never blocks: the sweep that opens a pause runs on the server's event loop,
 * so the child is async and killed after 15 s. A failed spawn is a warning,
 * because a pause that cannot be announced must still take effect (fail open
 * belongs to the BRAKE, not the alert). Resolves when the child is gone: true when it exited 0, false when nothing was configured or it failed.
 */
export function sendOwnerAlert(argv: string[] | null, text: string, opts: SendOwnerAlertOptions = {}): Promise<boolean> {
  if (!argv || quietSkip("owner alert command")) return Promise.resolve(false);
  const spawn = opts.spawn ?? nodeSpawn;
  const resolve = opts.resolve ?? resolveExecutable;
  const [name, ...rest] = argv;
  const executable = resolve(name!);
  return new Promise<boolean>((resolveDone) => {
    let ok = false;
    const done = (): void => resolveDone(ok);
    let stderr = "";
    const warn = (detail: string) => console.warn(`[project-pause-alerts] owner alert failed (${executable}): ${detail}`);
    try {
      const child = spawn(executable, rest, { stdio: ["pipe", "ignore", "pipe"], timeout: 15_000 });
      child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
      child.on("error", (err: Error) => { warn(err.message); done(); });
      child.on("close", (code: number | null) => {
        if (code !== null && code !== 0) warn(stderr.trim() || `exit ${code}`);
        else ok = true;
        done();
      });
      child.stdin?.on("error", () => { /* the child exited before reading: reported by close */ });
      child.stdin?.end(text);
    } catch (err) { warn((err as Error).message); done(); }
  });
}

/** One of the chats or cards that weigh most on the project's last 24 hours. */
export interface TopChatEntry {
  title: string;
  surface: "card" | "chat";
  points24h: number | null;
  model: string | null;
}

export interface AlertTextInput {
  projectName: string;
  points24h: number | null;
  limit: number | null;
  /** What `points24h` and `limit` are measured in: points, or cents for a currency unit. */
  unit?: "points" | "currency";
  /** Turns a currency measure into a share of the week. */
  pointsPerUsd?: number | null;
  link: string;
  /** The two heaviest chats or cards, with their model. */
  topChats?: TopChatEntry[];
}

/** "chat «title» (model) 4.2": the two heaviest, joined, empty when there are none. */
export function topChatsSummary(entries: TopChatEntry[] | undefined): string {
  return (entries ?? []).slice(0, 2).map((e) => {
    const points = e.points24h !== null ? `${e.points24h.toFixed(1)}%` : "?";
    return `${e.surface === "card" ? "card" : "chat"} «${e.title}» (${e.model || "default"}) ${points}`; // allow-italian: outbound message text, product default language
  }).join(", ");
}

/** A measure written with its unit: "6.5%" (1 point = 1% of one account's week), or, for a limit saved in currency (cents), its share of the week; `null` = no rate to say it with. */
export function measureText(n: number | null, unit: "points" | "currency" = "points", pointsPerUsd?: number | null, locale: UsageLocale = "it"): string | null {
  if (n === null) return "?";
  return unit === "currency" ? usageWords({ listCents: n, pointsPerUsd }, locale) : `${n.toFixed(1)}%`;
}

/** The one line the owner's channel gets, once per pause. */
export function pauseAlertText(i: AlertTextInput): string {
  const heavy = topChatsSummary(i.topChats);
  const weigh = heavy ? ` Pesano di più: ${heavy}.` : ""; // allow-italian: outbound message text, product default language
  const used = measureText(i.points24h, i.unit, i.pointsPerUsd);
  const limit = measureText(i.limit, i.unit, i.pointsPerUsd);
  const over = used && limit ? `${used} sul limite di ${limit} nelle 24 ore` : "oltre il limite delle 24 ore"; // allow-italian: outbound message text, product default language
  return `${i.projectName}: in pausa, ${over}.${weigh} Continua, Allunga o Pausa fino a domani: ${i.link}`; // allow-italian: outbound message text, product default language
}

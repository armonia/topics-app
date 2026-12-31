/**
 * HOW THE BOARD'S WORK IS PAID FOR on this machine: by a plan, per use, both,
 * or not known.
 *
 * The spend caps need it to choose their unit. Dollars are real money only for
 * work billed per call; a person on a subscription must never see them. The
 * absence of a quota history says nothing: a subscriber who has just installed
 * Topics has none either. So the answer is read where each CLI reads its own
 * login, and what cannot be read is «unknown», never «per use».
 *
 * Only an engine that can run a card counts (`coding-tasks`, connected): an API
 * key used by the chat alone spends nothing a board cap could stop.
 *
 * Only the KIND of the login leaves this file, never a credential.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MachinePayment } from "../../shared/usage-amount";
import { registeredProviders } from "./index";
import { hasCredentials } from "../../scripts/lib/auth/auth";
import { anthropicBaseUrl, DEFAULT_ANTHROPIC_BASE_URL } from "./native/base-url";

export interface EngineView { readonly name: string; readonly connected: boolean; readonly capabilities: ReadonlySet<string> }
type Payment = "plan" | "metered" | null;
/** Where the answer is read from; a seam for the tests. */
interface World { env: NodeJS.ProcessEnv; claudeLogin: () => boolean }

const REAL: World = { env: process.env, claudeLogin: hasCredentials };

function readLogin(path: string): Record<string, unknown> | null {
  try {
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> : null;
  } catch { return null; }
}

function codex({ env }: World): Payment {
  // `codex exec` takes this key before the stored login.
  if (env.CODEX_API_KEY) return "metered";
  const login = readLogin(join(env.CODEX_HOME || join(env.HOME || env.USERPROFILE || "", ".codex"), "auth.json"));
  if (login?.auth_mode === "apikey") return "metered";
  if (login?.tokens) return "plan";
  return login?.OPENAI_API_KEY || env.OPENAI_API_KEY ? "metered" : null;
}

function claudeCode({ env, claudeLogin }: World): Payment {
  if (env.ANTHROPIC_API_KEY) {
    // Printing mode takes the key before the login. Behind another address (the
    // account switcher) whoever answers there decides with which login.
    return anthropicBaseUrl(env) === DEFAULT_ANTHROPIC_BASE_URL ? "metered" : null;
  }
  return claudeLogin() ? "plan" : null;
}

function muse({ env }: World): Payment {
  // The key wins over the login (`muse login --help`).
  if (env.META_API_KEY) return "metered";
  const path = env.MUSE_AUTH_PATH || join(env.XDG_CONFIG_HOME || join(env.HOME || "", ".config"), "muse", "auth.json");
  return readLogin(path) ? "plan" : null;
}

/** How one engine pays; null when its login cannot be read or tells nothing (jcode routes to several). */
export function enginePayment(name: string, world: World = REAL): Payment {
  switch (name) {
    case "codex": return codex(world);
    case "claude-code": return claudeCode(world);
    case "muse": return muse(world);
    // The native engine only signs in with the Claude login.
    case "topics": return world.claudeLogin() ? "plan" : null;
    default: return null;
  }
}

export function machinePayment(engines: Iterable<EngineView> = registeredProviders(), world: World = REAL): MachinePayment {
  const kinds = new Set<Payment>();
  for (const e of engines) if (e.connected && e.capabilities.has("coding-tasks")) kinds.add(enginePayment(e.name, world));
  if (kinds.has("metered")) return kinds.has("plan") ? "mixed" : "metered";
  return kinds.has("plan") ? "plan" : "unknown";
}

/**
 * QUOTA RESETS PER ACCOUNT (HUBBR-23). One source on the server: the hub's
 * `/api/overview`, where the tray reads `resetCredits` too.
 *
 *   GET  /api/account-resets      {accounts: AccountResets[]}
 *   POST /api/account-resets/use  {provider, account}: the hub spends ONE reset
 *                                 (`POST <hub>/api/reset-credits/use`)
 *
 * A spent reset does not come back, so the write belongs to the person, is
 * checked against a fresh reading first, never runs twice at once on the same
 * account, and an answer that did not arrive is reported as unknown, never as
 * a plain failure that invites a second try.
 */
import type { AccountResets, ResetUseCode } from "../../shared/account-resets";
import { senderAllowed } from "../../scripts/lib/person-identities";
import { isPersonForOwnSetting, personOnlyBody } from "../lib/person-signature";
import type { AppContext } from "../types";

const READ_TIMEOUT_MS = 20_000;
const USE_TIMEOUT_MS = 30_000;

type Fields = Record<string, unknown>;
const asRecord = (v: unknown): Fields | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Fields) : null);

/** The hub's overview read into the accounts that have resets at all; null when it is not an overview. */
export function readAccountResets(overview: unknown, now = Date.now()): AccountResets[] | null {
  const providers = asRecord(overview)?.providers;
  if (!Array.isArray(providers)) return null;
  const out: AccountResets[] = [];
  for (const p of providers.map(asRecord)) {
    if (!p || p.menuOnly === true || typeof p.id !== "string" || !Array.isArray(p.accounts)) continue;
    for (const a of p.accounts.map(asRecord)) {
      const credits = asRecord(a?.resetCredits);
      const available = credits?.available;
      if (!a || typeof a.label !== "string" || typeof available !== "number" || !Number.isInteger(available) || available < 0) continue;
      const ends = (Array.isArray(credits!.credits) ? credits!.credits : [])
        .map((c) => asRecord(c)?.expiresAt)
        .filter((s): s is number => typeof s === "number" && s * 1000 > now);
      out.push({ provider: p.id, account: a.label, available, expiresAt: available > 0 && ends.length ? Math.min(...ends) * 1000 : null });
    }
  }
  return out;
}

export interface AccountResetsDeps {
  fetchImpl?: typeof fetch;
  hubBase: () => string | null;
  useTimeoutMs?: number;
}

export function createAccountResetsRoute(ctx: Pick<AppContext, "json" | "db" | "requestIdentity">, deps: AccountResetsDeps) {
  const { json } = ctx;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const inFlight = new Set<string>();
  const refused = (status: number, code: ResetUseCode, error: string) => json({ error, code }, status);
  const noHub = () => json({ error: "hub not available on this server" }, 503);

  const read = async (base: string): Promise<AccountResets[] | string> => {
    try {
      const resp = await fetchImpl(`${base}/api/overview`, { signal: AbortSignal.timeout(READ_TIMEOUT_MS), redirect: "manual" });
      if (!resp.ok) return `hub answered ${resp.status}`;
      return readAccountResets(await resp.json()) ?? "hub answered no overview";
    } catch (err) {
      return `hub not reachable: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const spendOne = async (base: string, provider: string, account: string): Promise<Response> => {
    const accounts = await read(base);
    if (typeof accounts === "string") return refused(502, "failed", accounts);
    const found = accounts.find((a) => a.provider === provider && a.account === account);
    if (!found) return refused(404, "unsupported", "this account has no resets");
    if (found.available === 0) return refused(409, "none", "no reset left on this account");
    let resp: Response;
    try {
      resp = await fetchImpl(`${base}/api/reset-credits/use`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider, account }),
        signal: AbortSignal.timeout(deps.useTimeoutMs ?? USE_TIMEOUT_MS), redirect: "manual",
      });
    } catch (err) {
      return refused(504, "unknown", `no answer from the hub: ${err instanceof Error ? err.message : String(err)}`);
    }
    // A hub without the command answers «not found» or «not ported»: nothing was spent.
    if (resp.status === 404 || resp.status === 501) return refused(501, "hub-cannot", "this hub cannot use a reset");
    const body = asRecord(await resp.json().catch(() => null));
    if (!resp.ok || body?.ok === false) return refused(502, "failed", String(body?.error ?? `hub answered ${resp.status}`));
    // Only the hub's own yes counts as used: any other 200 leaves it unknown.
    return body?.ok === true ? json({ ok: true }) : refused(504, "unknown", "the hub did not say whether the reset was used");
  };

  const use = async (req: Request): Promise<Response> => {
    if (!senderAllowed(ctx.requestIdentity?.(req) ?? null)) return json({ error: "owner only" }, 403);
    if (!(await isPersonForOwnSetting(req, ctx.db))) return json(personOnlyBody("using a quota reset"), 403);
    const base = deps.hubBase();
    if (!base) return noHub();
    const body = asRecord(await req.json().catch(() => null));
    const provider = body?.provider;
    const account = body?.account;
    if (typeof provider !== "string" || !provider || typeof account !== "string" || !account) return json({ error: "provider and account required" }, 400);
    const key = `${provider}\n${account}`;
    if (inFlight.has(key)) return refused(409, "busy", "a reset is already being used on this account");
    inFlight.add(key);
    try {
      return await spendOne(base, provider, account);
    } finally {
      inFlight.delete(key);
    }
  };

  const list = async (): Promise<Response> => {
    const base = deps.hubBase();
    if (!base) return noHub();
    const accounts = await read(base);
    return typeof accounts === "string" ? json({ error: accounts }, 502) : json({ accounts });
  };

  return async (req: Request, pathname: string, method: string): Promise<Response | null> => {
    if (pathname === "/api/account-resets" && method === "GET") return list();
    if (pathname === "/api/account-resets/use" && method === "POST") return use(req);
    return null;
  };
}

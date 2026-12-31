// Client for the Claude Code cloud sessions API: the same one the CLI uses
// (`claude --cloud`, `claude -p --cloud <sid>`). It is undocumented: everything that
// depends on its shape lives in this file, so if it changes only one place is touched.
// Shape measured on 26/10/2026 on real sessions (payloads from the CLI's --debug-file).

import { forgetRefusedSecrets } from "../../../scripts/lib/auth/auth";

export const CLOUD_BETA = "ccr-byoc-2025-07-29";
const DEFAULT_API = "https://api.anthropic.com";

/**
 * Where the sessions API answers. Only the e2e suite moves it (`POST /api/test/claude-cloud`),
 * to a fake that plays a session without reaching Anthropic.
 */
let apiBase = DEFAULT_API;
export function setCloudApiBase(base: string | null): void {
  apiBase = base?.replace(/\/$/, "") || DEFAULT_API;
}
export function cloudApiIsReal(): boolean {
  return apiBase === DEFAULT_API;
}

export interface CloudCredentials {
  accessToken: string;
  orgUuid: string;
  /** Which account these credentials belong to: answers about the account are kept per this id. */
  accountId?: string;
}
/** What a fake API receives in place of the real token. */
const FAKE_CREDENTIALS: CloudCredentials = { accessToken: "e2e-fake", orgUuid: "e2e-fake" };

export interface CloudSource {
  /** e.g. "armonia/topics-app" */
  repo: string;
  /** branch the VM clones from: it must exist on origin before launch */
  revision: string;
}

export interface CreateSessionInput {
  title: string;
  prompt: string;
  source: CloudSource;
  /** more repos cloned next to `source`; the delivery branch stays on `source` only */
  extraSources?: CloudSource[];
  /** branch the session delivers on (the CLI calls it outcome) */
  deliveryBranch: string;
  model: string;
  effort?: string;
  environmentId: string;
}

/** A session event: same shape as the CLI's stream-json messages. */
export interface CloudEvent {
  type: string;
  subtype?: string;
  uuid?: string;
  [k: string]: unknown;
}

export interface EventsPage {
  data: CloudEvent[];
  has_more: boolean;
  last_id?: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export class CloudApi {
  constructor(
    private readonly creds: (pin?: string) => Promise<CloudCredentials>,
    private readonly fetchImpl: FetchLike = fetch,
  ) {}

  /** Which account would launch right now, or null when its credentials do not read. */
  async accountKey(): Promise<string | null> {
    try { return (await this.creds()).accountId ?? null; } catch { return null; }
  }

  private async call<T>(method: string, path: string, body?: unknown, pin?: string): Promise<T> {
    return (await this.callWithAccount<T>(method, path, body, pin)).data;
  }

  /** Like `call`, but the account that served THIS call comes back with the answer (safe under concurrency). */
  private async callWithAccount<T>(method: string, path: string, body?: unknown, pin?: string): Promise<{ data: T; account: string | null }> {
    // The base is read BEFORE asking for credentials, and the real token is requested only for
    // the real API: so no base change midway can carry it elsewhere.
    const base = apiBase;
    let c: CloudCredentials;
    try { c = base === DEFAULT_API ? await this.creds(pin) : FAKE_CREDENTIALS; }
    catch (err) { throw new CloudSetupError(`credenziali del cloud non leggibili: ${err instanceof Error ? err.message : String(err)}`, { account: null }); }
    const account = c.accountId ?? null;
    const res = await this.fetchImpl(base + path, {
      method,
      headers: {
        Authorization: `Bearer ${c.accessToken}`,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": CLOUD_BETA,
        "x-organization-uuid": c.orgUuid,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      // A token the API refuses is the account, not a silent service: retrying in
      // five minutes gets the same answer (30/10/2026, a Keychain login switched).
      if (res.status === 401 || res.status === 403) {
        forgetRefusedSecrets();
        throw new CloudSetupError(`l'API del cloud rifiuta l'account (${res.status} su ${path.split("?")[0]})`, { account, refused: true });
      }
      // A 400 on the repository access check is an answer about THIS repository for THIS account
      // (the Claude GitHub app cannot reach it): the same launch is refused every time.
      if (res.status === 400 && /repository access/i.test(text)) {
        throw new CloudRepoAccessError(`${method} ${path.split("?")[0]} → 400 ${text.slice(0, 200)}`, account);
      }
      throw new CloudApiError(res.status, `${method} ${path.split("?")[0]} → ${res.status} ${text.slice(0, 200)}`);
    }
    return { data: (await res.json()) as T, account };
  }

  async defaultEnvironmentId(pin?: string): Promise<{ id: string; account: string | null }> {
    const { data: r, account } = await this.callWithAccount<{ environments: Array<{ environment_id: string; kind: string; state: string }> }>(
      "GET",
      "/v1/environment_providers",
      undefined,
      pin,
    );
    const env = r.environments.find((e) => e.kind === "anthropic_cloud" && e.state === "active");
    if (!env) throw new CloudSetupError("nessun ambiente cloud attivo sull'account", { account, refused: true });
    return { id: env.environment_id, account };
  }

  /** `pin`: the account (login folder) to launch on; unset = the one with the most quota now. */
  async createSession(input: CreateSessionInput, pin?: string): Promise<string> {
    const r = await this.call<{ id: string }>("POST", "/v1/sessions", {
      title: input.title,
      events: [
        {
          type: "event",
          data: {
            uuid: crypto.randomUUID(),
            session_id: "",
            type: "user",
            parent_tool_use_id: null,
            message: { role: "user", content: input.prompt },
          },
        },
      ],
      session_context: {
        sources: [input.source, ...(input.extraSources ?? [])].map((s) => ({ type: "git_repository", url: `https://github.com/${s.repo}`, revision: s.revision })),
        outcomes: [
          { type: "git_repository", git_info: { type: "github", repo: input.source.repo, branches: [input.deliveryBranch] } },
        ],
        model: input.model,
        ...(input.effort ? { effort_level: input.effort } : {}),
      },
      environment_id: input.environmentId,
    }, pin);
    await this.setPermissionMode(r.id, "bypassPermissions", pin);
    return r.id;
  }

  /**
   * Cards run unattended: the session must not ask for ordinary tools (each ask is a push
   * notification on the Claude app). Best effort: if refused, the answers of the policy cover it.
   */
  async setPermissionMode(sid: string, mode: string, pin?: string): Promise<void> {
    await this.call("POST", `/v1/sessions/${sid}/events`, {
      events: [{ type: "control_request", uuid: crypto.randomUUID(), session_id: sid, request_id: crypto.randomUUID(), request: { subtype: "set_permission_mode", mode } }],
    }, pin).catch(() => {});
  }

  getSession(sid: string, pin?: string): Promise<{ id: string; session_status: string; title?: string }> {
    return this.call("GET", `/v1/sessions/${sid}`, undefined, pin);
  }

  /** Events after `afterId` (uuid of the last one seen). Empty page = nothing new. */
  events(sid: string, afterId?: string, pin?: string): Promise<EventsPage> {
    const q = `?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ""}`;
    return this.call("GET", `/v1/sessions/${sid}/events${q}`, undefined, pin);
  }

  async sendMessage(sid: string, text: string, pin?: string): Promise<void> {
    await this.call("POST", `/v1/sessions/${sid}/events`, {
      events: [
        { type: "user", uuid: crypto.randomUUID(), session_id: sid, parent_tool_use_id: null, message: { role: "user", content: text } },
      ],
    }, pin);
  }

  /**
   * Stops the session: interrupts the running turn (the CLI's same `interrupt`) and
   * archives it, so it does not restart if someone writes to it. Either call also works alone.
   */
  async stopSession(sid: string, pin?: string): Promise<void> {
    const errors: unknown[] = [];
    await this.call("POST", `/v1/sessions/${sid}/events`, {
      events: [{ type: "control_request", uuid: crypto.randomUUID(), session_id: sid, request_id: crypto.randomUUID(), request: { subtype: "interrupt", cancel_queued: true } }],
    }, pin).catch((e) => errors.push(e));
    // Like the CLI (`archiveSession`): 409 = already archived, which is fine.
    await this.call("POST", `/v1/sessions/${sid}/archive`, {}, pin).catch((e) => {
      if (!(e instanceof CloudApiError && e.status === 409)) errors.push(e);
    });
    if (errors.length === 2) throw errors[1];
  }

  /** Reply to a `control_request` (a tool permission). Same flow as `cloud-rispondi`. */
  async respondPermission(sid: string, requestId: string, allow: boolean, message?: string, pin?: string): Promise<void> {
    const response = allow ? { behavior: "allow" } : { behavior: "deny", message: message ?? "negato da Topics" };
    await this.call("POST", `/v1/sessions/${sid}/events`, {
      events: [
        {
          type: "control_response",
          uuid: crypto.randomUUID(),
          session_id: sid,
          response: { subtype: "success", request_id: requestId, response },
        },
      ],
    }, pin);
  }
}

/**
 * The cloud cannot run anything for THIS account: no active cloud environment,
 * credentials that do not read, a token the API refuses. Not a silent node: on
 * 30/10/2026 seven cards waited 31 minutes for "the node does not answer" while
 * the node answered and the Keychain login had moved to an account without
 * cloud environments. `reason` is what the remote lane reads (`nodeFailureReason`).
 */
export class CloudSetupError extends Error {
  /** `cloud_account`: the account is refused for good (401/403, no environment). `cloud_setup`: credentials that did not read, maybe a passing failure. */
  readonly reason: string;
  readonly account: string | null;
  constructor(message: string, opts: { account?: string | null; refused?: boolean } = {}) {
    super(message);
    this.name = "CloudSetupError";
    this.reason = opts.refused ? "cloud_account" : "cloud_setup";
    this.account = opts.account ?? null;
  }
}

export class CloudApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The account cannot launch a session on this repository (the GitHub app has no access to it). */
export class CloudRepoAccessError extends CloudApiError {
  readonly reason = "cloud_repo";
  constructor(message: string, readonly account: string | null) {
    super(400, message);
    this.name = "CloudRepoAccessError";
  }
}

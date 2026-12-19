import { ApiConnectionError, configureApiProvider, parseApiConfig } from "../services/configure-api-provider";
import { saveApiProviderKey } from "../services/api-provider-credentials";
import type { AppContext, RouteHandler } from "../types";
import type { ClaudeCodeProviderConfig } from "../providers/types";
import {
  listProviders,
  getDefaultProviderName,
  setDefaultProvider,
  registerProvider,
  removeProvider,
  initProviders,
  configureDirectProvider,
} from "../providers";
import { getSnapshotManager } from "../providers/snapshot-manager";
import { nativeEngineRemoved } from "../lib/native-subagents";
import { getAppSettings, resolveClaudeCodePermissionMode, updateAppSettings } from "../services/app-settings";
import { DEFAULT_PERMISSION_MODE } from "../lib/autonomy-mode";
import { claudeModeLoosens } from "../lib/agent-guard-rank";
import { isVerifiedPerson, personOnlyBody } from "../lib/person-signature";
import { detectAgents, resetAgentBinCaches } from "../lib/detect-agents";
import { isCliAgentId } from "../lib/agent-bin-paths";
import { configureAgentBin } from "../lib/configure-agent-bin";
import { createDirectEndpointsRouter } from "./direct-endpoints";
import { syncDirectEndpointProviders } from "../providers/direct-endpoint-registry";

// Slice 9 removed the per-route `diagnoseCache` / `modelsCache` Maps that the
// old `/api/providers/diagnose` + `/api/providers/models` endpoints used. The
// snapshot manager is the single cache now: register/remove/configure call
// `getSnapshotManager().invalidate(name)` (via providers/index.ts), which
// re-probes the provider and broadcasts via WS.

export function createProvidersRouter(ctx: AppContext): RouteHandler {
  const { json } = ctx;

  const endpointsRouter = createDirectEndpointsRouter({
    json,
    stateDir: ctx.STATE_DIR,
    sync: () => syncDirectEndpointProviders({
      listProviders,
      registerProvider,
      removeProvider,
    }, ctx.STATE_DIR),
  });

  return async function providersRouter(
    req: Request,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<Response | null> {
    // Configured OpenAI-compatible endpoints get their own module: this file
    // is already past the size the bloat ratchet freezes.
    const endpointResponse = await endpointsRouter(req, url, pathname, method);
    if (endpointResponse) return endpointResponse;

    // GET /api/providers — list all providers with status
    if (method === "GET" && pathname === "/api/providers") {
      const providers = listProviders();
      return json({
        providers,
        default: getDefaultProviderName() ?? null,
      });
    }

    // GET /api/providers/snapshot — server-authoritative snapshot.
    // Returns cached entries immediately; stale rows refresh in background and
    // push the result via WS (`providers:snapshot`).
    if (method === "GET" && pathname === "/api/providers/snapshot") {
      return json(getSnapshotManager().getSnapshot());
    }

    // POST /api/providers/snapshot/refresh — force refresh.
    // Body: `{provider?: string}` — when present, refresh just that provider.
    if (method === "POST" && pathname === "/api/providers/snapshot/refresh") {
      let parsed: unknown = {};
      try { parsed = await req.json(); } catch { /* empty body OK */ }
      const body = (parsed && typeof parsed === "object") ? parsed as Record<string, unknown> : {};
      const name = typeof body.provider === "string" ? body.provider : undefined;
      await getSnapshotManager().refresh(name);
      return json({ ok: true });
    }

    // A connection is discoverable before registry setup. Probe before saving;
    // rejected replacements leave both the current key and active turns intact.
    const apiConfigure = method === "POST" && pathname.match(/^\/api\/providers\/(openai|claude)\/configure$/);
    if (apiConfigure) {
      try {
        const config = parseApiConfig(apiConfigure[1] as "openai" | "claude", await req.json());
        await configureApiProvider(config, {
          diagnose: async (candidate) => {
            if (candidate.type === "openai") {
              const { OpenAIProvider } = await import("../providers/openai");
              return new OpenAIProvider(candidate).diagnose();
            }
            const { ClaudeProvider } = await import("../providers/claude");
            return new ClaudeProvider(candidate).diagnose();
          },
          save: (name, key) => saveApiProviderKey(name, key, ctx.STATE_DIR),
          apply: (candidate) => {
            const patch = candidate.type === "openai"
              ? { ...(candidate.model ? { openaiModel: candidate.model } : {}), ...(candidate.maxTokens ? { openaiMaxTokens: candidate.maxTokens } : {}) }
              : { ...(candidate.model ? { claudeModel: candidate.model } : {}), ...(candidate.maxTokens ? { claudeMaxTokens: candidate.maxTokens } : {}) };
            if (Object.keys(patch).length) updateAppSettings(patch);
            configureDirectProvider({ type: candidate.type, apiKey: candidate.apiKey });
          },
        });
        return json({ ok: true, provider: { name: config.type, connected: true }, persisted: true });
      } catch (err) {
        const code = err instanceof ApiConnectionError ? err.code
          : err instanceof SyntaxError ? "api_config_invalid" : "api_credentials_storage";
        const message = err instanceof ApiConnectionError ? err.message
          : err instanceof SyntaxError ? "Invalid provider configuration." : "Could not save the API connection on this server.";
        return json({ ok: false, error: message, code }, 400);
      }
    }

    // PUT /api/providers/default — set default provider
    if (method === "PUT" && pathname === "/api/providers/default") {
      try {
        const body = await req.json();
        const name = body?.provider;
        if (!name || typeof name !== "string") {
          return json({ ok: false, error: "Missing 'provider' in request body" }, 400);
        }
        // PRIMA valida (lancia se non registrato), POI persiste: se il nome e'
        // sbagliato la scelta non deve nemmeno finire su disco.
        setDefaultProvider(name);
        // La scelta va SCRITTA, non solo tenuta in memoria.
        //
        // `setDefaultProvider` assegna il solo `_defaultName` del processo. Senza
        // riga in `app_settings.ai_provider`, `resolveAiProvider()` torna
        // undefined e `recomputeDefault()` — che gira al boot E a ogni evento di
        // connect/disconnect — considera il campo libero e ripesca "il migliore
        // disponibile". Quindi la scelta si perdeva al riavvio, e nella stessa
        // sessione bastava che un provider andasse giu' e tornasse per
        // sovrascriverla. Con la riga scritta, `explicit` vince in entrambi i
        // casi: e' esattamente il ramo che `recomputeDefault` ha per questo.
        updateAppSettings({ aiProvider: name });
        return json({ ok: true, default: name });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return json({ ok: false, error: msg }, 400);
      }
    }

    // POST /api/providers/claude-code/configure — REGISTRA (o ri-registra) il
    // provider claude-code a runtime con un modello esplicito. È la gemella di
    // `claude/configure` e `openai/configure`: serve a far esistere il provider
    // su un server che non l'ha rilevato all'avvio (i test E2E la usano così).
    //
    // NON è la superficie del «modello di default»: quello è
    // `app_settings.claudeModel`, scritto dalla card del provider in
    // Impostazioni. La differenza non è di stile — qui si passa da
    // `registerProvider`, che fa `existing.stop()`: cambiare un default da
    // questa rotta AMMAZZA i processi CLI vivi di claude-code, cioè le chat in
    // corso. Il campo in `app_settings` invece entra alla prossima costruzione
    // del provider e non tocca niente di vivo.
    if (method === "POST" && pathname === "/api/providers/claude-code/configure") {
      try {
        const body = await req.json();
        const { model, permissionMode, defaultWorkspace } = body ?? {};
        if (!model || typeof model !== "string") {
          return json({ ok: false, error: "Missing 'model' in request body" }, 400);
        }
        // Registering with a looser permission mode than the one in force is the person's: an agent
        // that could POST here would otherwise grant itself the permissions (card 8a595bf8).
        if (permissionMode) {
          const inForce = resolveClaudeCodePermissionMode(getAppSettings()) ?? DEFAULT_PERMISSION_MODE;
          if (claudeModeLoosens(inForce, String(permissionMode)) && !(await isVerifiedPerson(req, ctx.db))) {
            return json(personOnlyBody("loosening the Claude Code permission mode"), 403);
          }
        }
        const config: ClaudeCodeProviderConfig = {
          type: "claude-code",
          model,
          permissionMode: permissionMode || process.env.CLAUDE_CODE_PERMISSION_MODE || undefined,
          defaultWorkspace: defaultWorkspace || process.env.CLAUDE_CODE_WORKSPACE || undefined,
        };
        const provider = registerProvider(config);
        return json({
          ok: true,
          provider: {
            name: provider.name,
            connected: provider.connected,
            capabilities: [...provider.capabilities],
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return json({ ok: false, error: msg }, 500);
      }
    }

    /**
     * GET /api/providers/cli — which agent CLIs are on this machine.
     *
     * The same read as `/api/system/agents`, exposed under the noun Settings is
     * about: the pane that asks "which providers can I use" should not have to
     * know that the answer lives under `/api/system`.
     */
    if (method === "GET" && pathname === "/api/providers/cli") {
      return json({ agents: detectAgents() });
    }

    /**
     * POST /api/providers/cli/configure — SAY WHERE A CLI IS, by hand.
     *
     * Body: `{agent: "codex", path: "/opt/homebrew/bin/codex"}`, or `path: null`
     * to drop the override and go back to the automatic probe.
     *
     * Three things have to happen together, and skipping any one of them makes
     * the feature useless: the path is stored, the resolvers forget what they
     * had memoized, and the providers are initialised again so the one that just
     * became available REGISTERS now. Without the last step the person would set
     * the path, see nothing change, and restart the app to find out it worked,
     * which is the restart this whole route exists to avoid.
     */
    if (method === "POST" && pathname === "/api/providers/cli/configure") {
      let parsed: unknown;
      try { parsed = await req.json(); } catch { parsed = null; }
      const body = (parsed && typeof parsed === "object") ? parsed as Record<string, unknown> : {};
      if (!isCliAgentId(body.agent)) {
        return json({ ok: false, error: "Unknown agent." }, 400);
      }
      const typed = typeof body.path === "string" ? body.path : null;
      const result = configureAgentBin(body.agent, typed);
      if (!result.ok) return json({ ok: false, error: result.error }, 400);

      resetAgentBinCaches();
      // Fire and forget would race the response: the client reads the agent list
      // straight out of it, and it has to be the list AFTER registration.
      try {
        await initProviders();
      } catch (err) {
        console.warn(`[Providers] Re-init after CLI configure failed: ${err instanceof Error ? err.message : err}`);
      }
      void getSnapshotManager().refresh();
      return json({ ok: true, path: result.path ?? null, agents: detectAgents() });
    }

    // DELETE /api/providers/:name — remove a provider
    const deleteMatch = method === "DELETE" && pathname.match(/^\/api\/providers\/([^/]+)$/);
    if (deleteMatch) {
      const name = deleteMatch[1];
      try {
        // Removing the Topics engine is not a shutdown: its sub-agents' turns fail now.
        if (name === "topics") nativeEngineRemoved();
        removeProvider(name);
        return json({ ok: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return json({ ok: false, error: msg }, 400);
      }
    }

    return null;
  };
}

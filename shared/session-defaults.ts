/**
 * Default profile of a chat session: main model, effort, Fast and the model
 * sub-agents are delegated to (card 2e4d42e3). Stored twice, globally in the
 * app settings and per project as an override; a topic follows the resolved
 * profile until it picks something of its own.
 *
 * Resolution order, first non-null wins per field:
 *   topic value, project default, app default, the provider's own default.
 */
export interface SessionDefaults {
  /** Engine name, as in the providers snapshot (`claude-code`, `codex`...). */
  provider: string | null;
  /** Model id of that engine. */
  model: string | null;
  /** Effort tier (`shared`'s effort tiers); null = the provider's default. */
  effort: string | null;
  /** Fast mode on by default. null = off. */
  fast: boolean | null;
  /** Model sub-agents run on (one of `SUBAGENT_MODELS`); null = the profile decides. */
  subagentModel: string | null;
}

/** What the API answers: the global layer, the project's override (null
 *  without a project) and the two resolved. */
export interface SessionDefaultsView {
  app: SessionDefaults;
  project: SessionDefaults | null;
  defaults: SessionDefaults;
}

export const EMPTY_SESSION_DEFAULTS: SessionDefaults = {
  provider: null,
  model: null,
  effort: null,
  fast: null,
  subagentModel: null,
};

/** Per field, the first non-null layer wins. Layers go from most to least specific. */
export function resolveSessionDefaults(...layers: Array<Partial<SessionDefaults> | null | undefined>): SessionDefaults {
  const out: SessionDefaults = { ...EMPTY_SESSION_DEFAULTS };
  for (const key of Object.keys(out) as Array<keyof SessionDefaults>) {
    for (const layer of layers) {
      const v = layer?.[key];
      if (v !== null && v !== undefined) { (out as unknown as Record<string, unknown>)[key] = v; break; }
    }
  }
  return out;
}

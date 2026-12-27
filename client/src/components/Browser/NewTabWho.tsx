/**
 * Who answers the chat born from the field, on the row that starts it. At rest
 * only the name of the model: the chat's own selector weighs on every key, so it
 * is mounted the first time somebody reaches for it, and from then on it is the
 * one drawn. The name is the one the chat will have, by the rules it is born
 * with: outside a project the last choice made on any chat, then the profile.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import { SessionProfilePill } from '../Chat/SessionProfilePill';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { useProjectIdForPath } from '../../hooks/useProjectIdForPath';
import { useSessionDefaults } from '../../hooks/useSessionDefaults';
import { readLastEffort, readLastProviderSelection, safeStore, type ChatPicks, type ProviderSelection } from '../../lib/composerMemory';
import { resolveEffectiveProvider } from '../../lib/effortTiers';
import { catalogModelLabel } from '../../lib/modelLabel';
import { useT } from '../../hooks/useT';

/** What was chosen here; a field left out was not touched, null is the default asked for. */
export interface WhoAnswers { model?: Pick<ChatPicks, 'provider' | 'only'>; effort?: string | null }

/** What the chat is asked to start with; nothing when nothing was chosen, and it is born as any other. */
export function picksOf({ model, effort }: WhoAnswers, projectPath: string | undefined): ChatPicks | undefined {
  if (!model && effort === undefined) return undefined;
  // A chat of a project follows its profile, never the last choice made elsewhere.
  const store = projectPath ? null : safeStore();
  return {
    ...(model ?? { provider: store && readLastProviderSelection(store) }),
    effort: effort === undefined ? store && readLastEffort(store) : effort,
  };
}

export function NewTabWho({ value, onChange, projectPath, openRef, fieldRef }: {
  value: WhoAnswers;
  onChange: (next: WhoAnswers) => void;
  projectPath: string | undefined;
  /** Filled with the door to the panel, for the field's Tab. */
  openRef: RefObject<(() => void) | null>;
  /** The field: the caret goes back to the words when the panel closes. */
  fieldRef: RefObject<HTMLElement | null>;
}) {
  const tr = useT();
  const [live, setLive] = useState(() => !!value.model || value.effort !== undefined);
  const opening = useRef(false);
  const pill = useRef<((mode?: 'open' | 'toggle') => void) | null>(null);
  const { snapshot } = useProvidersSnapshot();
  const projectId = useProjectIdForPath(projectPath);
  const { defaults } = useSessionDefaults(projectId);
  const picks = useMemo(() => picksOf({ ...value, effort: value.effort ?? null }, projectPath), [value, projectPath]);
  const engine = picks?.only ?? defaults.provider ?? undefined;
  const override = useMemo((): ProviderSelection | null => {
    if (picks?.provider) return picks.provider;
    const from = picks?.only ? null : defaults.model;
    const by = engine ?? snapshot?.defaultProvider;
    return from && by ? { provider: by, model: from } : null;
  }, [picks, defaults.model, engine, snapshot]);
  const name = useMemo(() => {
    const now = resolveEffectiveProvider(snapshot?.providers ?? [], override, engine);
    return now ? catalogModelLabel(snapshot, now.provider, now.model) : undefined;
  }, [snapshot, override, engine]);
  const open = () => {
    if (live) { pill.current?.(); return; }
    opening.current = true;
    setLive(true);
  };
  useEffect(() => {
    openRef.current = open;
    if (live && opening.current) { opening.current = false; pill.current?.(); }
    return () => { openRef.current = null; };
  });
  if (live) {
    return (
      <SessionProfilePill
        override={override} defaultProviderLabel={engine}
        onChange={(provider) => onChange({ ...value, model: { provider } })}
        onProviderOnly={(only) => onChange({ ...value, model: { provider: null, only } })}
        effort={picksOf({ ...value, model: { provider: null } }, projectPath)?.effort}
        onEffortChange={(effort) => onChange({ ...value, effort })}
        projectId={projectId} openRef={pill} returnFocus={fieldRef} align="right"
      />
    );
  }
  return name === undefined ? null : (
    <button
      type="button" tabIndex={-1} onClick={open} title={tr('chat.profile.title')} aria-haspopup="dialog" data-testid="new-tab-who"
      className="inline-flex h-8 min-w-0 max-w-55 shrink items-center gap-1 rounded-lg px-2 text-mini font-medium text-app-text-muted hover:bg-app-hover hover:text-app-text coarse:h-11"
    >
      <span className="min-w-0 truncate">{name}</span>
      <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
    </button>
  );
}

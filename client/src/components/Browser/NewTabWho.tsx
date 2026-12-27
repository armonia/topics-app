/**
 * Who answers the chat born from the field, on the row that starts it. At rest
 * only the name of the model: the chat's own selector asks the server for the
 * profile it follows and weighs on every key, so it is mounted the first time
 * somebody reaches for it, and from then on it is the one drawn.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import { SessionProfilePill, type ProviderModelOverride } from '../Chat/SessionProfilePill';
import { useProvidersSnapshot } from '../../hooks/useProvidersSnapshot';
import { resolveEffectiveProvider } from '../../lib/effortTiers';
import { catalogModelLabel } from '../../lib/modelLabel';
import { useT } from '../../hooks/useT';

export interface WhoAnswers { override: ProviderModelOverride | null; effort: string | null }

export function NewTabWho({ value, onChange, projectPath, openRef }: {
  value: WhoAnswers;
  onChange: (next: WhoAnswers) => void;
  projectPath: string | undefined;
  /** Filled with the door to the panel, for the field's Tab. */
  openRef: RefObject<(() => void) | null>;
}) {
  const tr = useT();
  const [live, setLive] = useState(() => !!value.override || !!value.effort);
  const opening = useRef(false);
  const pill = useRef<((mode?: 'open' | 'toggle') => void) | null>(null);
  const { snapshot } = useProvidersSnapshot();
  const name = useMemo(() => {
    const now = resolveEffectiveProvider(snapshot?.providers ?? [], null, undefined);
    return now ? catalogModelLabel(snapshot, now.provider, now.model) : undefined;
  }, [snapshot]);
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
        override={value.override} onChange={(override) => onChange({ ...value, override })}
        effort={value.effort} onEffortChange={(effort) => onChange({ ...value, effort })}
        projectId={projectPath ?? null} openRef={pill} align="right"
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

/**
 * Who answers the chat born from the field, on the row that starts it. At rest
 * only the name of the model (`useWhoAnswers`): the chat's own selector weighs
 * on every key, so it is mounted the first time somebody reaches for it, and
 * from then on it is the one drawn.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import { SessionProfilePill } from '../Chat/SessionProfilePill';
import type { WhoWillAnswer } from '../../hooks/useWhoAnswers';
import type { WhoAnswers } from '../../lib/composerMemory';
import { useT } from '../../hooks/useT';

export function NewTabWho({ value, answers, onChange, openRef, fieldRef }: {
  value: WhoAnswers;
  answers: WhoWillAnswer;
  onChange: (next: WhoAnswers) => void;
  /** Filled with the door to the panel, for the field's Tab. */
  openRef: RefObject<(() => void) | null>;
  /** The field: the caret goes back to the words when the panel closes. */
  fieldRef: RefObject<HTMLElement | null>;
}) {
  const tr = useT();
  const [live, setLive] = useState(() => !!value.model || value.effort !== undefined);
  const opening = useRef(false);
  const pill = useRef<((mode?: 'open' | 'toggle') => void) | null>(null);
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
        override={answers.override} defaultProviderLabel={answers.engine}
        onChange={(provider) => onChange({ ...value, model: { provider } })}
        onProviderOnly={(only) => onChange({ ...value, model: { provider: null, only } })}
        effort={answers.effort} onEffortChange={(effort) => onChange({ ...value, effort })}
        projectId={answers.projectId} openRef={pill} returnFocus={fieldRef} align="right"
      />
    );
  }
  return answers.name === undefined ? null : (
    <button
      type="button" tabIndex={-1} onClick={open} title={tr('chat.profile.title')} aria-haspopup="dialog" data-testid="new-tab-who"
      className="inline-flex h-8 min-w-0 max-w-55 shrink items-center gap-1 rounded-lg px-2 text-mini font-medium text-app-text-muted hover:bg-app-hover hover:text-app-text coarse:h-11"
    >
      <span className="min-w-0 truncate">{answers.name}</span>
      <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
    </button>
  );
}

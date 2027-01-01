/**
 * THE SPEAKER OF A PAGE (MEDIA-07): the one place a sound is turned on or off,
 * and only by the person.
 *
 * At rest it is drawn when there is something to say: the page plays, or it
 * tried to while muted (the crossed speaker). A page that is muted and has not
 * played shows it only `whenQuiet`, where the pointer brings the other commands.
 */
import '../../lib/i18n-browser-tab-words';
import type { KeyboardEvent, SyntheticEvent } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { PressArea } from '../../ui/primitives/Bare';
import { useT } from '../../hooks/useT';
import { togglePageAudio, usePageAudio } from '../../state/pageAudio';

function swallow(e: SyntheticEvent): void {
  e.stopPropagation();
  e.preventDefault();
}

export function PageSoundButton({ contextId, whenQuiet = false, inButton = false }: {
  contextId: string | null | undefined;
  whenQuiet?: boolean;
  /** Drawn inside a tab that is itself a `<button>`, which cannot hold another. */
  inButton?: boolean;
}) {
  const t = useT();
  const audio = usePageAudio(contextId ?? undefined);
  if (!contextId || !audio) return null;
  const sound = audio.muted ? (audio.tried ? 'tried' : 'quiet') : audio.playing ? 'on' : null;
  if (!sound || (sound === 'quiet' && !whenQuiet)) return null;

  const label = t(sound === 'on' ? 'browser.sound.mute' : sound === 'tried' ? 'browser.sound.tried' : 'browser.sound.quiet');
  const toggle = (e: SyntheticEvent) => { swallow(e); togglePageAudio(contextId); };
  const Glyph = sound === 'on' ? Volume2 : VolumeX;
  const props = {
    onClick: toggle,
    onPointerDown: swallow,
    onDoubleClick: swallow,
    className: 'tap-expand w-4 h-4 flex items-center justify-center rounded flex-shrink-0 text-app-text-secondary hover:text-app-text hover:bg-app-hover',
    title: label,
    'aria-label': label,
    'aria-pressed': sound === 'on',
    'data-testid': 'page-sound',
    'data-sound': sound,
  };
  if (!inButton) return <PressArea {...props}><Glyph size={13} /></PressArea>;
  return (
    <span
      role="button"
      tabIndex={0}
      onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') toggle(e); }}
      {...props}
    >
      <Glyph size={13} />
    </span>
  );
}

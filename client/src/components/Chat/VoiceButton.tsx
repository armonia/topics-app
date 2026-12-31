/**
 * The composer's microphone. One element from the press to the send: the
 * microphone at rest, lit under the finger, «Stop» (with «Cancel» beside it)
 * hands free.
 */
import { Mic } from 'lucide-react';
import { shortcut } from '../../lib/shortcutLabel';
import { useT } from '../../hooks/useT';
import { PressArea } from '../../ui/primitives/Bare';
import { COMPOSER_ICON_BUTTON } from './composerStyles';
import type { useVoiceGesture } from './useVoiceGesture';

/** No callout, loupe, selection or scroll: the press belongs to the app.
 *  `touch-none!`: index.css gives every button `manipulation` under a finger,
 *  unlayered, and with it a slide is taken back as `pointercancel`. */
const UNDER_A_FINGER = 'touch-none! select-none [-webkit-touch-callout:none]';

export function VoiceButton({ gesture }: { gesture: ReturnType<typeof useVoiceGesture> }) {
  const tr = useT();
  const { mode, slidAway, offset, handlers, cancel } = gesture;
  const latched = mode === 'latched';
  const label = tr(mode === 'idle' ? 'chat.recording.startVoice' : 'chat.recording.stopVoice');
  return (
    <>
      {latched && (
        <PressArea data-testid="composer-voice-cancel" onClick={cancel} className="relative z-30 h-8 coarse:h-11 px-3 rounded-lg text-compact font-medium text-app-text-secondary hover:text-app-text hover:bg-app-hover">
          {tr('common.cancel')}
        </PressArea>
      )}
      <PressArea
        data-testid="composer-voice"
        data-voice-mode={mode}
        {...handlers}
        style={offset ? { transform: `translate(${offset.x}px, ${offset.y}px)` } : undefined}
        className={`flex-shrink-0 flex items-center justify-center rounded-lg ${UNDER_A_FINGER} ${
          latched
            ? 'relative z-30 h-8 coarse:h-11 px-4 bg-red-500 text-white text-compact font-medium hover:bg-red-600 transition-colors'
            : mode === 'holding'
              ? `relative z-30 ${COMPOSER_ICON_BUTTON} ${slidAway ? 'bg-app-text/15 text-app-text' : 'bg-red-500 text-white'}`
              : `${COMPOSER_ICON_BUTTON} text-app-text-tertiary hover:text-app-text hover:bg-app-hover transition-colors`
        }`}
        title={mode === 'idle' ? `${label} (${shortcut('R', { shift: true })})` : label}
        aria-label={label}
      >
        {latched ? tr('chat.recording.stop') : <Mic size={16} />}
      </PressArea>
    </>
  );
}

import { useVoiceLoop, type VoiceLoopProps } from '../hooks/useVoiceLoop';

/** The voice loop as something that is mounted, so its speech and microphone code load with it. */
export function VoiceLoop(props: VoiceLoopProps) {
  useVoiceLoop(props);
  return null;
}

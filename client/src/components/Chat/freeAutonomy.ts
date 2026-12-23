import { useCallback, useEffect, useRef } from 'react';
import { useT } from '../../hooks/useT';
import { autonomyKey, isDraftTopicId, type KeyValueStore } from '../../lib/composerMemory';
import { apiFetch } from '../../lib/shell/net';
import { personCanAct } from '../../lib/shell/passkey';
import type { AutonomyLevel } from '../../types';
import type { useToast } from '../Shared/Toast';

/**
 * The level a composer starts from. «Free» (`yolo`) is reserved to the person, chat by chat, so a new chat
 * never INHERITS it from the last one: it counts only where it was chosen on this very draft. Carried over,
 * the server refused it, the chat ran as «Acts» and the composer had said «Free».
 */
export function startingAutonomy(topicId: string, seeded: string | null, store: KeyValueStore): AutonomyLevel | null {
  if (seeded === 'yolo' && isDraftTopicId(topicId) && store.getItem(autonomyKey(topicId)) !== 'yolo') return null;
  return seeded === 'ask' || seeded === 'auto-apply' || seeded === 'yolo' ? seeded : null;
}

/** Asks whether «Free» would be granted to a chat that is not on the server yet, and says so when it would not. Stable. */
export function useFreeAutonomyGate(toast: ReturnType<typeof useToast>): () => Promise<boolean> {
  const tr = useT();
  const say = useRef({ tr, toast });
  useEffect(() => { say.current = { tr, toast }; });
  return useCallback(async () => {
    if (await personCanAct(apiFetch)) return true;
    say.current.toast.error(say.current.tr('chat.autonomy.freeRefused'));
    return false;
  }, []);
}

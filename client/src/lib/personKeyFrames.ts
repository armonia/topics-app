import { subscribeFrames } from './wsFrameBus';

/** What the server says about the signing key, each said once. */
export const PERSON_KEY_FRAMES = ['person-key:changed', 'person-key:enroll-requested'] as const;

/**
 * The notice of the key loads after the first drawing. A phone asked to approve
 * or a key that changes meanwhile is kept here, and handed over when the notice
 * is listening.
 */
export function keepKeyFrames() {
  const kept: unknown[] = [];
  let stop: (() => void) | null = null;
  let taken = false;
  return {
    listen: (): (() => void) => {
      if (!taken) stop = subscribeFrames((frame) => { kept.push(frame); }, { types: PERSON_KEY_FRAMES });
      return () => stop?.();
    },
    /** From here on the caller listens by itself. */
    take: (): unknown[] => {
      taken = true;
      stop?.();
      return kept.splice(0);
    },
  };
}

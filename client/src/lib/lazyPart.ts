import type { ComponentType } from 'react';
import { lazyWarm } from './lazyWarm';

/**
 * What `lazy` of React becomes in the built app (`client/partDoor.ts`).
 *
 * React keeps the first failure of a `lazy` for the life of the page: with the
 * network back, «Retry» drew the same error again and only a reload helped.
 * A part behind this one is asked for again at its next mount, like the ones
 * that go through `lazyWarm` by name.
 */
export function lazy<P extends object>(load: () => Promise<{ default: ComponentType<P> }>): ComponentType<P> {
  return lazyWarm(load, (part) => part.default);
}

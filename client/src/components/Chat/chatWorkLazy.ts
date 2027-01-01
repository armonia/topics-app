/** The work panel opens by hand only (CHAT-WORK-01): its body is asked for then, not at the start of the app. */
import type { ComponentProps, ComponentType } from 'react';
import { retryingChunk } from '../../lib/chunkReloadGuard';
import { lazyWarm } from '../../lib/lazyWarm';
import type { ChatWorkSurface as Surface, WaitRows as Rows } from './ChatWork';

const load = retryingChunk('ChatWork', async () => {
  const { ChatWorkSurface, WaitRows } = await import('./ChatWork');
  return { ChatWorkSurface, WaitRows };
});

export const ChatWorkSurface: ComponentType<ComponentProps<typeof Surface>> = lazyWarm(load, (m) => m.ChatWorkSurface);
export const WaitRows: ComponentType<ComponentProps<typeof Rows>> = lazyWarm(load, (m) => m.WaitRows);

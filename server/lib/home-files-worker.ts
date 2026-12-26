/** The thread that touches the home folder. See `home-files-thread.ts` for why it is one. */
import { performHomeOp, type HomeDiskOp } from "./home-files-disk";

declare const self: { onmessage: ((e: MessageEvent<{ id: number; op: HomeDiskOp; args: unknown[] }>) => void) | null; postMessage(m: unknown): void };

self.onmessage = (e) => {
  const { id, op, args } = e.data;
  self.postMessage({ id, answer: performHomeOp(op, args) });
};

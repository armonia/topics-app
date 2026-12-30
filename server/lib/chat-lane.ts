/**
 * One send of held messages at a time for a chat: the others wait here, and ask
 * whether it is busy only when the one before them is done. Resolves with the
 * function that hands the lane on. The Rust twin is `chat_lane` in
 * `server-chat-api/src/intake/steering.rs`.
 */
const lanes = new Map<string, Promise<void>>();

/** The lane if nobody has it, or null. */
export function freeChatLane(sessionKey: string): (() => void) | null {
  if (lanes.has(sessionKey)) return null;
  let open!: () => void;
  const mine = new Promise<void>((done) => { open = done; });
  lanes.set(sessionKey, mine);
  return () => {
    if (lanes.get(sessionKey) === mine) lanes.delete(sessionKey);
    open();
  };
}

export async function chatLane(sessionKey: string): Promise<() => void> {
  const before = lanes.get(sessionKey);
  let open!: () => void;
  const mine = new Promise<void>((done) => { open = done; });
  lanes.set(sessionKey, mine);
  await before;
  return () => {
    if (lanes.get(sessionKey) === mine) lanes.delete(sessionKey);
    open();
  };
}

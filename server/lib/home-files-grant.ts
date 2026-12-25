/**
 * Who may open the home folder: the desktop app of THIS machine, after a gesture
 * of the person, and nobody else (HOME-FILE-02, HOME-FILE-05).
 *
 * Two facts are needed at every call, and neither is something the caller says:
 *
 *  1. the socket comes from this machine and not through the tunnel. The access
 *     gate reads it off the kernel and notes it (`markLocalTransport`): a request
 *     nobody noted is a remote one;
 *  2. it carries a GRANT. Loopback alone is not the app: an agent's `curl`, the
 *     dev proxy that relays a phone, a browser on this machine are all loopback.
 *     A grant is minted only against a request signed with the person's key,
 *     which only the app can ask to sign.
 *
 * The grant lives in this process and in the app's page. It is written nowhere,
 * so a restart of the server, or twelve idle hours, asks for the gesture again.
 */
import { createHash, randomBytes } from "node:crypto";

export const HOME_FILES_HEADER = "X-Topics-Home-Files";

const IDLE_MS = 12 * 3_600_000;
/** One window is one grant; past this the oldest goes. */
const MAX_GRANTS = 32;

const digest = (grant: string): string => createHash("sha256").update(grant).digest("hex");

interface HomeGrants {
  mint(now: number): string;
  /** True for a live grant, whose idle time starts over. */
  use(grant: string | null, now: number): boolean;
  withdraw(grant: string | null): void;
}

export function createHomeGrants(): HomeGrants {
  /** Digest of the grant to its last use: the grant itself is not kept. */
  const live = new Map<string, number>();
  return {
    mint(now) {
      const grant = randomBytes(32).toString("hex");
      live.set(digest(grant), now);
      while (live.size > MAX_GRANTS) live.delete(live.keys().next().value!);
      return grant;
    },
    use(grant, now) {
      if (!grant) return false;
      const id = digest(grant);
      const last = live.get(id);
      if (last === undefined) return false;
      live.delete(id);
      if (now - last > IDLE_MS) return false;
      live.set(id, now);
      return true;
    },
    withdraw(grant) {
      if (grant) live.delete(digest(grant));
    },
  };
}

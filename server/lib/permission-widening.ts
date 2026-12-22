/**
 * The one signature gate for anything that can make a chat act with less
 * oversight than before. A write computes the effective policy of the chats it
 * touches BEFORE it assigns anything and AFTER, and calls this: if one chat got
 * looser, only a verified person may go on. Tightening is always free.
 */
import type { Database } from "bun:sqlite";
import { isVerifiedPerson, personOnlyBody } from "./person-signature";
import { effectivePolicies, liveTopicRows, widenedChats, type PermissionPolicy, type PolicyWorld } from "./permission-policy";

/** A refusal body when `after` widens any chat of `before` and the caller is not a verified person; else null. */
export async function wideningRefusal(
  req: Request,
  db: Database,
  before: ReadonlyMap<string, PermissionPolicy>,
  after: ReadonlyMap<string, PermissionPolicy>,
  what: string,
): Promise<ReturnType<typeof personOnlyBody> | null> {
  if (widenedChats(before, after).length === 0) return null;
  if (await isVerifiedPerson(req, db)) return null;
  return personOnlyBody(what);
}

/**
 * 403 when a change to the set of live projects (archive, delete, restore, a
 * nested registration) would loosen any chat, which falls back to a parent
 * project or the default, and no verified person asked; else null.
 */
export async function worldRefusal(req: Request, db: Database, world: PolicyWorld, what: string): Promise<Response | null> {
  const rows = liveTopicRows(db);
  const refusal = await wideningRefusal(req, db, effectivePolicies(db, rows), effectivePolicies(db, rows, world), what);
  return refusal ? Response.json(refusal, { status: 403 }) : null;
}

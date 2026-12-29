/**
 * The part of a `user` row a person typed, told by the key of the send: a UUID
 * from the app (`steer-` mid-turn) or the channel bridge. Mandates (`drive:`),
 * wakes and mail waits are machine text, stored with role `user` too.
 */
const PERSON_KEY = /^(steer-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHANNEL_KEY = "channels-turn-";
// The bridge wraps each sender in a tag; `da="-"` is a scheduled job, not a person.
const CHANNEL_MESSAGE = /<messaggio da="(?!-")[\s\S]*?<\/messaggio>/g;

export function personText(content: string, key: string): string {
  if (PERSON_KEY.test(key)) return content.trim();
  if (!key.startsWith(CHANNEL_KEY)) return "";
  return content.match(CHANNEL_MESSAGE)?.join("\n") ?? "";
}

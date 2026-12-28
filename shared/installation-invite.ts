/**
 * The address that opens this installation from a phone: the relay's `/i/<relayId>` door. The bare relay
 * address answers 404 to a phone that never came in, so without both parts there is no link at all.
 * `relayId` is the public meeting point, never `installationId` (that one is tied to the licence).
 */
export function installationInviteUrl(relay: { baseUrl?: string | null; relayId?: string | null } | null | undefined): string | null {
  if (!relay?.baseUrl || !relay.relayId) return null;
  return `${relay.baseUrl.replace(/\/$/, "")}/i/${encodeURIComponent(relay.relayId)}`;
}

/** Length and FNV-1a of some bytes, as the driver prints them. */
export function hashBytes(d: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < d.length; i++) h = Math.imul(h ^ d[i]!, 0x01000193) >>> 0;
  return `${d.length}:${h.toString(16).padStart(8, "0")}`;
}

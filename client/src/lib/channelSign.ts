/** A Discord channel name often starts with a status emoji: it is a state, so it is split off the name. */
const LEADING_SIGN = /^(?:\p{Extended_Pictographic}|️|‍|\s)+/u;
export function splitStatusSign(label: string): { name: string; status: string | null } {
  const m = LEADING_SIGN.exec(label);
  return m ? { name: label.slice(m[0].length) || label, status: m[0].trim() || null } : { name: label, status: null };
}

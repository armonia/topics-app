/**
 * Whether an address carries something that opens a door: a sign-in code, a
 * token, a key, a password. Such an address is never written in a history,
 * neither the person's nor an agent's. A secret written as a plain piece of the
 * path (`/reset/8f3a…`) has no name to be recognised by, and is not caught.
 */
const ENDS_LIKE_A_SECRET = /(token|secret|password|passwd|pwd|passcode|signature|credential|apikey|accesskey|authkey|authcode)$/;
const IS_A_SECRET = new Set(['code', 'key', 'sig', 'auth', 'otp', 'sid', 'jwt', 'ticket', 'session', 'sessionid', 'pass', 'assertion', 'samlresponse']);
/** A signed token says what it is by its own shape. */
const SIGNED_TOKEN = /\beyJ[\w-]{8,}\.[\w-]{8,}/;

function named(params: string): boolean {
  for (const [name, value] of new URLSearchParams(params)) {
    const plain = name.toLowerCase().replace(/[^a-z]/g, '');
    if (value && (IS_A_SECRET.has(plain) || ENDS_LIKE_A_SECRET.test(plain))) return true;
  }
  return false;
}

export function carriesSecret(address: string): boolean {
  let url: URL;
  try { url = new URL(address); } catch { return false; }
  if (url.password || SIGNED_TOKEN.test(address)) return true;
  // `#access_token=…` and `#/callback?token=…` are both in use.
  const hash = url.hash.slice(1);
  return named(url.search) || named(hash.slice(hash.indexOf('?') + 1));
}

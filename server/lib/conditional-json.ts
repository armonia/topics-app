/**
 * A JSON response the client can revalidate: it carries an ETag (a hash of the
 * body), and a request that sends the same value back in `If-None-Match` gets
 * a 304 with no body.
 *
 * WHY. Every open window re-reads the global board feed
 * (`GET /api/all-boards/tasks`, ~155 KB) on task events, reconnects and
 * returns to view, up to 70 times an hour on a working day (server log
 * 13-14/10), and a re-read that found nothing changed was downloaded, parsed
 * and diffed all the same. The server still builds the feed to hash it, but an
 * unchanged answer no longer crosses the socket nor gets parsed.
 *
 * `no-store` stays, as in `json()`: the client sends `If-None-Match` itself, and
 * a conditional request set by the page bypasses the HTTP cache, so the 304
 * reaches the code that asked instead of being answered from a stale copy.
 *
 * THE ETAG MUST BE EXPOSED. The desktop shell reads the API cross-origin, from
 * `tauri://localhost`, and `ETag` is not a CORS-safelisted response header:
 * without `Access-Control-Expose-Headers` its fetch reads `ETag` as null, never
 * sends it back, and the shell, the window open all day, keeps paying full
 * bodies while every web test stays green. Harmless elsewhere: a foreign
 * origin gets no `Access-Control-Allow-Origin` (server.ts) and reads nothing.
 *
 * `knownTags` is for a caller that hands out the SAME object again from a cache
 * and never mutates it (the file tree, ~1 MB): the tag is remembered with the
 * object, so a 304 on it does not even serialize the body.
 */
export function conditionalJson(req: Request, data: unknown, knownTags?: WeakMap<object, string>): Response {
  const memo = knownTags && typeof data === "object" && data !== null ? data : null;
  let tag = memo ? knownTags?.get(memo) : undefined;
  let body: string | undefined;
  if (tag === undefined) {
    body = JSON.stringify(data);
    tag = `"${Bun.hash(body).toString(36)}"`;
    if (memo) knownTags?.set(memo, tag);
  }
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ETag: tag,
    "Access-Control-Expose-Headers": "ETag",
  };
  if (req.headers.get("if-none-match") === tag) return new Response(null, { status: 304, headers });
  return new Response(body ?? JSON.stringify(data), { headers });
}

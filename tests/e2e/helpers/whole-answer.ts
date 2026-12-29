import type { APIResponse, Route } from "@playwright/test";

/**
 * The server's answer as if the page held none. A board page is asked again with the ETag of the one on screen, and
 * "not changed" comes back with no body: a test that rewrites the answer needs the rows, so the tag is left out.
 */
export function fetchWhole(route: Route): Promise<APIResponse> {
  const headers = { ...route.request().headers() };
  delete headers["if-none-match"];
  return route.fetch({ headers });
}

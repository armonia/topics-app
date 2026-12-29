import type { APIResponse, Route } from "@playwright/test";

/**
 * The server's whole answer to a read a spec rewrites. The board sends back the
 * tag of the rows it holds and gets an empty 304 when nothing changed: a spec
 * that edits the rows needs them every time.
 */
export function wholeAnswer(route: Route): Promise<APIResponse> {
  const { "if-none-match": _held, ...headers } = route.request().headers();
  return route.fetch({ headers });
}

/**
 * A `POST /api/chat` as its real sender builds it, for tests: a body with a
 * field only the server writes (a wake, a nudge, a job's turn) comes from the
 * server itself, any other one from outside (`dropServerFields`).
 */
import { internalRequest } from "./abort-cause";
import { dropServerFields } from "./user-row-marks";

export function chatRequest(url: URL | string, init: RequestInit & { body: string }): Request {
  const body = JSON.parse(init.body) as Record<string, unknown>;
  const outside = { ...body };
  dropServerFields(outside);
  return Object.keys(outside).length === Object.keys(body).length ? new Request(url, init) : internalRequest(url, init);
}

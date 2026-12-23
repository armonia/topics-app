/**
 * THE ADDRESS OF ONE PLACE INSIDE «AGENTI» (AGENTS-NAV-01, AGENTS-02).
 *
 * The Agenti pane has no pathname of its own (it opens as a utility, not a
 * route), so its own place — which agent, Activity or Configure, which
 * Configure section — lives in the hash: `#agenti` for «Now», `#agenti/~automazioni` and
 * `#agenti/~canali` for the two lists (no agent id starts with «~»), `#agenti/<agentId>` for the agent's
 * page (Activity, the default), `#agenti/<agentId>/configura/<section>` for
 * one Configure section. Written with `history.replaceState` on every change
 * so a reload opens on the same section instead of back at the overview —
 * the one thing AGENTS-02 asks for — without touching the pathname-based
 * links the rest of the app owns (`/lavori`, `/tab/…`).
 */
export type AgentsRoute =
  | { view: "now" }
  | { view: "automations" }
  | { view: "channels" }
  | { view: "agent"; agentId: string; tab: "activity" }
  | { view: "agent"; agentId: string; tab: "configure"; section: string };

const PREFIX = "#agenti";
const LIST_WORD = { automations: "~automazioni", channels: "~canali" } as const;

export function agentsRouteToHash(route: AgentsRoute): string {
  if (route.view === "now") return PREFIX;
  if (route.view !== "agent") return `${PREFIX}/${LIST_WORD[route.view]}`;
  if (route.tab === "activity") return `${PREFIX}/${encodeURIComponent(route.agentId)}`;
  return `${PREFIX}/${encodeURIComponent(route.agentId)}/configura/${encodeURIComponent(route.section)}`;
}

export function agentsRouteFromHash(hash: string): AgentsRoute | null {
  if (!hash.startsWith(PREFIX)) return null;
  const rest = hash.slice(PREFIX.length).replace(/^\/+/, "");
  const [place, maybeConfigura, section] = rest.split("/").map(decodeURIComponent);
  if (!place) return { view: "now" };
  if (place === LIST_WORD.automations) return { view: "automations" };
  if (place === LIST_WORD.channels) return { view: "channels" };
  if (maybeConfigura === "configura" && section) return { view: "agent", agentId: place, tab: "configure", section };
  return { view: "agent", agentId: place, tab: "activity" };
}

/** Writes `route` into the hash without adding a history entry (one per navigation would flood it). */
export function writeAgentsRoute(route: AgentsRoute): void {
  const hash = agentsRouteToHash(route);
  if (window.location.hash === hash) return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, "", pathname + search + hash);
}

/** The route the current address names, or «Now» when it names none. */
export function readAgentsRoute(): AgentsRoute {
  return agentsRouteFromHash(window.location.hash) ?? { view: "now" };
}

/** Tells an Agents page already on screen to go there: `replaceState` fires no `hashchange`. */
export const AGENTS_PLACE_EVENT = "topics:agents-place";

export function setAgentsPlace(route: AgentsRoute): void {
  writeAgentsRoute(route);
  window.dispatchEvent(new CustomEvent(AGENTS_PLACE_EVENT));
}

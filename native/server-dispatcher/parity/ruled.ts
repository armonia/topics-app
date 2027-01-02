/**
 * The answers the Rust side asks its host for in the middle of a call: the host's
 * rules are not the dispatcher's, so each one replays what Bun's function
 * answered, and the question Rust asks is held to the recorded one.
 */
import { expect } from "bun:test";
import type { recordedCases } from "../../recorded";

type Cases = ReturnType<typeof recordedCases>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const isInstant = (n: number) => n > 1.6e12 && n < 3e12;
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g;
const walk = (v: Any, leaf: (x: Any) => Any): Any => {
  if (Array.isArray(v)) return v.map((x) => walk(x, leaf));
  if (v && typeof v === "object") {
    if (typeof v["@ms"] === "number") return leaf(v);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, leaf)]));
  }
  return leaf(v);
};
const json = (v: unknown): Any => JSON.parse(JSON.stringify(v ?? null));

/** A question without what no run repeats: instants and times of day. */
const steady = (v: unknown) => walk(json(v), (x) => {
  if (typeof x === "number") return isInstant(x) ? "<instant>" : x;
  return typeof x === "string" ? x.replace(ISO, "<time>").replace(/^\d\d:\d\d$/, "<clock>") : x;
});
/** An answer keeps its instants as a distance from the moment it was given. */
const relative = (v: unknown) => walk(json(v), (x) => {
  return typeof x === "number" && isInstant(x) ? { "@ms": x - Date.now() } : x;
});
const absolute = (v: unknown) => walk(v, (x) => (x && typeof x === "object" ? Date.now() + x["@ms"] : x));

export function ruled(cases: Cases, key: string, args: unknown[], compute?: () => unknown, thrown: (e: Any) => Error = (e) => new Error(e.message)): Any {
  let out: Any;
  if (cases.recording) {
    try { out = { ok: compute!() }; }
    catch (e: Any) { out = { err: { message: e.message, reason: e.reason, status: e.status } }; }
  }
  const [asked, answer] = cases.take(key, () => [steady(args), relative(out)]);
  expect({ key, args: steady(args) }).toEqual({ key, args: asked });
  if (answer.err) throw thrown(answer.err);
  return absolute(answer.ok ?? null);
}

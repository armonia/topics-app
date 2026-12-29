/**
 * CONTRACT of the turn host when the spec of a turn was lost on the way, or
 * comes back after its turn is over: neither opens a turn nobody asked for.
 *
 * @covers CCLI-04
 */
import { describe, test, expect } from "bun:test";
import { events, spec, startHost } from "./turn-host-harness";

describe("turn host pool protocol, a lost or repeated spec", () => {
  test("a control line with no turn under its id is never a spec: a Stop ends it as cancelled, a steer is dropped", async () => {
    // 28/12: the spec was lost on the way, and the Stop opened a turn with no model on the API.
    const h = startHost();
    h.send(`s\t${JSON.stringify({ t: "steer", item: { id: "1", text: "x" } })}`);
    h.send(`x\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    await h.until(() => h.of("x").includes("\x01exit 0"));
    expect(events(h.of("x"))).toEqual([
      { e: "aborted", m: { result: "", turnEnd: { end: "cancelled", cause: "user" } } },
      { e: "end" },
    ]);
    expect(h.of("s")).toEqual([]);
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);

  test("a spec sent again after its turn ended, or was stopped before starting, does not run", async () => {
    const h = startHost();
    h.send(`t1\t${spec("topic:contract05")}`);
    h.send(`x\t${JSON.stringify({ t: "abort", cause: "user" })}`);
    await h.until(() => h.of("t1").includes("\x01exit 0") && h.of("x").includes("\x01exit 0"));
    const before = [h.of("t1").length, h.of("x").length];
    h.send(`t1\t${spec("topic:contract05")}`);
    h.send(`x\t${spec("topic:contract06")}`);
    // A turn after them, whole: the two had their time to start.
    h.send(`t2\t${spec("topic:contract07")}`);
    await h.until(() => h.of("t2").includes("\x01exit 0"));
    expect([h.of("t1").length, h.of("x").length]).toEqual(before);
    h.close();
    expect(await h.child.exited).toBe(0);
  }, 40_000);
});

/**
 * `PATCH /api/machines/:id` with `offloadConfig` writes the broker settings of a machine;
 * an invalid config is refused and null switches the broker off.
 * @covers MACHINE-30
 */
import { describe, expect, test } from "bun:test";
import { createMachinesRouter } from "./machines";
import type { AppContext } from "../types";

function patch(body: unknown, saved: { value: string | null | undefined }, identity: unknown = { role: "owner", deviceId: null }): Promise<Response | null> {
  const ctx = {
    json: (data: unknown, status = 200) => new Response(JSON.stringify(data), { status }),
    errorResponse: (status: number, error: string) => new Response(JSON.stringify({ error }), { status }),
    readJSON: async () => body,
    matchRoute: (path: string, pattern: string) => {
      const m = path.match(new RegExp(`^${pattern.replace(":id", "([^/]+)")}$`));
      return m ? { id: m[1] } : null;
    },
    machineStore: {
      setOffloadCleanup: (id: string, root: string | null) => {
        saved.value = root;
        return { id };
      },
      setOffloadConfig: (id: string, json: string | null) => {
        saved.value = json;
        return { id };
      },
    },
    broadcastToAll: () => {},
    requestIdentity: () => identity,
  } as unknown as AppContext;
  const req = new Request("http://localhost/api/machines/m1", { method: "PATCH" });
  const url = new URL(req.url);
  return Promise.resolve(createMachinesRouter(ctx)(req, url, url.pathname, "PATCH"));
}

describe("machine offloadConfig", () => {
  test("stores a valid config, refuses an invalid one, null clears it", async () => {
    const saved: { value: string | null | undefined } = { value: undefined };
    const cfg = { ssh: { host: "box" }, runnerSlots: 2 };
    expect((await patch({ offloadConfig: cfg }, saved))?.status).toBe(200);
    expect(JSON.parse(saved.value!)).toEqual(cfg);
    saved.value = undefined;
    expect((await patch({ offloadConfig: { ssh: { host: "-x" }, runnerSlots: 2 } }, saved))?.status).toBe(400);
    expect(saved.value).toBeUndefined();
    expect((await patch({ offloadConfig: null }, saved))?.status).toBe(200);
    expect(saved.value).toBeNull();
  });

  test("refuses a guest or an unidentified request and saves nothing", async () => {
    const saved: { value: string | null | undefined } = { value: undefined };
    const cfg = { ssh: { host: "box" }, runnerSlots: 2 };
    for (const who of [{ role: "guest", deviceId: "d1" }, null]) {
      const res = await patch({ offloadConfig: cfg }, saved, who);
      expect(res?.status).toBe(403);
      expect(saved.value).toBeUndefined();
    }
  });

  test("refuses offloadRoot from a guest or an unidentified request and saves nothing", async () => {
    const saved: { value: string | null | undefined } = { value: undefined };
    for (const who of [{ role: "guest", deviceId: "d1" }, null]) {
      const res = await patch({ offloadRoot: "/tmp/jobs", offloadOrphanAfterMin: 30 }, saved, who);
      expect(res?.status).toBe(403);
      expect(saved.value).toBeUndefined();
    }
    expect((await patch({ offloadRoot: "/tmp/jobs", offloadOrphanAfterMin: 30 }, saved))?.status).toBe(200);
    expect(saved.value).toBe("/tmp/jobs");
  });
});

/**
 * The project board list is re-read on task events and mostly answers the same rows: a reader that sends back the
 * validator gets no body.
 *
 * @covers FEEDCOST-03
 */
import { describe, expect, test } from "bun:test";
import { createTasksRouter } from "./tasks";
import { freshDb, makeCtx, rawCall } from "./tasks-test-support";

describe("GET /api/boards/:projectId/tasks", () => {
  test("an unchanged board answers 304 with no body, a changed one sends the list again", async () => {
    const router = createTasksRouter(makeCtx(freshDb(), []));
    const url = "/api/boards/shop/tasks";
    const person = { "X-Topics-Action-Origin": "interface" };
    const made = await rawCall(router, "POST", url, { text: "Fix the login form" }, person);
    expect(made!.status).toBeLessThan(300);

    const first = (await rawCall(router, "GET", url))!;
    const tag = first.headers.get("etag")!;
    expect(tag).toBeTruthy();
    expect((await first.json()).tasks).toHaveLength(1);

    const again = (await rawCall(router, "GET", url, undefined, { "If-None-Match": tag }))!;
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");

    await rawCall(router, "POST", url, { text: "Draw the export button" }, person);
    const changed = (await rawCall(router, "GET", url, undefined, { "If-None-Match": tag }))!;
    expect(changed.status).toBe(200);
    expect((await changed.json()).tasks).toHaveLength(2);
  });
});

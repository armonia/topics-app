/**
 * The last-resort pause announcement goes out of the app through the delivery
 * adapter, not onto the bell where it was already written.
 * @covers USAGE-36
 */
import { describe, expect, test } from "bun:test";
import { deliverPauseToOwner } from "./project-pause-fallback";
import { parseDeliverySettings } from "../../server/schedule/deliver/settings";

const configured = parseDeliverySettings(JSON.stringify({ adapter: { argv: ["/abs/send", "{chat}"] }, owner: { channel: "c", chat: "room", thread: "" } }), {});

describe("deliverPauseToOwner", () => {
  test("sends the text to the owner destination through the adapter", async () => {
    const sent: Array<{ text: string; chat: string }> = [];
    const ok = await deliverPauseToOwner({
      sender: async (r) => { sent.push({ text: r.text, chat: r.values.chat }); return "delivered"; },
      settings: () => configured,
    }, "acme-1", "Acme paused", "10.4 of 3.1");
    expect(ok).toBe(true);
    expect(sent).toEqual([{ text: "Acme paused\n10.4 of 3.1", chat: "room" }]);
  });

  test("reports false when no adapter is configured, so the caller keeps the bell", async () => {
    const ok = await deliverPauseToOwner({ sender: async () => "delivered", settings: () => parseDeliverySettings(null, {}) }, "acme-1", "t", "x");
    expect(ok).toBe(false);
  });

  test("reports false when the adapter failed", async () => {
    const ok = await deliverPauseToOwner({ sender: async () => "delivery_failed", settings: () => configured }, "acme-1", "t", "x");
    expect(ok).toBe(false);
  });
});

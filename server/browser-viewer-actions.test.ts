/**
 * A rebuilt context leaves its viewers on the dead page unless each one is put
 * back: the mirror on a fresh snapshot, the pixel viewer on a new stream.
 *
 * @covers BROWSER-LOOPBACK-ENGINE-01
 */
import { describe, expect, test } from "bun:test";
import { reattachViewers } from "./browser-viewer-actions";

describe("reattachViewers", () => {
  test("each viewer goes back on the page its own way, and the native pane is left alone", () => {
    const calls: string[] = [];
    const socket = (name: string, data: Record<string, unknown>) => ({
      name,
      data: { _browserRestartStream: () => calls.push(`${name}:stream`), ...data },
      send: (s: string) => calls.push(`${name}:${s}`),
    });
    reattachViewers(
      [socket("phone", { _domRender: true }), socket("video", {}), socket("mac", { _nativeDelegate: true })],
      "ctx",
      { enableChromiumDom: (ws) => calls.push(`${ws.name}:mirror`) },
    );
    expect(calls).toEqual(["phone:mirror", "video:stream", 'video:{"type":"render_mode","mode":"video","restart":true}']);
  });
});

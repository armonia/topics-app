import { describe, expect, test } from "bun:test";
import { paneReducer } from "./panes";
import { confirmMoves } from "./movedHere";
import { selectSyncableSnapshot } from "../selectors";
import { blankPaneState, overTheWire } from "../testSupport";
import type { PaneState } from "../types";

/**
 * A tab moved to another group here stays there when what arrives is older than
 * the move, and stops being ours once a save has carried it.
 *
 * @covers WINDOW-07
 */

const WINDOW = "space:window-1";
const CHAT = "chat-1";

/** A window just opened: drawn from the local copy, the server not read yet. */
const tornWindow = (): PaneState => {
  const s = blankPaneState();
  paneReducer(s, { type: "SPACE_UPSERT", payload: { space: { id: WINDOW, name: "Chat" } } });
  paneReducer(s, { type: "OPEN_PANE", payload: { id: CHAT, type: "chat", title: "Chat", groupId: "group:default", spaceId: WINDOW } });
  s.lastServerSeq = 5;
  return s;
};
const wire = (s: PaneState) => overTheWire(selectSyncableSnapshot(s));
const hydrate = (s: PaneState, snapshot: object, seq: number) =>
  paneReducer(s, { type: "HYDRATE_FROM_SNAPSHOT", payload: { snapshot: { ...snapshot, server_seq: seq, seq } } });
const moveTo = (s: PaneState, spaceId: string | undefined) =>
  paneReducer(s, { type: "UPDATE_PANE", payload: { id: CHAT, updates: { spaceId } } });

describe("a tab moved here and not saved yet", () => {
  test("the first read of the server does not undo it, and the save is owed again", () => {
    const s = tornWindow();
    const before = wire(s);
    moveTo(s, undefined);
    const localSeq = s.localSeq;
    hydrate(s, before, 9);
    expect(s.panes[CHAT]?.spaceId).toBeUndefined();
    expect(s.localSeq).toBe(localSeq + 1);
    // A second old read, as the socket and the request both bring one.
    hydrate(s, before, 10);
    expect(s.panes[CHAT]?.spaceId).toBeUndefined();
  });

  test("once a save has carried it, another client's move wins", () => {
    const s = tornWindow();
    const before = wire(s);
    moveTo(s, undefined);
    confirmMoves(s, wire(s));
    hydrate(s, before, 9);
    expect(s.panes[CHAT]?.spaceId).toBe(WINDOW);
  });

  test("a save that left before the move does not confirm it", () => {
    const s = tornWindow();
    const before = wire(s);
    moveTo(s, undefined);
    confirmMoves(s, before);
    hydrate(s, before, 9);
    expect(s.panes[CHAT]?.spaceId).toBeUndefined();
  });

  test("a read that has the move already owes nothing, and the next one is taken as it is", () => {
    const s = tornWindow();
    const before = wire(s);
    moveTo(s, undefined);
    const localSeq = s.localSeq;
    hydrate(s, wire(s), 9);
    expect(s.localSeq).toBe(localSeq);
    hydrate(s, before, 10);
    expect(s.panes[CHAT]?.spaceId).toBe(WINDOW);
  });

  test("a tab closed elsewhere stays closed, moved here or not", () => {
    const s = tornWindow();
    const peer = tornWindow();
    paneReducer(peer, { type: "CLOSE_PANE", payload: { id: CHAT, groupId: "group:default", groupIndex: 0 } });
    moveTo(s, undefined);
    hydrate(s, wire(peer), 9);
    expect(s.panes[CHAT]).toBeUndefined();
  });

  test("any other change of a tab is still taken from the server", () => {
    const s = tornWindow();
    const before = wire(s);
    paneReducer(s, { type: "UPDATE_PANE", payload: { id: CHAT, updates: { title: "Here" } } });
    hydrate(s, before, 9);
    expect(s.panes[CHAT]?.title).toBe("Chat");
  });
});

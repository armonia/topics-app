import { describe, test, expect } from "bun:test";
import { paneReducer } from "./panes";
import { selectSyncableSnapshot } from "../selectors";
import { overTheWire } from "../testSupport";
import type { PaneState, Pane } from "../types";

/**
 * A hydrate whose merge keeps state the server does not have must wake the
 * outbound PUT (by moving `localSeq`). Otherwise the union stays on one device
 * and two clients show different project lists in the sidebar forever: the
 * desktop app kept a project a stale peer PUT had dropped, and kept a project
 * closed that the server still listed, while the PWA showed the server's view.
 *
 * @covers TAB-SYNC-01
 */

const blank = (): PaneState => ({
  panes: {},
  groups: {},
  closedStack: [],
  tombstones: {},
  focusedPaneId: null,
  groupOrder: [],
  spaces: {},
  activeSpaceId: "space:default",
  lastSeq: 0,
  localSeq: 0,
  lastServerSeq: 0,
});

const open = (s: PaneState, id: string, type: Pane["type"] = "project") =>
  paneReducer(s, { type: "OPEN_PANE", payload: { id, type, groupId: "group:default" } });

const close = (s: PaneState, id: string) => {
  const idx = s.groups["group:default"]?.paneIds.indexOf(id) ?? 0;
  paneReducer(s, { type: "CLOSE_PANE", payload: { id, groupId: "group:default", groupIndex: idx } });
};

let serverSeq = 0;
const hydrate = (to: PaneState, snap: object) => {
  serverSeq += 1;
  paneReducer(to, {
    type: "HYDRATE_FROM_SNAPSHOT",
    payload: { snapshot: { ...snap, server_seq: serverSeq, seq: serverSeq } },
  });
};
const wire = (s: PaneState) => overTheWire(selectSyncableSnapshot(s));

describe("hydrate union owes the server a push", () => {
  test("a local-only project kept by the union wakes the PUT", () => {
    serverSeq = 0;
    const desktop = blank();
    const phone = blank();
    open(phone, "project:shared");
    hydrate(desktop, wire(phone));
    open(desktop, "project:trading-lab");
    // The phone's stale snapshot (no trading-lab) overwrote the server row.
    const before = desktop.localSeq;
    hydrate(desktop, wire(phone));
    expect(desktop.panes["project:trading-lab"]).toBeDefined();
    expect(desktop.localSeq).toBeGreaterThan(before);
  });

  test("an incoming pane stripped by a local tombstone wakes the PUT", () => {
    serverSeq = 0;
    const desktop = blank();
    const phone = blank();
    open(phone, "project:q4eval");
    hydrate(desktop, wire(phone));
    close(desktop, "project:q4eval");
    const before = desktop.localSeq;
    // The server still lists q4eval (the close never landed there).
    hydrate(desktop, wire(phone));
    expect(desktop.panes["project:q4eval"]).toBeUndefined();
    expect(desktop.localSeq).toBeGreaterThan(before);
  });

  test("a hydrate that adds nothing local does not wake the PUT", () => {
    serverSeq = 0;
    const desktop = blank();
    const phone = blank();
    open(phone, "project:a");
    open(phone, "project:b");
    hydrate(desktop, wire(phone));
    const before = desktop.localSeq;
    hydrate(desktop, wire(phone));
    expect(desktop.localSeq).toBe(before);
  });

  test("after the reconcile push, both clients converge and stop pushing", () => {
    serverSeq = 0;
    const desktop = blank();
    const phone = blank();
    open(phone, "project:shared");
    open(phone, "project:q4eval");
    hydrate(desktop, wire(phone));
    open(desktop, "project:trading-lab");
    close(desktop, "project:q4eval");
    hydrate(desktop, wire(phone)); // stale peer write lands
    hydrate(phone, wire(desktop)); // desktop's reconcile push
    const ids = (s: PaneState) => Object.keys(s.panes).sort();
    expect(ids(phone)).toEqual(ids(desktop));
    const before = phone.localSeq;
    hydrate(phone, wire(desktop));
    expect(phone.localSeq).toBe(before);
  });
});

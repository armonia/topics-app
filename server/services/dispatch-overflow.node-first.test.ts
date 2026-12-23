/**
 * @covers MACHINE-33
 * Overflow order: a free node before the cloud; the cloud only for cloud-only cards or when no node has room.
 */
import { capabilityWaitReason, localCapabilities, missingCapabilities } from "./machine-capabilities";
import { describe, expect, it } from "bun:test";
import { effectiveRequires, machineFitsRequires, needsMacBridge, pickOverflowMachine, type OverflowChoice, type OverflowMachine } from "./dispatch-overflow";

const node: OverflowMachine = { id: "node-1", name: "node-1", kind: "node", online: true, slots: 50 };
const cloud: OverflowMachine = { id: "cloud", name: "cloud", kind: "cloud", online: true, slots: 8 };
const opts: OverflowChoice = { cloudCredit: true, githubOrigin: true, model: null, load: () => 0 };

describe("MACHINE-33 node before cloud", () => {
  it("free node and free cloud: the node", () => {
    expect(pickOverflowMachine([cloud, node], opts)?.id).toBe("node-1");
  });

  it("node full: the cloud", () => {
    expect(pickOverflowMachine([cloud, node], { ...opts, load: (id) => (id === "node-1" ? 50 : 0) })?.id).toBe("cloud");
  });

  it("node offline: the cloud", () => {
    expect(pickOverflowMachine([cloud, { ...node, online: false }], opts)?.id).toBe("cloud");
  });

  it("a cloud-only card (visual proof) goes to the cloud even with a free node", () => {
    const card = { text: "Fix header", description: "allega screenshot come prova visiva" };
    const cloudOnly = needsMacBridge(card);
    expect(cloudOnly).toBe(true);
    // Same narrowing as overflowCardToFreeSeat: a cloud-only card sees only the cloud.
    const candidates = [node, cloud].filter((m) => !cloudOnly || m.kind === "cloud");
    expect(pickOverflowMachine(candidates, opts)?.id).toBe("cloud");
  });

  it("a before/after at given widths is a visual proof: never to a node without a browser", () => {
    const card = { text: "Header spacing", description: "Acceptance: prima/dopo a 375 e 1440" };
    expect(needsMacBridge(card)).toBe(true);
    expect(needsMacBridge({ text: "Header", description: "show before / after at 375" })).toBe(true);
    expect(needsMacBridge({ text: "Refactor", description: "rename a helper" })).toBe(false);
  });

  it("a before/after of numbers is not a visual proof", () => {
    for (const bar of ["misura prima/dopo", "tempo prima e dopo la cura", "report the timing before/after"]) {
      expect(effectiveRequires({ text: "Speed up boot", bar, requires: [] })).toEqual([]);
      expect(needsMacBridge({ text: "Speed up boot", bar })).toBe(false);
    }
  });

  it("a before/after next to an image word is a visual proof, on either side", () => {
    for (const bar of ["schermate prima/dopo", "prima e dopo, con foto", "before/after screenshots", "visual before and after", "immagini del prima e dopo"]) {
      expect(needsMacBridge({ text: "Header", bar })).toBe(true);
    }
  });

  it("side by sides, captures and videos are pictures too; a timing measure is not", () => {
    const pictures = ["affianca prima e dopo", "prima/dopo affiancate", "catture prima/dopo", "cattura prima e dopo", "video prima e dopo",
      "confronto visivo prima/dopo", "prova prima e dopo, visiva", "side by side before and after", "before/after video", "before and after captures"];
    for (const bar of pictures) expect(needsMacBridge({ text: "Header", bar })).toBe(true);
    expect(needsMacBridge({ text: "Speed up boot", bar: "misura prima/dopo" })).toBe(false);
  });

  it("a declared list without tool:browser does not hide a visual proof", () => {
    const description = "prima e dopo a 1440 e 375";
    expect(needsMacBridge({ text: "Chat", description, requires: [] })).toBe(true);
    expect(needsMacBridge({ text: "Chat", description, requires: ["os:linux"] })).toBe(true);
    expect(needsMacBridge({ text: "Chat", description, requires: ["tool:browser"] })).toBe(false);
    expect(needsMacBridge({ text: "Refactor", description: "rename", requires: [] })).toBe(false);
  });
});

// The real fleet: Hetzner (Linux, 50 seats) and the Windows PC (4 seats), in both store orders.
const hetzner: OverflowMachine = { id: "zz-hetzner", name: "Nodo cloud 1", kind: "node", online: true, slots: 50, capabilities: { os: "linux", tools: ["git"], secrets: [] } };
const pc: OverflowMachine = { id: "aa-pc", name: "PC Windows", kind: "node", online: true, slots: 4, capabilities: { os: "windows", tools: ["git"], secrets: [] } };

describe("MACHINE-33 order between nodes", () => {
  it("Hetzner free + PC free: Hetzner, whichever heartbeat came last", () => {
    expect(pickOverflowMachine([pc, hetzner, cloud], opts)?.id).toBe("zz-hetzner");
    expect(pickOverflowMachine([hetzner, pc, cloud], opts)?.id).toBe("zz-hetzner");
  });

  it("Linux first even when the PC has more free seats", () => {
    const busy = { ...opts, load: (id: string) => (id === "zz-hetzner" ? 49 : 0) };
    expect(pickOverflowMachine([pc, hetzner], busy)?.id).toBe("zz-hetzner");
  });

  it("Hetzner full or offline: the PC, then the cloud", () => {
    expect(pickOverflowMachine([pc, hetzner, cloud], { ...opts, load: (id) => (id === "zz-hetzner" ? 50 : 0) })?.id).toBe("aa-pc");
    expect(pickOverflowMachine([pc, { ...hetzner, online: false }, cloud], opts)?.id).toBe("aa-pc");
  });
});

describe("tool:ssh only where the machine declares it", () => {
  const which = (name: string) => `/usr/bin/${name}`;
  it("ssh on the PATH is not enough", () => {
    expect(localCapabilities({ platform: "win32", which, declared: undefined }).tools).not.toContain("ssh");
    expect(localCapabilities({ platform: "linux", which, declared: "ssh" }).tools).toContain("ssh");
  });

  it("card tool:ssh + PC without the declaration: not the PC", () => {
    const pcCaps = { ...pc, capabilities: localCapabilities({ platform: "win32", which, declared: undefined }) };
    const declared = { ...hetzner, capabilities: localCapabilities({ platform: "linux", which, declared: "ssh" }) };
    const fits = [pcCaps, declared].filter((m) => machineFitsRequires(m, ["tool:ssh"]));
    expect(fits.map((m) => m.id)).toEqual(["zz-hetzner"]);
    expect([pcCaps].filter((m) => machineFitsRequires(m, ["tool:ssh"]))).toEqual([]);
  });

  it("card tool:ssh, free Mac, no node declares: the Mac may start it", () => {
    const mac = localCapabilities({ platform: "darwin", which, declared: undefined });
    expect(missingCapabilities(mac, ["tool:ssh"])).toEqual([]);
    expect([pc, hetzner].filter((m) => machineFitsRequires(m, ["tool:ssh"]))).toEqual([]);
  });

  it("a Mac without ssh on the PATH still waits, with a readable reason", () => {
    const mac = localCapabilities({ platform: "darwin", which: (n) => (n === "ssh" ? null : `/usr/bin/${n}`), declared: undefined });
    const missing = missingCapabilities(mac, ["tool:ssh"]);
    expect(missing).toEqual(["tool:ssh"]);
    expect(capabilityWaitReason(missing, null)).toContain("ssh");
  });
});

describe("MACHINE-33 cloud first with a weekly verdict ok", () => {
  const first = { ...opts, cloudFirst: true };
  it("free node and free cloud: the cloud", () => {
    expect(pickOverflowMachine([node, cloud], first)?.id).toBe("cloud");
  });
  it("cloud full: the node", () => {
    expect(pickOverflowMachine([node, cloud], { ...first, load: (id) => (id === "cloud" ? 8 : 0) })?.id).toBe("node-1");
  });
  it("cloud without credit or with a non-Claude model: the node", () => {
    expect(pickOverflowMachine([node, cloud], { ...first, cloudCredit: false })?.id).toBe("node-1");
    expect(pickOverflowMachine([{ ...node, runtimes: ["codex"] }, cloud], { ...first, model: "codex:gpt-5" })?.id).toBe("node-1");
  });
});

describe("a visual proof asked in the bar needs a browser", () => {
  it("adds tool:browser to an empty declared list and to an undeclared card", () => {
    expect(effectiveRequires({ requires: [], bar: "Prima/dopo a 375 e 1440" })).toEqual(["tool:browser"]);
    expect(effectiveRequires({ text: "x", bar: "foto prima e dopo" })).toEqual(["tool:browser"]);
    expect(effectiveRequires({ requires: ["tool:browser"], bar: "prima/dopo" })).toEqual(["tool:browser"]);
    expect(effectiveRequires({ requires: [], text: "nothing" })).toEqual([]);
  });
});

describe("bar-only visual proof keeps an undeclared card off paired nodes", () => {
  it("needsMacBridge reads the bar", () => {
    expect(needsMacBridge({ text: "x", bar: "prima/dopo a 375 e 1440" })).toBe(true);
    expect(needsMacBridge({ text: "x", bar: "ok" })).toBe(false);
  });
});

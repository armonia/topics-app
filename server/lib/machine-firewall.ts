/**
 * The Linux firewall, read from the text of `ufw status`, `iptables -S`,
 * `ip6tables -S` and `nft list ruleset`: is each IP family filtered, by which
 * firewall, and which listening ports still get through. Pure functions on
 * recorded output (`machine-security.test.ts`); the probe that runs the commands
 * lives in `machine-security.ts`.
 */

type Family = "ip" | "ip6";
/** Inclusive port ranges. */
type PortRanges = Array<[number, number]>;

/**
 * A rule of `iptables -S` (words after `-A <chain>`): its target, whether it is
 * a goto, and whether it matches every inbound TCP packet. Only "-p tcp" leaves
 * the match open: any other condition narrows it, an input interface included,
 * since the probe cannot tell the public interface from a VPN or private one.
 */
function iptablesRule(words: string[]): { target: string; goto: boolean; everyPacket: boolean } | null {
  const jump = words.findIndex((w) => w === "-j" || w === "-g");
  if (jump < 0 || jump + 1 >= words.length) return null;
  const conditions = words.slice(0, jump).join(" ");
  return { target: words[jump + 1], goto: words[jump] === "-g", everyPacket: conditions === "" || conditions === "-p tcp" };
}

/**
 * Whether `iptables -S` (or `ip6tables -S`) drops inbound traffic: the INPUT
 * policy is DROP, or a DROP/REJECT matching every inbound TCP packet is reached
 * from INPUT through jumps, before an ACCEPT or RETURN that would let the packet
 * through. Chains reached only from OUTPUT or FORWARD guard other traffic and
 * do not count.
 */
export function iptablesBlocksInput(text: string): boolean {
  const chains = new Map<string, string[][]>();
  let policy = "ACCEPT";
  for (const line of text.split("\n")) {
    // A comment changes no match and may hold spaces (or "-j"): it goes before the line is split into words.
    const words = line.replace(/\s-m comment --comment (?:"(?:[^"\\]|\\.)*"|\S+)/g, "").trim().split(/\s+/);
    if (words[0] === "-P" && words[1] === "INPUT" && words[2]) policy = words[2];
    else if (words[0] === "-A" && words[1]) {
      const rules = chains.get(words[1]);
      if (rules) rules.push(words.slice(2));
      else chains.set(words[1], [words.slice(2)]);
    }
  }
  const seen = new Set<string>();
  // null = the packet falls through back to the caller.
  const verdict = (chain: string): "block" | "accept" | null => {
    if (seen.has(chain)) return null;
    seen.add(chain);
    for (const words of chains.get(chain) ?? []) {
      const rule = iptablesRule(words);
      if (!rule?.everyPacket) continue;
      if (rule.target === "DROP" || rule.target === "REJECT") return "block";
      if (rule.target === "ACCEPT") return "accept";
      if (rule.target === "RETURN") return null;
      const inner = chains.has(rule.target) ? verdict(rule.target) : null;
      // A goto does not come back: falling out of its target leaves this chain as well.
      if (inner || rule.goto) return inner;
    }
    return null;
  };
  const v = verdict("INPUT");
  return v === "block" || (v === null && (policy === "DROP" || policy === "REJECT"));
}

/**
 * Whether `nft list ruleset` drops inbound traffic of one address family: a
 * chain on the input hook, in a table of that family or of `inet` (both), with
 * policy drop, or with a bare drop/reject rule (a counter in front is allowed)
 * before any bare accept. Jumps are not followed: the rules written by
 * iptables-nft are read by `iptablesBlocksInput`.
 */
export function nftBlocksInput(text: string, family: "ip" | "ip6"): boolean {
  // The ruleset lists its tables one after the other, each header at the start of a line.
  for (const table of text.split(/^table\s+/m).slice(1)) {
    const kind = table.split(/\s/, 1)[0];
    if (kind !== family && kind !== "inet") continue;
    for (const m of table.matchAll(/chain\s+\S+\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
      const lines = m[1].split("\n").map((l) => l.trim()).filter(Boolean);
      if (!lines.some((l) => /\bhook\s+input\b/.test(l))) continue;
      if (lines.some((l) => /\bpolicy\s+drop\b/.test(l))) return true;
      for (const l of lines) {
        const bare = /^(?:counter(?:\s+packets\s+\d+\s+bytes\s+\d+)?\s+)?(accept|drop|reject)(?:\s+with\s.*)?$/.exec(l)?.[1];
        if (bare === "accept") break;
        if (bare) return true;
      }
    }
  }
  return false;
}

function inRanges(ranges: PortRanges, port: number): boolean {
  return ranges.some(([from, to]) => port >= from && port <= to);
}

/** `22`, `8000:8010`, `8000-8010`, or a list of them, as inclusive ranges. */
function parsePortList(text: string): PortRanges {
  const out: PortRanges = [];
  for (const item of text.split(/[,\s]+/)) {
    const m = /^(\d+)(?:[:-](\d+))?$/.exec(item);
    if (m) out.push([Number(m[1]), Number(m[2] ?? m[1])]);
  }
  return out;
}

/**
 * The ports an `iptables -S` ruleset lets in from anywhere: ACCEPT or RETURN
 * rules with a TCP destination port, in INPUT or the chains it jumps to. A rule
 * restricted to a source address or set is not "open to the network" and does
 * not count; an interface condition does (the probe cannot tell the public
 * interface from a private one).
 */
function iptablesAcceptedPorts(text: string): PortRanges {
  const chains = new Map<string, string[]>();
  for (const line of text.split("\n")) {
    const m = /^-A (\S+) (.*)$/.exec(line.replace(/\s-m comment --comment (?:"(?:[^"\\]|\\.)*"|\S+)/g, "").trim());
    if (!m) continue;
    const rules = chains.get(m[1]);
    if (rules) rules.push(m[2]); else chains.set(m[1], [m[2]]);
  }
  const out: PortRanges = [];
  const seen = new Set<string>();
  const walk = (chain: string) => {
    if (seen.has(chain)) return;
    seen.add(chain);
    for (const rule of chains.get(chain) ?? []) {
      const jump = /(?:^|\s)-[jg] (\S+)\s*$/.exec(rule);
      if (!jump) continue;
      const conditions = rule.slice(0, jump.index);
      const target = jump[1];
      if (chains.has(target)) { walk(target); continue; }
      if (target !== "ACCEPT" && target !== "RETURN") continue;
      if (/(?:^|\s)(?:-s|!|--src-range|-m set|-m iprange|-m geoip)(?:\s|$)/.test(conditions)) continue;
      if (/(?:^|\s)-p (?!tcp\b)/.test(conditions)) continue;
      const ports = /--dports?\s+(\S+)/.exec(conditions)?.[1];
      if (ports) out.push(...parsePortList(ports));
    }
  };
  walk("INPUT");
  return out;
}

/** The ports the input-hook chains of an `nft list ruleset` accept from anywhere (`tcp dport { 22, 80 } accept`). */
function nftAcceptedPorts(text: string, family: Family): PortRanges {
  const out: PortRanges = [];
  for (const table of text.split(/^table\s+/m).slice(1)) {
    const kind = table.split(/\s/, 1)[0];
    if (kind !== family && kind !== "inet") continue;
    for (const m of table.matchAll(/chain\s+\S+\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g)) {
      if (!/\bhook\s+input\b/.test(m[1])) continue;
      for (const raw of m[1].split("\n")) {
        const line = raw.trim();
        if (!/\baccept\b/.test(line) || /\bsaddr\b|@/.test(line) || /\budp\b/.test(line)) continue;
        const ports = /\bdport\s+(?:\{([^}]*)\}|(\S+))/.exec(line);
        if (ports) out.push(...parsePortList(ports[1] ?? ports[2]));
      }
    }
  }
  return out;
}

/** Ports of the common application profiles (`/etc/ufw/applications.d`), as `ufw status` lists them by name. */
const UFW_PROFILE_PORTS: Record<string, string> = {
  openssh: "22", "nginx http": "80", "nginx https": "443", "nginx full": "80,443",
  "apache": "80", "apache secure": "443", "apache full": "80,443",
  postfix: "25", "postfix smtps": "465", "postfix submission": "587",
  "dovecot imap": "143", "dovecot secure imap": "993", "dovecot pop3": "110", "dovecot secure pop3": "995",
};

/**
 * `ufw status` while active: the ports allowed from anywhere, per family (the `(v6)` rows are IPv6).
 * A profile row (`Nginx Full  ALLOW  Anywhere`) is expanded by name; an unknown profile counts as every port,
 * since hiding what it opens would be worse than over-reporting.
 */
function ufwAcceptedPorts(text: string, family: Family): PortRanges {
  const out: PortRanges = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(.+?)(\s+\(v6\))?\s+ALLOW(?:\s+IN)?\s+Anywhere/i.exec(line.trim());
    if (!m || (m[2] !== undefined) !== (family === "ip6")) continue;
    const target = /^(\d+(?::\d+)?)(?:\/(tcp|udp))?$/i.exec(m[1]);
    if (target) {
      if (target[2]?.toLowerCase() !== "udp") out.push(...parsePortList(target[1]));
      continue;
    }
    const profile = UFW_PROFILE_PORTS[m[1].trim().toLowerCase()];
    if (profile) out.push(...parsePortList(profile)); else out.push([1, 65535]);
  }
  return out;
}

/** What the commands answered, `null` for one that could not be read (missing, no permission, timeout). */
interface FirewallInputs {
  ufw: string | null;
  iptables4: string | null;
  iptables6: string | null;
  nft: string | null;
}

/** A filtered family: who filters it and the ports that still get through. */
interface FamilyGuard {
  by: string[];
  accepted: PortRanges;
}

/** `null` = nothing filters this family. */
function familyGuard(family: Family, input: FirewallInputs): FamilyGuard | null {
  if (input.ufw !== null && /Status:\s*active/i.test(input.ufw)) return { by: ["ufw"], accepted: ufwAcceptedPorts(input.ufw, family) };
  const iptables = family === "ip" ? input.iptables4 : input.iptables6;
  const by: string[] = [];
  const accepted: PortRanges = [];
  if (iptables !== null && iptablesBlocksInput(iptables)) { by.push("iptables"); accepted.push(...iptablesAcceptedPorts(iptables)); }
  if (input.nft !== null && nftBlocksInput(input.nft, family)) { by.push("nft"); accepted.push(...nftAcceptedPorts(input.nft, family)); }
  return by.length ? { by, accepted } : null;
}

export interface ListenSocket {
  port: number;
  /** Reachable over IPv4 / IPv6 (a star host `*` is both), loopback excluded. */
  v4: boolean;
  v6: boolean;
}

/** `ss -ltn` or `ss -tuln` rows: the TCP sockets listening on a non-loopback address, with the family they answer on. */
export function parseListenSockets(text: string): ListenSocket[] {
  const byPort = new Map<number, ListenSocket>();
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    // With -u the first column is the protocol: a UDP row is not a TCP service.
    if (cols[0] === "udp") continue;
    const at = cols[0] === "tcp" ? 1 : 0;
    if (cols[at] !== "LISTEN" || cols.length < at + 4) continue;
    const m = /^(.*):(\d+)$/.exec(cols[at + 3]);
    if (!m) continue;
    const host = m[1].replace(/%[^:\]]*$/, "").replace(/^\[|\]$/g, "");
    if (/^127\./.test(host) || host === "::1" || /^::ffff:127\./i.test(host) || /^fe80:/i.test(host)) continue;
    const anyHost = host === "*";
    const v6 = anyHost || host.includes(":");
    const v4 = anyHost || !host.includes(":");
    const known = byPort.get(Number(m[2]));
    if (known) { known.v4 ||= v4; known.v6 ||= v6; } else byPort.set(Number(m[2]), { port: Number(m[2]), v4, v6 });
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/** Whether `ip -6 addr` lists a globally routable address (not link-local, not the private `fc00::/7`). */
export function hasGlobalIpv6(text: string): boolean {
  return text.split("\n").some((line) => {
    const m = /^\s*inet6\s+([0-9a-f:]+)\/\d+\s.*\bscope global\b/i.exec(line);
    return !!m && !/^f[cd]/i.test(m[1]) && !/\btentative\b|\bdeprecated\b/.test(line);
  });
}

export interface FirewallVerdict {
  /** On when every family that can be reached is filtered. */
  on: boolean;
  /** The firewalls found: `ufw`, `iptables`, `nft`; empty when none filters. */
  by: string[];
  /** A global IPv6 address with no filter on IPv6. */
  ipv6Open: boolean;
  /** Ports reachable from the network (the SSH port included), per family. */
  open4: number[];
  open6: number[];
}

/**
 * Combines the family guards with what listens. `globalV6` is `null` when the
 * addresses could not be read: IPv6 then counts as reachable.
 */
export function assessFirewall(input: FirewallInputs, sockets: ListenSocket[] | null, globalV6: boolean | null): FirewallVerdict {
  const g4 = familyGuard("ip", input);
  const g6 = familyGuard("ip6", input);
  const v6Reachable = globalV6 !== false;
  // No readable IPv6 rule set (not root): "unfiltered" would be a guess, so the warning stays off.
  const v6Readable = input.iptables6 !== null || input.nft !== null;
  const reach = (guard: FamilyGuard | null, port: number) => guard === null || inRanges(guard.accepted, port);
  const open4 = (sockets ?? []).filter((s) => s.v4 && reach(g4, s.port)).map((s) => s.port);
  const open6 = v6Reachable ? (sockets ?? []).filter((s) => s.v6 && reach(g6, s.port)).map((s) => s.port) : [];
  const by = [...new Set([...(g4?.by ?? []), ...(g6?.by ?? [])])];
  return { on: g4 !== null && (g6 !== null || !v6Reachable), by, ipv6Open: globalV6 === true && g6 === null && v6Readable, open4, open6 };
}

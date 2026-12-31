/**
 * The Mac bridge's wiring (`services/mac-bridge.ts`): one object the cloud node
 * and the dispatcher share. Built only while `TOPICS_MAC_BRIDGE=1`; otherwise
 * `undefined`, and every caller behaves exactly as before.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CreateRunBody } from "../services/node-client";
import type { CloudBridge } from "../providers/claude-cloud/node";
import {
  auditNote,
  bridgeConfig,
  bridgeCovers,
  bridgeInstructions,
  buildPack,
  createBridgeActions,
  issueCardToken,
  type AuditLine,
  type BridgeConfig,
  REPO_READ_DIRS,
} from "../services/mac-bridge";
import { connectRelay, createRelayReader, relaySwitches } from "../services/mac-bridge-relay";
import { quietSkip } from "../../scripts/lib/db/quiet-mode";

export interface MacBridgeWiring {
  cloud: CloudBridge;
  /** The general switch of option B: closes the relay channel and refuses every later read. */
  stopRelay: () => void;
  covers: (task: { text?: string | null; description?: string | null; bar?: string | null }, roots: readonly string[]) => boolean;
}

export function createMacBridgeWiring(opts: {
  stateDir: string;
  repoPathOfTask: (taskId: string) => string | null;
  env?: Record<string, string | undefined>;
  cfg?: BridgeConfig;
  now?: () => number;
  shoot?: Parameters<typeof createBridgeActions>[0]["shoot"];
  /** The card's board status: a relay key dies as soon as it is not in_progress. */
  cardStatus?: (taskId: string) => string | null;
  /** One line in the card's thread (the relay's reads and refusals). */
  threadNote?: (taskId: string, content: string) => void;
}): MacBridgeWiring | undefined {
  const cfg = opts.cfg ?? bridgeConfig({ env: opts.env });
  // Quiet mode turns the bridge off too: it would connect out to its relay.
  if (!cfg.enabled || quietSkip("Mac bridge relay")) return undefined;
  const now = opts.now ?? Date.now;
  const outDir = join(opts.stateDir, "mac-bridge");
  mkdirSync(outDir, { recursive: true });
  /** Cards with a live cloud run: a token outlives nothing else. */
  const live = new Set<string>();
  /** Audit lines of the actions, picked up by the node with the action's own outcome. */
  const actions = createBridgeActions({
    cfg,
    outDir,
    now,
    shoot: opts.shoot,
    isLive: (id) => live.has(id),
    audit: (a: AuditLine) => console.info(`[mac-bridge] ${a.cardId} ${a.action} ${a.target} ${a.bytes}${a.reason ? ` (${a.reason})` : ""}`),
  });
  const rootsOf = (taskId: string) => {
    const r = opts.repoPathOfTask(taskId);
    return r ? REPO_READ_DIRS.map((d) => join(r, d)) : [];
  };
  // OPTION B, live reads through the relay: off unless its own switches are on too.
  const sw = relaySwitches(opts.env ?? process.env);
  const relayBase = sw.on ? sw.url!.replace(/^ws/, "http").replace(/\/mac\/?$/, "") : null;
  const reader = sw.on ? createRelayReader({
    cfg,
    now,
    rootsOf,
    cardInProgress: (id) => live.has(id) && (opts.cardStatus?.(id) ?? null) === "in_progress",
    audit: (a) => opts.threadNote?.(a.cardId, auditNote(a)),
  }) : null;
  const relay = reader ? connectRelay({ url: sw.url!, secret: sw.secret!, reader, log: (m) => console.info(`[mac-bridge] ${m}`) }) : null;
  const relaySection = (taskId: string) => reader && relayBase ? [
    "## Mac bridge, live reads",
    `While you work you can read an allowlisted file of the Mac (read only) through MCP at ${relayBase}/mcp, tool \`read_file\`:`,
    `curl -s ${relayBase}/mcp -H 'authorization: Bearer ${reader.issueKey(taskId)}' -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":{"path":"~/bin/example"}}}'`,
    "The key works for this card only, at most 2 hours, and stops when the card leaves in progress.",
  ].join("\n") : "";
  return {
    stopRelay: () => relay?.stop(),
    covers: (task, roots) => bridgeCovers(cfg, task, roots),
    cloud: {
      launch(body: CreateRunBody) {
        live.add(body.originTaskId);
        const notes: string[] = [];
        const pack = buildPack(cfg, { id: body.originTaskId, text: body.text, description: body.description }, (a) => notes.push(auditNote(a)), rootsOf(body.originTaskId));
        const token = issueCardToken(cfg, body.originTaskId, now());
        return { section: [pack, bridgeInstructions(token), relaySection(body.originTaskId)].filter(Boolean).join("\n\n"), notes };
      },
      act: (taskId, req) => actions.handle(taskId, req),
      ownsMedia: (p) => actions.ownsMedia(p),
      end: (taskId) => { live.delete(taskId); reader?.endRun(taskId); },
    },
  };
}

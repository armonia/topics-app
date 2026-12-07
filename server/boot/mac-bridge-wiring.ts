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
} from "../services/mac-bridge";

export interface MacBridgeWiring {
  cloud: CloudBridge;
  covers: (task: { text?: string | null; description?: string | null }, roots: readonly string[]) => boolean;
}

export function createMacBridgeWiring(opts: {
  stateDir: string;
  repoPathOfTask: (taskId: string) => string | null;
  env?: Record<string, string | undefined>;
  cfg?: BridgeConfig;
  now?: () => number;
  shoot?: Parameters<typeof createBridgeActions>[0]["shoot"];
}): MacBridgeWiring | undefined {
  const cfg = opts.cfg ?? bridgeConfig({ env: opts.env });
  if (!cfg.enabled) return undefined;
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
    return r ? [r] : [];
  };
  return {
    covers: (task, roots) => bridgeCovers(cfg, task, roots),
    cloud: {
      launch(body: CreateRunBody) {
        live.add(body.originTaskId);
        const notes: string[] = [];
        const pack = buildPack(cfg, { id: body.originTaskId, text: body.text, description: body.description }, (a) => notes.push(auditNote(a)), rootsOf(body.originTaskId));
        const token = issueCardToken(cfg, body.originTaskId, now());
        return { section: [pack, bridgeInstructions(token)].filter(Boolean).join("\n\n"), notes };
      },
      act: (taskId, req) => actions.handle(taskId, req),
      ownsMedia: (p) => actions.ownsMedia(p),
      end: (taskId) => { live.delete(taskId); },
    },
  };
}

/** `disk_usage`: what takes the disk space, read from the last saved measure. Nothing is measured or removed. */
import type { DiskFolder, DiskMap, DiskPeer } from "../../shared/disk-map";
import { httpJson, type ParsedArgs } from "./topics-http";

interface DiskResp {
  map?: DiskMap;
  peers?: DiskPeer[];
  entries?: Array<{ id: string; label: string; bytes: number | null; command: string | null; effect: string; measuredAt: string | null }>;
}

export const DISK_TOOLS = [
  {
    name: "disk_usage",
    description:
      "What takes the disk space of this computer and of the paired ones: free space, size per use and folder, what is not measured, what grew in the last day and which project, card or chat wrote it, and what can be freed. Reads the last saved measure: use it before running du or any scan of your own. Changes nothing.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
const FOLDERS_PER_USE = 4;

function folderLine(f: DiskFolder, indent: string): string {
  const size = f.bytes === null ? "not readable" : `${gb(f.bytes)}, removing frees ${gb(f.reclaimBytes ?? 0)}`;
  return `${indent}${f.path}: ${size}${f.unreadable > 0 && f.bytes !== null ? " (partly unreadable: at least this much)" : ""}`;
}

/** The first of a list, and what is left out of it said by number and weight. */
function firstOf(folders: DiskFolder[], rest: DiskFolder["rest"], indent: string, more: (folder: DiskFolder) => string[] = () => []): string[] {
  const lines = folders.slice(0, FOLDERS_PER_USE).flatMap((f) => [folderLine(f, indent), ...more(f)]);
  const hidden = folders.slice(FOLDERS_PER_USE);
  const count = hidden.length + (rest?.count ?? 0);
  if (count > 0) lines.push(`${indent}and ${count} more: ${gb(hidden.reduce((sum, f) => sum + (f.bytes ?? 0), 0) + (rest?.bytes ?? 0))}`);
  return lines;
}

function machineText(name: string, map: DiskMap): string {
  const lines = [`## ${name}`, map.measuredAt ? `measured ${map.measuredAt}` : "no complete measure yet", ...(map.scanner ? [] : ["this machine has no scanner: folders are not measured"])];
  for (const v of map.volumes) {
    lines.push(`disk ${v.mount}: ${gb(v.freeBytes)} free of ${gb(v.totalBytes)}, ${gb(v.usedBytes)} used, ${gb(v.unmeasuredBytes)} not measured`);
    if (v.overcountBytes > 0) lines.push(`  the folders add up to ${gb(v.overcountBytes)} more than is used: shared data was counted twice`);
    if (v.grownBytes !== null) lines.push(`  change in ${v.sinceHours} h: ${gb(v.grownBytes)}, of which ${gb(v.unmeasuredGrownBytes ?? 0)} in no measured folder`);
    for (const use of v.uses) {
      lines.push(`  ${use.use}: ${use.bytes === null ? "not readable" : `${gb(use.bytes)}${use.partial ? " at least" : ""}`}`);
      lines.push(...firstOf(use.folders, undefined, "    ", (folder) => firstOf(folder.children, folder.rest, "      ")));
    }
  }
  if (map.growth.length > 0) {
    lines.push("grew:");
    for (const g of map.growth) {
      const who = [g.writer?.project && `project ${g.writer.project}`, g.writer?.card && `card ${g.writer.card.id.slice(0, 8)} "${g.writer.card.title}"`, g.writer?.chat && `chat "${g.writer.chat.name}"`].filter(Boolean).join(", ");
      lines.push(`  ${g.path}: +${gb(g.bytes)} in ${g.sinceHours} h${who ? ` (${who})` : ""}`);
    }
  }
  return lines.join("\n");
}

export async function callDiskUsage(args: ParsedArgs, _toolArgs: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<string> {
  const body = await httpJson<DiskResp>(args, "GET", "/api/disk-space", undefined, fetchImpl);
  if (!body?.map) return "This Topics server keeps no disk map.";
  const parts = [machineText("this computer", body.map)];
  const removable = (body.entries ?? []).filter((e) => e.command && (e.bytes ?? 0) > 0);
  if (removable.length > 0) {
    parts.push(["can be freed by the person in Settings, Disk space:", ...removable.map((e) => `  ${e.label}: ${gb(e.bytes!)} (${e.effect})`)].join("\n"));
  }
  for (const peer of body.peers ?? []) {
    parts.push(peer.map ? machineText(`${peer.name} (${peer.state}, received ${peer.fetchedAt})`, peer.map) : `## ${peer.name}\nno map: ${peer.state}`);
  }
  return parts.join("\n\n");
}

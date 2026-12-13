#!/usr/bin/env bun
/**
 * perdite: what the lifecycle has lost, read from a Topics database.
 *
 *   bun scripts/perdite.ts --db data/topics.db [--min 10] [--breakers <file>] [--local <machine id>]
 *
 * Without `--breakers`, the file is the server's own: `node-breakers.json` in
 * the state root, the folder that holds `data/` (`server/boot/dispatcher.ts`).
 *
 * One line per count (`server/lib/lifecycle-losses.ts`, the same function the
 * bar `scripts/prova-ciclo-di-vita` uses), the ids under any count above zero, allow-italian: script name
 * and exit 1 when the total is above zero. The database is opened read-only:
 * this is safe to point at the live file.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { countLosses, type LossCount } from "../server/lib/lifecycle-losses";
import { runtimeStatePath } from "../server/lib/runtime-state";
import { NODE_BREAKERS_FILE } from "../server/services/wake-breaker";

/** The breakers file next to the database's state root, or undefined when the layout is not `<root>/data/<db>`. */
function defaultBreakers(db: string): string | undefined {
  const dataDir = dirname(resolve(db));
  if (basename(dataDir) !== "data") return undefined;
  const root = dirname(dataDir);
  return [runtimeStatePath(root, NODE_BREAKERS_FILE), join(root, NODE_BREAKERS_FILE)].find((file) => existsSync(file));
}

interface Args { db: string; min: number; breakers?: string; local?: string }

function parseArgs(argv: string[]): Args {
  const out: Partial<Args> = { min: 10 };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--db" && value) { out.db = value; i++; }
    else if (flag === "--min" && value) { out.min = Number(value); i++; }
    else if (flag === "--breakers" && value) { out.breakers = value; i++; }
    else if (flag === "--local" && value) { out.local = value; i++; }
    else throw new Error(`unknown or incomplete argument: ${flag}`);
  }
  if (!out.db) throw new Error("usage: bun scripts/perdite.ts --db <file> [--min N] [--breakers <file>] [--local <machine id>]");
  if (!Number.isFinite(out.min) || out.min! < 0) throw new Error("--min wants a number of minutes");
  return out as Args;
}

function main(): number {
  let args: Args;
  try { args = parseArgs(process.argv.slice(2)); } catch (err) {
    console.error((err as Error).message);
    return 2;
  }
  const db = new Database(args.db, { readonly: true });
  try {
    // This machine's row is the one named like the host (`machine-store.ts`).
    const local = args.local
      ?? (db.query("SELECT id FROM machines WHERE hostname = ?").get(hostname()) as { id: string } | null)?.id
      ?? null;
    const losses = countLosses(db, Date.now(), { staleMin: args.min, localMachineId: local, breakersFile: args.breakers ?? defaultBreakers(args.db) });
    const rows: Array<[string, LossCount]> = [
      ["turni tagliati", losses.cutTurns],
      ["card ferme", losses.stuckCards],
      ["consegne in coda", losses.outbox],
      ["posti fermi", losses.idleSeats],
    ];
    for (const [label, c] of rows) {
      console.log(`${label.padEnd(18)} ${c.count}${c.count > 0 ? `  ${c.ids.slice(0, 20).join(" ")}${c.ids.length > 20 ? " ..." : ""}` : ""}`);
    }
    console.log(`${"totale".padEnd(18)} ${losses.total}`);
    return losses.total > 0 ? 1 : 0;
  } finally {
    db.close();
  }
}

process.exit(main());

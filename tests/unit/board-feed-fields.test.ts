/**
 * The board lists drop only fields that nobody reads off them
 * (`shared/board-feed.ts`), and the two strip functions drop nothing else.
 *
 * Readers are of three kinds: the client (`client/src`, both lists), the
 * messaging service (`services/channels`, the global feed: it finds the card a
 * Discord reply answers there) and scripts (in this repo, scanned; outside it,
 * pinned below by hand).
 * @covers FEEDCOST-01
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  FEED_OMITTED_TASK_FIELDS,
  PROJECT_LIST_OMITTED_TASK_FIELDS,
  toFeedTask,
  toProjectListTask,
} from "../../shared/board-feed";

const ROOT = join(import.meta.dir, "..", "..");
const CLIENT_SRC = join(ROOT, "client", "src");
const CHANNELS_SRC = join(ROOT, "services", "channels", "src");
/** Where `BoardTask` is declared: a property declaration there is not a read. */
const TYPE_FILE = join(CLIENT_SRC, "lib", "board.ts");

/**
 * Scripts of this repo that read a board list, and which one. A word match of an
 * omitted field anywhere in them counts as a read.
 */
const REPO_SCRIPT_READERS: Array<{ file: string; omitted: readonly string[] }> = [
  // Census of resumed turns: `dispatchAttempts` off the project list.
  { file: "scripts/board-cases.ts", omitted: PROJECT_LIST_OMITTED_TASK_FIELDS },
  { file: "scripts/watch-board-tasks.ts", omitted: PROJECT_LIST_OMITTED_TASK_FIELDS },
  // Reads the global feed, then every project list.
  { file: "tools/request-registry/registry.py", omitted: [...FEED_OMITTED_TASK_FIELDS, ...PROJECT_LIST_OMITTED_TASK_FIELDS] },
  { file: "tools/session-ledger/ledger.py", omitted: PROJECT_LIST_OMITTED_TASK_FIELDS },
];

/**
 * Fields that scripts living outside this repo read off a list, found by a
 * search of the operator's automation (2026-12-15). Nothing here can scan them,
 * so they are pinned: drop one of these and that script reads `undefined`.
 */
const EXTERNAL_FEED_READS = [
  // A recall script maps a card to the chat session that created it.
  "createdSource",
];
const EXTERNAL_PROJECT_LIST_READS = [
  // A watchdog says why a card waits in `todo`.
  "waitReason",
];

function sources(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      // The landing demo writes fake rows, it does not read the feed.
      if (entry.name !== "demo" && entry.name !== "__tests__") out.push(...sources(path, ext));
    } else if (ext.test(entry.name) && !/\.test\.(ts|tsx|js|jsx)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

/** `file:line field` for every word match of `fields` in `files`, declarations in TYPE_FILE aside. */
function wordReads(files: string[], fields: readonly string[]): string[] {
  const readers: string[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      for (const field of fields) {
        if (!new RegExp(`\\b${field}\\b`).test(line)) continue;
        const declaration = file === TYPE_FILE && new RegExp(`^\\s*(readonly\\s+)?${field}\\??:`).test(line);
        if (!declaration) readers.push(`${relative(ROOT, file)}:${i + 1} ${field}`);
      }
    });
  }
  return readers;
}

/**
 * The JSON keys the Rust service reads: `v["key"]` and `v.get("key")`, the two
 * ways serde_json values are indexed there. `file:line key` per read.
 */
function rustKeyReads(files: string[]): Array<{ at: string; key: string }> {
  const reads: Array<{ at: string; key: string }> = [];
  const pattern = /(?:\[|\.get\()"([A-Za-z][A-Za-z0-9]*)"[\])]/g;
  for (const file of files) {
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      for (const m of line.matchAll(pattern)) reads.push({ at: `${relative(ROOT, file)}:${i + 1}`, key: m[1]! });
    });
  }
  return reads;
}

describe("the fields the board lists drop", () => {
  test("no client source reads any of them", () => {
    const files = sources(CLIENT_SRC, /\.(ts|tsx|js|jsx)$/);
    expect(files.length).toBeGreaterThan(500);
    const fields = [...new Set([...FEED_OMITTED_TASK_FIELDS, ...PROJECT_LIST_OMITTED_TASK_FIELDS])];
    expect(wordReads(files, fields)).toEqual([]);
  });

  test("the messaging service reads none of the fields the global feed drops", () => {
    const reads = rustKeyReads(sources(CHANNELS_SRC, /\.rs$/));
    // The scan sees the feed reads it is there for (a card's id and board).
    expect(reads.map((r) => r.key)).toEqual(expect.arrayContaining(["id", "projectId"]));
    const omitted = new Set<string>(FEED_OMITTED_TASK_FIELDS);
    expect(reads.filter((r) => omitted.has(r.key)).map((r) => `${r.at} ${r.key}`)).toEqual([]);
  });

  test("scripts of this repo read none of the fields their list drops", () => {
    const readers = REPO_SCRIPT_READERS.flatMap(({ file, omitted }) => wordReads([join(ROOT, file)], omitted));
    expect(readers).toEqual([]);
  });

  test("fields read by scripts outside the repo stay on their list", () => {
    const feed = new Set<string>(FEED_OMITTED_TASK_FIELDS);
    const projectList = new Set<string>(PROJECT_LIST_OMITTED_TASK_FIELDS);
    expect(EXTERNAL_FEED_READS.filter((f) => feed.has(f))).toEqual([]);
    expect(EXTERNAL_PROJECT_LIST_READS.filter((f) => projectList.has(f))).toEqual([]);
  });

  test.each([
    ["toFeedTask", toFeedTask, FEED_OMITTED_TASK_FIELDS],
    ["toProjectListTask", toProjectListTask, PROJECT_LIST_OMITTED_TASK_FIELDS],
  ] as const)("%s drops exactly the listed keys and keeps the rest as they were", (_name, strip, omitted) => {
    const task: Record<string, unknown> = { id: "t1", status: "todo", blockedBy: { id: "b" }, labels: [] };
    for (const field of omitted) task[field] = `${field}-value`;
    const lean = strip(task) as Record<string, unknown>;
    expect(Object.keys(lean)).toEqual(["id", "status", "blockedBy", "labels"]);
    expect(lean.blockedBy).toBe(task.blockedBy);
    expect(lean.labels).toBe(task.labels);
    expect(Object.keys(task).length).toBe(4 + omitted.length);
  });
});

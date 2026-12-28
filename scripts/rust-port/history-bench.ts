#!/usr/bin/env bun
/**
 * How long `POST /api/history/<key>` takes on a database as big as a used one,
 * on Bun and on the Rust server, over the same files.
 *
 *   bun run scripts/rust-port/history-bench.ts seed <dir>
 *   bun run scripts/rust-port/history-bench.ts run <dir> '<name>=<command as JSON>' ...
 *
 * `seed` writes one chat of 3,700 messages, one of 1,300 and 5,000 small ones.
 * `run` starts each server on that folder, one at a time, and measures the two
 * requests the client sends to open a chat (`shared/history-paging.ts`): the
 * last page, then everything before it.
 *
 *   warm  50 calls in a row (10 for the second request) on a server that answered already
 *   cold  the first call of a server just started, 10 starts, with the database
 *         out of the system's file cache
 *
 * Every answer is kept in `<dir>/answers`, so that two servers, or two builds,
 * are compared byte by byte. It starts its own servers, never a live one.
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join, resolve } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { encodeCol } from "../../shared/message-blob";
import { HISTORY_FETCH_ALL, HISTORY_FIRST_PAGE } from "../../shared/history-paging";
import { startTarget, type Target } from "../../tests/contract/target";

const WARM = 50;
/** The rest of the thread is megabytes: fewer calls say the same. */
const WARM_REST = 10;
const COLD = 10;
const SMALL_CHATS = 5_000;
/** `bodyBytes` is the text of the steps; compressed as the server does it is about 10 MB and 3.5 MB on disk. */
const CHATS = [
  { key: "topic:bench-long", messages: 3_700, bodyBytes: 25_000_000, pictures: 140 },
  { key: "topic:bench-mid", messages: 1_300, bodyBytes: 8_800_000, pictures: 50 },
];

/** The same numbers at every run: two seeds are the same database. */
let state = 20_281_228;
const random = () => {
  state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
  return state / 0x7fffffff;
};
const WORDS = "the server reads row page chat turn file path error value list open close write state draft panel test build run branch card agent token frame scroll".split(" ");
const prose = (length: number) => {
  let text = "";
  while (text.length < length) text += `${random() < 0.25 ? Math.floor(random() * 1e9).toString(36) : WORDS[Math.floor(random() * WORDS.length)]} `;
  return text.slice(0, length);
};

function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const pixels = Buffer.alloc((width * 3 + 1) * height, 120);
  for (let y = 0; y < height; y++) pixels[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(pixels)), chunk("IEND", Buffer.alloc(0))]);
}

async function seed(dir: string): Promise<void> {
  const dataDir = join(dir, "data");
  mkdirSync(join(dataDir, "uploads"), { recursive: true });
  // The schema is the one Bun's own migrations write.
  await (await startTarget({ env: { DATA_DIR: dataDir } })).stop();
  const db = new Database(join(dataDir, "topics.db"));
  const at = (n: number) => new Date(Date.UTC(2026, 10, 1) + n * 60_000).toISOString();
  const topic = db.prepare("INSERT INTO topics (id, name, slug, session_key, created_at, updated_at, provider) VALUES (?, ?, ?, ?, ?, ?, 'claude')");
  const message = db.prepare(`INSERT INTO messages (id, session_key, role, content, blocks, media, partial, timestamp, sort_order, parent_id, branch_index, end_reason,
    latency_ms, model, usage_prompt_tokens, usage_completion_tokens, cost_cents) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const activeBranch = db.prepare("INSERT INTO active_branches (parent_id, session_key, active_branch_index) VALUES (?, ?, ?)");
  const add = (key: string, n: number, role: string, content: string, blocks: unknown[] | null, media: string[] | null, parent: string | null, branch = 0) => {
    const id = `${key.slice(6)}-${n}${branch ? `-b${branch}` : ""}`;
    const said = role === "assistant";
    message.run(id, key, role, content, blocks ? encodeCol(JSON.stringify(blocks))! : null, media ? JSON.stringify(media) : null, at(n), n * 4 + branch, parent, branch,
      said ? "done" : null, said ? 4_200 : null, said ? "claude-opus-5-6" : null, said ? 21_000 : null, said ? 800 : null, said ? 12.5 : null);
    return id;
  };
  db.transaction(() => {
    for (const chat of CHATS) {
      const slug = chat.key.slice(6);
      topic.run(slug, slug, slug, chat.key, at(0), at(chat.messages));
      const perAnswer = Math.floor(chat.bodyBytes / (chat.messages / 2));
      const pictureEvery = Math.floor(chat.messages / chat.pictures);
      let parent: string | null = null;
      for (let n = 0; n < chat.messages; n++) {
        const person = n % 2 === 0;
        let media: string[] | null = null;
        let content = prose(person ? 180 : 700);
        if (n % pictureEvery === pictureEvery - 1) {
          const name = `${slug}-${n}.png`;
          writeFileSync(join(dataDir, "uploads", name), png(640 + (n % 400), 400));
          if (person) media = [`/uploads/${name}`];
          else content += `\n![shot](/uploads/${name})`;
        }
        let blocks: unknown[] | null = null;
        if (!person) {
          const tools = 1 + Math.floor(random() * 4);
          blocks = [{ kind: "text", text: content }];
          for (let t = 0; t < tools; t++) {
            blocks.push({ kind: "tool", toolCall: { id: `${slug}-${n}-t${t}`, name: "Bash", args: { command: prose(120) }, status: "success", result: prose(Math.floor((perAnswer - content.length) / tools) - 300), startedAt: 1, endedAt: 9 } });
          }
        } else if (n % 34 === 0) {
          blocks = [{ kind: "agent-message", text: content, from: "helper" }];
        }
        const from: string | null = parent;
        parent = add(chat.key, n, person ? "user" : "assistant", content, blocks, media, from);
        // Some prompts were written again: the older wording stays as another branch.
        if (person && from && n % 200 === 100) {
          add(chat.key, n, "user", prose(150), null, null, from, 1);
          activeBranch.run(from, chat.key, 0);
        }
      }
    }
    for (let c = 0; c < SMALL_CHATS; c++) {
      const slug = `small-${c}`;
      topic.run(slug, `Small chat ${c}`, slug, `topic:${slug}`, at(c), at(c + 9));
      let parent: string | null = null;
      for (let n = 0; n < 8; n++) parent = add(`topic:${slug}`, n, n % 2 ? "assistant" : "user", prose(300), n % 2 ? [{ kind: "text", text: prose(900) }] : null, null, parent);
    }
  })();
  db.exec("ANALYZE; PRAGMA wal_checkpoint(TRUNCATE)");
  for (const { key } of CHATS) {
    console.log(key, db.query("SELECT count(*) AS messages, sum(role='user') AS person, round(sum(length(blocks))/1e6, 2) AS stored_mb, sum(media IS NOT NULL OR content LIKE '%![shot]%') AS pictures FROM messages WHERE session_key = ?").get(key));
  }
  db.close();
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]!;
const figures = (samples: number[]) => {
  const sorted = samples.toSorted((a, b) => a - b);
  return [0.5, 0.95, 1].map((p) => percentile(sorted, p).toFixed(1).padStart(7)).join(" ");
};

async function ask(target: Target, key: string, body: unknown): Promise<{ ms: number; text: string }> {
  const from = performance.now();
  const answer = await fetch(`${target.base}/api/history/${encodeURIComponent(key)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${key}: ${answer.status} ${text.slice(0, 300)}`);
  return { ms: performance.now() - from, text };
}

/** `posix_fadvise(DONTNEED)` on the database: the next read comes from the disk. */
const evict = (dataDir: string) => execFileSync("dd", [`of=${join(dataDir, "topics.db")}`, "oflag=nocache", "conv=notrunc,fdatasync", "count=0", "status=none"]);

async function run(dir: string, servers: string[]): Promise<void> {
  const dataDir = join(dir, "data");
  mkdirSync(join(dir, "answers"), { recursive: true });
  console.log(`load ${loadavg().map((n) => n.toFixed(1)).join(" ")}\nserver / chat / request          median     p95     max`);
  for (const server of servers) {
    const cut = server.indexOf("=");
    const name = server.slice(0, cut);
    process.env.TOPICS_CONTRACT_SERVER_CMD = server.slice(cut + 1);
    const start = async () => (live = await startTarget({ env: { DATA_DIR: dataDir } }));
    const target = await start();
    try {
      for (const { key } of CHATS) {
        const page = await ask(target, key, { limit: HISTORY_FIRST_PAGE });
        const before = (JSON.parse(page.text) as { messages: Array<{ id: string }> }).messages[0]!.id;
        for (const [label, body] of [["page", { limit: HISTORY_FIRST_PAGE }], ["rest", { limit: HISTORY_FETCH_ALL, before }]] as const) {
          for (let i = 0; i < 3; i++) await ask(target, key, body);
          const samples: number[] = [];
          let text = "";
          for (let i = 0; i < (label === "page" ? WARM : WARM_REST); i++) {
            const got = await ask(target, key, body);
            samples.push(got.ms);
            text = got.text;
          }
          writeFileSync(join(dir, "answers", `${name}-${key.slice(6)}-${label}.json`), text);
          console.log(`${name} ${key.slice(6)} ${label} warm`.padEnd(30), figures(samples));
        }
      }
    } finally {
      await target.stop();
    }
    const cold = new Map<string, number[]>(CHATS.map((c) => [c.key, []]));
    for (let i = 0; i < COLD; i++) {
      evict(dataDir);
      const fresh = await start();
      try {
        for (const { key } of CHATS) cold.get(key)!.push((await ask(fresh, key, { limit: HISTORY_FIRST_PAGE })).ms);
      } finally {
        await fresh.stop();
      }
    }
    for (const [key, samples] of cold) console.log(`${name} ${key.slice(6)} page cold`.padEnd(30), figures(samples));
  }
  console.log(`load ${loadavg().map((n) => n.toFixed(1)).join(" ")}`);
}

/** The server being measured: an interrupted run must not leave it behind. */
let live: Target | null = null;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void (live?.stop() ?? Promise.resolve()).finally(() => process.exit(1)));

const [mode, dir, ...rest] = process.argv.slice(2);
if (mode === "seed" && dir) await seed(resolve(dir));
else if (mode === "run" && dir && rest.length) await run(resolve(dir), rest);
else {
  console.error("history-bench.ts seed <dir> | run <dir> '<name>=<command as JSON>' ...");
  process.exit(1);
}

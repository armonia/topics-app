/**
 * DOCS INDEX: ranked search over every memory store's cards (card T-docs-index).
 *
 * Replaces the external docs-index sidecar (a Python server with an embedding
 * model) with an in-process index: cards are split into chunks, scored with
 * BM25, and re-read only when a file's mtime or size changed. No model file,
 * no extra port, nothing to keep alive: the index lives and dies with Topics.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { basename, join } from "path";
import type { MemoryStore } from "./stores";

export interface DocsChunk {
  storeId: string;
  file: string;
  name: string;
  text: string;
  tokens: string[];
}

export interface DocsHit {
  storeId: string;
  file: string;
  name: string;
  score: number;
  snippet: string;
}

export interface DocsIndexStats {
  documents: number;
  chunks: number;
  rebuilt: number;
}

const CHUNK_CHARS = 900;
const K1 = 1.5;
const B = 0.75;

export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
}

/** Split on blank lines, packing paragraphs up to CHUNK_CHARS; an oversized paragraph is cut hard. */
export function chunkText(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    const p = para.trim();
    if (!p) continue;
    if (cur && cur.length + p.length + 2 > CHUNK_CHARS) {
      out.push(cur);
      cur = "";
    }
    if (p.length > CHUNK_CHARS) {
      for (let i = 0; i < p.length; i += CHUNK_CHARS) out.push(p.slice(i, i + CHUNK_CHARS));
    } else cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) out.push(cur);
  return out;
}

interface CachedFile {
  sig: string;
  chunks: DocsChunk[];
}

export class DocsIndex {
  private cache = new Map<string, CachedFile>();

  /**
   * Sync the cache with the stores on disk: only files whose mtime/size changed are re-read.
   * Corpus = every card, each store's own `MEMORY.md`, plus `extraPaths` (folders or single
   * .md files; the `TOPICS_DOCS_EXTRA_PATHS` env, colon-separated, feeds it from the route).
   */
  refresh(stores: MemoryStore[], extraPaths: string[] = []): DocsIndexStats {
    const seen = new Set<string>();
    let rebuilt = 0;
    const visit = (storeId: string, path: string, file: string, name: string) => {
      const key = `${storeId}\0${file}`;
      let sig: string;
      try {
        const st = statSync(path);
        sig = `${st.mtimeMs}:${st.size}`;
      } catch {
        return;
      }
      seen.add(key);
      if (this.cache.get(key)?.sig === sig) return;
      let text = "";
      try {
        text = readFileSync(path, "utf8");
      } catch {
        return;
      }
      const chunks = chunkText(text).map((t) => ({ storeId, file, name, text: t, tokens: tokenize(`${name} ${t}`) }));
      this.cache.set(key, { sig, chunks });
      rebuilt++;
    };
    for (const store of stores) {
      for (const card of store.cards) visit(store.id, join(store.path, card.file), card.file, card.name);
      if (store.index) visit(store.id, store.index.path, basename(store.index.path), basename(store.index.path));
    }
    for (const extra of extraPaths) {
      let isDir = false;
      try {
        isDir = statSync(extra).isDirectory();
      } catch {
        continue;
      }
      const files = isDir
        ? readdirSync(extra).filter((f) => f.endsWith(".md")).map((f) => join(extra, f))
        : [extra];
      for (const f of files) visit("extra", f, f, basename(f));
    }
    for (const key of [...this.cache.keys()]) if (!seen.has(key)) this.cache.delete(key);
    return this.stats(rebuilt);
  }

  stats(rebuilt = 0): DocsIndexStats {
    return { documents: this.cache.size, chunks: this.allChunks().length, rebuilt };
  }

  /** Drop everything; the next refresh re-reads every file. */
  reset(): void {
    this.cache.clear();
  }

  private allChunks(): DocsChunk[] {
    return [...this.cache.values()].flatMap((c) => c.chunks);
  }

  /** BM25 over chunks; the best chunk of each card represents it. */
  search(query: string, limit = 10): DocsHit[] {
    const terms = [...new Set(tokenize(query))];
    if (!terms.length) return [];
    const chunks = this.allChunks();
    if (!chunks.length) return [];
    const avg = chunks.reduce((n, c) => n + c.tokens.length, 0) / chunks.length || 1;
    const df = new Map<string, number>();
    for (const t of terms) df.set(t, chunks.reduce((n, c) => n + (c.tokens.includes(t) ? 1 : 0), 0));
    const best = new Map<string, DocsHit>();
    for (const c of chunks) {
      const tf = new Map<string, number>();
      for (const word of c.tokens) if (df.has(word)) tf.set(word, (tf.get(word) ?? 0) + 1);
      let score = 0;
      for (const [t, f] of tf) {
        const n = df.get(t) ?? 0;
        const rarity = Math.log(1 + (chunks.length - n + 0.5) / (n + 0.5));
        score += (rarity * f * (K1 + 1)) / (f + K1 * (1 - B + (B * c.tokens.length) / avg));
      }
      if (score <= 0) continue;
      const key = `${c.storeId}\0${c.file}`;
      if (!best.has(key) || best.get(key)!.score < score) {
        best.set(key, { storeId: c.storeId, file: c.file, name: c.name, score: Math.round(score * 1000) / 1000, snippet: c.text.slice(0, 240) });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, Math.max(1, limit));
  }
}

/** One shared index per server process. */
export const docsIndex = new DocsIndex();

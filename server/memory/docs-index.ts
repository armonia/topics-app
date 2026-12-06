/**
 * DOCS INDEX (card e8375126): ranked search over every markdown document an
 * agent's memory spans, not just the card files of a store. A store is a
 * folder of cards, but the same agent also leans on notes and procedure
 * files that live next to it; `searchStores` answers "does this word appear"
 * card by card, this answers "which passages best match these words".
 *
 * Plain BM25 over ~900 character chunks cut on paragraph boundaries, each
 * prefixed with the file's first line for context. No embedding model and no
 * external service (rule zero): lexical ranking is enough for memory cards
 * and costs nothing to run. The index is rebuilt per file only when its
 * mtime or size changed, so a repeated query on an unchanged folder reads no
 * file body.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

export const CHUNK_CHARS = 900;
const SKIP_DIRS = new Set(["archive", "node_modules", ".git"]);
const WORD = /[\p{L}\p{N}_]{2,}/gu;

export interface DocChunk {
  file: string;
  scope: string;
  chunk: number;
  totalChunks: number;
  text: string;
}

export interface DocHit {
  file: string;
  scope: string;
  chunk: number;
  score: number;
  snippet: string;
}

/** Paragraph-aligned pieces of at most ~CHUNK_CHARS, each led by the file's first line. */
export function splitChunks(content: string): string[] {
  const head = content.split("\n", 1)[0]!.slice(0, 120);
  const out: string[] = [];
  let buf = "";
  for (let para of content.split(/\n\s*\n/)) {
    while (para.length > CHUNK_CHARS) {
      if (buf) {
        out.push(buf);
        buf = "";
      }
      out.push(para.slice(0, CHUNK_CHARS));
      para = para.slice(CHUNK_CHARS - 100);
    }
    if (buf && buf.length + para.length + 2 > CHUNK_CHARS) {
      out.push(buf);
      buf = "";
    }
    buf = buf ? `${buf}\n\n${para}` : para;
  }
  if (buf) out.push(buf);
  return out.map((c, i) => (i === 0 || c.startsWith(head) ? c : `${head}\n${c}`));
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(WORD) ?? [];
}

/** Every `.md` under `root` (a folder, or one file), skipping archive, git and node_modules folders. */
export function collectMarkdown(root: string): string[] {
  if (!existsSync(root)) return [];
  const st = statSync(root);
  if (st.isFile()) return root.endsWith(".md") ? [root] : [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...collectMarkdown(join(root, entry.name)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) out.push(join(root, entry.name));
  }
  return out;
}

interface FileEntry {
  stamp: string;
  chunks: DocChunk[];
}

export interface DocsIndexSource {
  /** Folder or single file to index. */
  path: string;
  /** Free label returned with every hit, so callers can filter by origin. */
  scope: string;
}

interface Built {
  chunks: DocChunk[];
  postings: Map<string, [number, number][]>;
  lengths: number[];
  avg: number;
}

export class DocsIndex {
  private files = new Map<string, FileEntry>();
  private built: Built | null = null;
  private reads = 0;

  /** Body reads done so far: lets a test prove an unchanged file is not read twice. */
  get bodyReads(): number {
    return this.reads;
  }

  /** Re-scans the sources; only files whose mtime or size moved are read again. Returns the number of chunks indexed. */
  refresh(sources: DocsIndexSource[]): number {
    const seen = new Set<string>();
    let changed = false;
    for (const src of sources) {
      for (const file of collectMarkdown(src.path)) {
        if (seen.has(file)) continue;
        seen.add(file);
        let stamp: string;
        try {
          const st = statSync(file);
          stamp = `${st.mtimeMs}:${st.size}:${src.scope}`;
        } catch {
          continue;
        }
        if (this.files.get(file)?.stamp === stamp) continue;
        let content = "";
        try {
          this.reads += 1;
          content = readFileSync(file, "utf8").trim();
        } catch {
          continue;
        }
        const pieces = content.length < 10 ? [] : splitChunks(content);
        this.files.set(file, {
          stamp,
          chunks: pieces.map((text, chunk) => ({ file, scope: src.scope, chunk, totalChunks: pieces.length, text })),
        });
        changed = true;
      }
    }
    for (const file of [...this.files.keys()]) {
      if (!seen.has(file)) {
        this.files.delete(file);
        changed = true;
      }
    }
    if (changed || !this.built) this.built = this.build();
    return this.built.chunks.length;
  }

  private build(): Built {
    const chunks = [...this.files.values()].flatMap((f) => f.chunks);
    const postings = new Map<string, [number, number][]>();
    const lengths: number[] = [];
    chunks.forEach((c, i) => {
      const toks = tokens(c.text);
      lengths.push(toks.length);
      const tf = new Map<string, number>();
      for (const w of toks) tf.set(w, (tf.get(w) ?? 0) + 1);
      for (const [w, n] of tf) {
        const list = postings.get(w);
        if (list) list.push([i, n]);
        else postings.set(w, [[i, n]]);
      }
    });
    const avg = chunks.length ? lengths.reduce((a, b) => a + b, 0) / chunks.length || 1 : 1;
    return { chunks, postings, lengths, avg };
  }

  get size(): { files: number; chunks: number } {
    return { files: this.files.size, chunks: this.built?.chunks.length ?? 0 };
  }

  search(query: string, limit = 10): DocHit[] {
    const b = this.built;
    if (!b || !b.chunks.length) return [];
    const scores = new Map<number, number>();
    for (const w of new Set(tokens(query))) {
      const list = b.postings.get(w);
      if (!list) continue;
      const idf = Math.log(1 + (b.chunks.length - list.length + 0.5) / (list.length + 0.5));
      for (const [i, c] of list) {
        const add = (idf * c * 2.2) / (c + 1.2 * (0.25 + (0.75 * b.lengths[i]!) / b.avg));
        scores.set(i, (scores.get(i) ?? 0) + add);
      }
    }
    return [...scores.entries()]
      .sort((a, z) => z[1] - a[1])
      .slice(0, limit)
      .map(([i, score]) => {
        const c = b.chunks[i]!;
        return { file: c.file, scope: c.scope, chunk: c.chunk, score: Math.round(score * 1000) / 1000, snippet: c.text.slice(0, 240).trim() };
      });
  }
}

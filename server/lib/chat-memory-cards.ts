/**
 * The general memory cards born from a chat. The only recorded provenance is
 * the `originSessionId` Claude Code writes in a card's front matter: a card
 * without it is never guessed to be this chat's.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storeLabel, type MemoryStore } from "../memory/stores";
import type { DeletionMemoryCard } from "../../shared/delete-chat";

/** The session a card says it was born in, or null when it does not say. */
export function cardOrigin(text: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? "";
  return /^\s*originSessionId:\s*["']?([0-9A-Za-z_-]+)/m.exec(front)?.[1] ?? null;
}

function readOrEmpty(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

export interface ChatMemoryCards {
  cards: DeletionMemoryCard[];
  /** Cards of `homeFolder` (this chat's own memory folder) that record no origin. */
  withoutOrigin: number;
}

export function chatMemoryCards(stores: readonly MemoryStore[], sessionIds: ReadonlySet<string>, homeFolder: string | null): ChatMemoryCards {
  const cards: DeletionMemoryCard[] = [];
  let withoutOrigin = 0;
  for (const store of stores) {
    for (const card of store.cards) {
      const origin = cardOrigin(readOrEmpty(join(store.path, card.file)));
      if (!origin) {
        if (store.path === homeFolder) withoutOrigin++;
      } else if (sessionIds.has(origin)) {
        cards.push({ storeId: store.id, store: storeLabel(store), file: card.file, name: card.name, description: card.description });
      }
    }
  }
  return { cards, withoutOrigin };
}

/** Removes a card and its line in the store's index. No backup copy: the person asked for it to be gone. */
export function removeMemoryCard(store: MemoryStore, file: string): void {
  if (!store.cards.some((c) => c.file === file)) return;
  const path = join(store.path, file);
  if (existsSync(path)) unlinkSync(path);
  const index = join(store.path, "MEMORY.md");
  if (!existsSync(index)) return;
  const lines = readFileSync(index, "utf8").split("\n");
  const kept = lines.filter((line) => !line.includes(`](${file})`) && !line.includes(`](./${file})`));
  if (kept.length === lines.length) return;
  const tmp = `${index}.${process.pid}.tmp`;
  writeFileSync(tmp, kept.join("\n"), "utf8");
  renameSync(tmp, index);
}

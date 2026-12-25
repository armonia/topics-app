#!/usr/bin/env bun
/**
 * What Topics keeps in its own Trash (`server/services/topics-trash.ts`), and the way back.
 *
 *   bun run scripts/topics-trash.ts list
 *   bun run scripts/topics-trash.ts restore <id>
 *
 * `restore` puts the folder where it was, registered in git again: on its branch when that still points at the same
 * commit, else detached on the commit. It refuses when something already sits there.
 */
import { existsSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultRunGit } from "../server/services/own-commits";
import { listTopicsTrash, topicsTrashDir, trashRef, type TopicsTrashEntry } from "../server/services/topics-trash";

async function git(cwd: string, args: string[]): Promise<void> {
  const r = await defaultRunGit(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args[0]} ${args[1] ?? ""}: ${(r.stderr ?? "").trim() || r.code}`);
}

async function restore(e: TopicsTrashEntry): Promise<void> {
  if (existsSync(e.from)) throw new Error(`${e.from} esiste già: spostalo e rilancia`);
  if (e.repo && e.head) {
    const tip = e.branch ? await defaultRunGit(e.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${e.branch}`]) : null;
    const target = e.branch && tip?.code === 0 && tip.stdout.trim() === e.head ? [e.from, e.branch] : ["--detach", e.from, e.head];
    await git(e.repo, ["worktree", "add", "--no-checkout", ...target]);
    // The new registration, under the old files: only its `.git` pointer is taken from the empty checkout.
    const pointer = join(e.from, ".git");
    writeFileSync(join(e.folder, ".git"), readFileSync(pointer));
    unlinkSync(pointer);
    rmdirSync(e.from);
  }
  renameSync(e.folder, e.from);
  if (e.repo && e.head) {
    await git(e.from, ["reset", "-q"]);
    await git(e.repo, ["update-ref", "-d", trashRef(e.id)]);
  }
  unlinkSync(join(topicsTrashDir(), e.id, "entry.json"));
  rmdirSync(join(topicsTrashDir(), e.id));
}

const [action, id] = process.argv.slice(2);
const entries = listTopicsTrash();
if (action === "list") {
  for (const e of entries) console.log(`${e.id}  ${e.at}  ${(e.bytes / 1e6).toFixed(0)} MB  ${e.branch ?? "-"}  card ${e.task ?? "-"}  ${e.from}`);
  if (!entries.length) console.log(`vuoto: ${topicsTrashDir()}`);
} else if (action === "restore" && id) {
  const e = entries.find((x) => x.id === id);
  if (!e) { console.error(`nessuna voce ${id} in ${topicsTrashDir()}`); process.exit(1); }
  try {
    await restore(e);
    console.log(`rimessa in ${e.from}`);
  } catch (err) {
    console.error(`non rimessa: ${(err as Error).message}`);
    process.exit(1);
  }
} else {
  console.error("uso: bun run scripts/topics-trash.ts list | restore <id>");
  process.exit(2);
}

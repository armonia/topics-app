/**
 * S20, "Approve" on a card that names a delivery branch (KANBAN-40): the commit
 * is captured when the row has none, and the card closes only over a delivery
 * that exists.
 *
 * Out of reach here: the pull requests of an earlier branch (no GitHub), held by
 * the parity test of the landing crate.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectIdForPath } from "../../../shared/board";
import type { Target } from "../target";
import { memory, type Case } from "../cases";

/** The board id hashes a temporary path: the request is recorded with a fixed word in its place. */
function shownAs(real: string, shown: string): string {
  return { toString: () => real, split: (separator: string) => shown.split(separator) } as unknown as string;
}

export function cases(target: Target, _repo: string): Case[] {
  const { kept, keep, later } = memory();
  const repo = () => join(target.home, "projects/approve");
  const id = projectIdForPath(repo());
  const onBoard = (tail: string, shownTail = tail): string => shownAs(`/api/boards/${id}${tail}`, `/api/boards/<board>${shownTail}`);
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH, HOME: target.home, GIT_AUTHOR_NAME: "Contract", GIT_AUTHOR_EMAIL: "contract@example.com",
      GIT_COMMITTER_NAME: "Contract", GIT_COMMITTER_EMAIL: "contract@example.com",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
    },
  }).trim();
  const commit = (file: string) => {
    writeFileSync(join(repo(), file), `${file}\n`);
    git(repo(), "add", file);
    git(repo(), "commit", "-qm", file);
  };
  const branch = (name: string, file: string, push: boolean) => {
    git(repo(), "switch", "-qc", name, "main");
    commit(file);
    if (push) git(repo(), "push", "-q", "origin", name);
    git(repo(), "switch", "-q", "main");
  };
  const seed = (sql: string, ...values: (string | null)[]): void => {
    const db = new Database(join(target.dataDir, "topics.db"));
    try { db.run("PRAGMA busy_timeout = 5000"); db.run(sql, values); } finally { db.close(); }
  };

  /** A repository with its bare `origin`, registered as the board's project. Built once, by the first case that needs it. */
  let built = false;
  const seeded = new Set<string>();
  const project = (): void => {
    if (built) return;
    built = true;
    const origin = join(target.home, "projects/approve-origin.git");
    git(target.home, "init", "-q", "--bare", "--initial-branch=main", origin);
    git(target.home, "init", "-q", "--initial-branch=main", repo());
    commit("work.txt");
    git(repo(), "remote", "add", "origin", origin);
    git(repo(), "push", "-q", "origin", "main");
    branch("topics/pushed", "pushed.txt", true);
    branch("topics/here-only", "here-only.txt", false);
    branch("topics/earlier", "earlier.txt", true);
    git(repo(), "branch", "topics/reply", "main");
    // Delivered, merged, then a second piece that never reached main.
    branch("topics/two-pieces", "first.txt", true);
    kept.first = git(repo(), "rev-parse", "topics/two-pieces");
    git(repo(), "merge", "-q", "--no-ff", "-m", "first piece", "topics/two-pieces");
    git(repo(), "push", "-q", "origin", "main");
    git(repo(), "switch", "-q", "topics/two-pieces");
    commit("second.txt");
    git(repo(), "switch", "-q", "main");
    seed("INSERT INTO projects (id, name, slug, path, created_at, updated_at) VALUES ('approve', 'approve', 'approve', ?, '2026-01-02T03:04:05.000Z', '2026-01-02T03:04:05.000Z')", repo());
  };

  const person = { "x-topics-action-origin": "interface" };
  const only = (next: (body: any) => unknown) => (body: any) => {
    const made = next(body);
    for (const key of Object.keys(body)) delete body[key];
    Object.assign(body, made);
  };
  const left = only((b) => (b.error
    ? { ...b }
    : { status: b.status, deliveryBranch: b.deliveryBranch, deliveryCommit: b.deliveryCommit ?? null, landingState: b.landingState ?? null }));

  /** A card in review naming `row`'s delivery, then the person's "Approve". */
  const approved = (name: string, row: () => { branch: string; commit?: string; past?: string; landed?: boolean }, body: Record<string, unknown> = {}): Case[] => [
    later({
      name: `seed: ${name}`, method: "POST", path: () => onBoard("/tasks"), body: () => ({ text: `Card ${name}`, allow_duplicate: true }), match: "shape",
      keep: keep(name, (b) => (b.task ?? b).id),
    }),
    later({
      name, method: "POST", headers: person, match: "value", keep: left, body: () => ({ decision: "approve", ...body }),
      // Read twice per case (the request, then its name): the card is seeded once.
      path: () => {
        const url = onBoard(`/tasks/${kept[name]}/review`, "/tasks/<card>/review");
        if (seeded.has(name)) return url;
        seeded.add(name);
        project();
        const r = row();
        seed("UPDATE tasks SET status = 'review', delivery_branch = ?, delivery_commit = ?, past_delivery_branches = ? WHERE id = ?", r.branch, r.commit ?? null, r.past ?? null, kept[name]!);
        if (r.landed) seed("UPDATE tasks SET landing_state = 'landed', landing_witnessed = 1 WHERE id = ?", kept[name]!);
        return url;
      },
    }),
    later({
      name: `after: ${name}`, method: "GET", path: () => onBoard(`/tasks/${kept[name]}`, "/tasks/<card>"), match: "value",
      keep: only((b) => ({ status: b.task.status, deliveryCommit: b.task.deliveryCommit ?? null })),
    }),
  ];

  return [
    { name: "nothing starts by itself", method: "PATCH", path: "/api/all-boards/settings", body: { autoDispatch: false }, match: "shape" },
    { name: "the board merges nothing by itself", method: "PATCH", path: onBoard("/settings"), body: { dispatchAutoMerge: false }, headers: person, match: "shape" },
    ...approved("a branch with no commit recorded", () => ({ branch: "topics/pushed" })),
    ...approved("a branch origin does not have", () => ({ branch: "topics/here-only" })),
    ...approved("a branch nobody can read", () => ({ branch: "topics/gone" })),
    ...approved("a branch nobody can read, superseded", () => ({ branch: "topics/gone" }), { superseded: true }),
    ...approved("a reply-only card", () => ({ branch: "topics/reply" })),
    ...approved("earlier work outside main", () => ({ branch: "topics/reply", past: "topics/earlier" })),
    ...approved("a second piece outside main", () => ({ branch: "topics/two-pieces", commit: kept.first })),
    ...approved("a land already seen on main", () => ({ branch: "topics/gone", landed: true })),
  ];
}

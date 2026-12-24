/**
 * The HTTP cases, in the order they run: later ones read what earlier ones wrote.
 *
 * `value` compares the whole normalized answer; `shape` only its types (figures
 * of the machine); `keys` only the top-level field names. All compare the status and the headers of `headersOf`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Target } from "./target";

export interface Case {
  name: string;
  method: string;
  path: string;
  body?: unknown;
  match: "value" | "shape" | "keys";
  headers?: Record<string, string>;
  /** The server lists in the order of the filesystem: compared sorted. */
  unordered?: boolean;
  /** Keeps a figure of the answer for later paths, e.g. the id of what was created. */
  keep?: (body: any) => void;
  /** The body to ask again with while the server says "wait" (a busy machine), or null once it answered. */
  again?: (body: any) => unknown;
}

/** A repository with one commit, one staged change and one untracked file, the same on every run. */
export function writeFixtureRepo(target: Target): string {
  const repo = join(target.home, "projects/contract");
  mkdirSync(join(repo, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo,
    stdio: "ignore",
    env: {
      PATH: process.env.PATH, HOME: target.home, GIT_AUTHOR_NAME: "Contract", GIT_AUTHOR_EMAIL: "contract@example.com",
      GIT_COMMITTER_NAME: "Contract", GIT_COMMITTER_EMAIL: "contract@example.com",
      GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
    },
  });
  git("init", "--initial-branch=main");
  writeFileSync(join(repo, "README.md"), "# Contract fixture\n\nfirst line\n");
  writeFileSync(join(repo, "src/index.ts"), "export const answer = 42;\n");
  git("add", "-A");
  git("commit", "-m", "initial");
  writeFileSync(join(repo, "README.md"), "# Contract fixture\n\nchanged line\n");
  git("add", "README.md");
  writeFileSync(join(repo, "untracked.txt"), "new\n");
  return repo;
}

/** Routes whose nested fields come and go with what the machine is doing: only the top-level keys are compared. */
export const SWEEP_KEYS_ONLY = new Set(["/api/system/status", "/api/system/health"]);

/** Shape fields that depend on the programs installed on the machine (`maskInstalled`). */
export const SWEEP_INSTALLED: Record<string, string[]> = {
  "/api/browsers/engines": ["chromium.engine"],
};

/** Exact GET routes left out of the sweep, each with its reason. */
export const SWEEP_SKIPPED: Record<string, string> = {
  "/api/billing/checkout": "opens a payment session at an external service",
  "/api/open": "asks the desktop to open a file",
  "/api/context/analyze": "reads the whole home of the machine",
  "/api/version": "reports the commit of the checkout",
  "/api/cron/jobs": "answers for the scheduler of the machine",
  "/api/hub-usage": "answers for another service of the machine",
  "/api/hub-usage.csv": "answers for another service of the machine",
};

/** Files served from what others wrote: the headers that keep them inert are part of the contract. */
function writeServedFiles(target: Target): void {
  const downloads = join(target.appDataDir, "media/browser/downloads");
  for (const dir of [join(target.dataDir, "uploads"), downloads]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(target.dataDir, "uploads/page.html"), "<script>1</script>\n");
  writeFileSync(join(target.dataDir, "uploads/picture.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>\n");
  writeFileSync(join(downloads, "page.html"), "<script>1</script>\n");
}

/** What one case keeps for the ones after it, e.g. the id of what it created. */
export function memory() {
  const kept: Record<string, string> = {};
  const keep = (name: string, pick: (body: any) => string) => (body: any) => {
    const value = pick(body);
    // Caught here, where the answer is still at hand, and not as `undefined` in a later path.
    if (value === undefined) throw new Error(`nothing to keep as "${name}"`);
    kept[name] = value;
  };
  /** A path with the ids of this run; built when the case runs, after the case that kept them. */
  const later = (c: Omit<Case, "path" | "body"> & { path: () => string; body?: () => unknown }): Case => ({
    ...c,
    get path() { return c.path(); },
    get body() { return c.body?.(); },
  });
  return { kept, keep, later };
}

export function scenarios(target: Target, repo: string): Case[] {
  const { kept, keep, later } = memory();
  const q = encodeURIComponent(repo);
  const topic = () => kept.topic!;
  const session = () => encodeURIComponent(kept.session!);
  const card = () => kept.card!;
  if (target.appDataDir) writeServedFiles(target);
  const shell = { origin: "tauri://localhost" };

  return [
    { name: "topics, empty", method: "GET", path: "/api/topics", match: "value" },
    { name: "topic without a name", method: "POST", path: "/api/topics", body: {}, match: "value" },
    { name: "create a topic", method: "POST", path: "/api/topics", body: { name: "Contract chat" }, match: "value", keep: keep("topic", (b) => b.id) },
    later({ name: "read the topic", method: "GET", path: () => `/api/topics/${topic()}`, match: "value", keep: keep("session", (b) => b.topic.sessionKey) }),
    later({ name: "rename the topic", method: "PATCH", path: () => `/api/topics/${topic()}`, body: () => ({ name: "Contract chat renamed" }), match: "value" }),
    later({ name: "seed a question", method: "POST", path: () => "/api/test/seed-message", body: () => ({ sessionKey: kept.session, role: "user", content: "What is the answer?", sortOrder: 0 }), match: "shape" }),
    later({ name: "seed an answer", method: "POST", path: () => "/api/test/seed-message", body: () => ({ sessionKey: kept.session, role: "assistant", content: "The answer is **42**.", sortOrder: 1 }), match: "shape" }),
    later({ name: "messages of the topic", method: "GET", path: () => `/api/topics/${topic()}/messages`, match: "value" }),
    later({ name: "history of the session", method: "POST", path: () => `/api/history/${session()}`, body: () => ({}), match: "value" }),
    { name: "topic previews", method: "GET", path: "/api/topics/previews", match: "value" },
    { name: "unread", method: "GET", path: "/api/unread", match: "value" },
    { name: "a topic that is not there", method: "GET", path: "/api/topics/00000000-0000-4000-8000-000000000000", match: "value" },
    later({ name: "archive the topic", method: "DELETE", path: () => `/api/topics/${topic()}`, match: "value" }),

    { name: "board settings", method: "PATCH", path: "/api/boards/contract/settings", body: { autoDispatch: false, maxAgents: 1 }, match: "shape" },
    { name: "create a card", method: "POST", path: "/api/boards/contract/tasks", body: { text: "Contract card", description: "Described." }, match: "shape", keep: keep("card", (b) => (b.task ?? b).id) },
    { name: "card without a title", method: "POST", path: "/api/boards/contract/tasks", body: {}, match: "value" },
    later({ name: "read the card", method: "GET", path: () => `/api/all-boards/tasks/${card()}`, match: "shape" }),
    later({ name: "comment the card", method: "POST", path: () => `/api/boards/contract/tasks/${card()}/comments`, body: () => ({ content: "A comment.", kind: "comment" }), match: "shape" }),
    { name: "feed of every board", method: "GET", path: "/api/all-boards/tasks", match: "shape" },

    { name: "register the project", method: "POST", path: "/api/projects", body: { name: "contract", path: repo }, match: "shape" },
    { name: "file tree", method: "GET", path: `/api/files?path=${q}&depth=2`, match: "value" },
    { name: "file content", method: "GET", path: `/api/files/content?path=${encodeURIComponent(join(repo, "src/index.ts"))}`, match: "value" },
    { name: "flat file list", method: "GET", path: `/api/files/flat?path=${q}`, match: "value", unordered: true },
    { name: "path outside every project", method: "GET", path: "/api/files?path=%2Fetc", match: "value" },
    { name: "git status", method: "GET", path: `/api/git/status?path=${q}`, match: "value" },
    { name: "git diff", method: "GET", path: `/api/git/diff?path=${q}&file=README.md&staged=true`, match: "value" },
    { name: "git log", method: "GET", path: `/api/git/log?path=${q}`, match: "shape" },
    { name: "git branches", method: "GET", path: `/api/git/branches?path=${q}`, match: "shape" },
    { name: "git stage", method: "POST", path: "/api/git/stage", body: { path: repo, files: ["untracked.txt"] }, match: "value" },
    { name: "git status after the stage", method: "GET", path: `/api/git/status?path=${q}`, match: "value" },

    { name: "write ui state", method: "PUT", path: "/api/ui-state/contract-key", body: { value: { open: true }, clientSeq: 1 }, match: "shape" },
    { name: "read ui state", method: "GET", path: "/api/ui-state/contract-key", match: "shape" },
    { name: "read app settings", method: "GET", path: "/api/app-settings", match: "shape" },
    { name: "the app shell", method: "GET", path: "/", headers: { accept: "text/html" }, match: "value" },
    { name: "a bundle asset", method: "GET", path: "/assets/index-C0ntract.js", match: "value" },
    { name: "an uploaded page", method: "GET", path: "/uploads/page.html", match: "value" },
    { name: "an uploaded svg", method: "GET", path: "/uploads/picture.svg", match: "value" },
    { name: "a downloaded page", method: "GET", path: "/media/browser/downloads/page.html", match: "value" },
    { name: "preflight of the desktop shell", method: "OPTIONS", path: "/api/topics", headers: { ...shell, "access-control-request-method": "PUT", "access-control-request-headers": "x-client-id" }, match: "value" },
    { name: "read from the desktop shell", method: "GET", path: "/api/unread", headers: shell, match: "shape" },

    { name: "ask to pair", method: "POST", path: "/api/auth/pair/request", body: {}, headers: { "user-agent": "Mozilla/5.0 (iPhone)" }, match: "shape", keep: keep("pairing", (b) => `${b.requestId}&claim=${b.claim}`) },
    later({ name: "approve the pairing", method: "POST", path: () => "/api/auth/pair/approve", body: () => ({ requestId: kept.pairing!.split("&")[0] }), match: "shape" }),
    later({ name: "receive the session cookie", method: "GET", path: () => `/api/auth/pair/status?requestId=${kept.pairing}`, match: "value" }),

    { name: "a body that is not JSON", method: "PUT", path: "/api/app-settings", body: "{not json", match: "value" },
  ];
}

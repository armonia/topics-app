/**
 * The cases of the files and git slice (S3): every route of `filesRouter`,
 * `mediaRouter`, `branchesRouter`, `openRouter` and `readableViewRouter`, with
 * the paths that must be refused (outside every project, through a symlink,
 * spelled the Windows way).
 *
 * The fixture is separate from the one of `cases.ts`: these cases write, move
 * and commit. `native/server-files/parity.test.ts` runs the same cases against
 * the Rust library, so a case here that a library can answer must depend on
 * nothing but the fixture and the requests before it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Case } from "./cases";
import type { Target } from "./target";

export interface FilesFixture {
  /** The registered project: a repository with history, a remote and every kind of change. */
  repo: string;
  /** A folder of the project that is not a repository of its own. */
  sub: string;
  /** A second registered folder that is not a repository yet. */
  plain: string;
  /** Next to the project, sharing its name as a prefix, and never registered. */
  sibling: string;
  remote: string;
}

export function filesFixturePaths(home: string): FilesFixture {
  const repo = join(home, "projects/files");
  return { repo, sub: join(repo, "src"), plain: join(home, "projects/plain"), sibling: join(home, "projects/files-private"), remote: join(home, "remotes/files.git") };
}

const lines = (changed: Record<number, string> = {}): string =>
  Array.from({ length: 30 }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

export function writeFilesFixture(target: Pick<Target, "home">): FilesFixture {
  const f = filesFixturePaths(target.home);
  const outside = join(target.home, "outside");
  for (const dir of [f.sub, f.plain, f.sibling, outside, join(f.repo, ".topics-secrets"), join(f.repo, "node_modules/pkg")]) mkdirSync(dir, { recursive: true });
  const env = {
    PATH: process.env.PATH, HOME: target.home, GIT_AUTHOR_NAME: "Contract", GIT_AUTHOR_EMAIL: "contract@example.com",
    GIT_COMMITTER_NAME: "Contract", GIT_COMMITTER_EMAIL: "contract@example.com",
    GIT_AUTHOR_DATE: "2026-01-02T03:04:05Z", GIT_COMMITTER_DATE: "2026-01-02T03:04:05Z",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore", env });
  const put = (path: string, text: string) => writeFileSync(join(f.repo, path), text);

  // The branch of a repository the server creates must not depend on the machine.
  writeFileSync(join(target.home, ".gitconfig"), "[init]\n\tdefaultBranch = main\n");
  git(f.repo, "init", "--initial-branch=main");
  put(".gitignore", "node_modules/\n*.log\n/ignored-dir/\n.topics-secrets/\n");
  put("long.txt", lines());
  put("src/index.ts", "export const answer = 42;\n");
  put("src/util.ts", "export const one = 1;\n");
  put("old-name.txt", "renamed later\n");
  put("gone.txt", "removed later\n");
  put("package.json", `{"name":"files","engines":{"node":">=20"},"scripts":{"build":"tsc","test":"bun test"}}\n`);
  put("Makefile", "all: build\nbuild:\n\techo build\n.PHONY: all\n");
  put("Cargo.toml", `[package]\nname = "files"\n\n[[bin]]\nname = "tool"\n`);
  git(f.repo, "add", "-A");
  git(f.repo, "commit", "-m", "initial");
  put("src/util.ts", "export const one = 1;\nexport const two = 2;\n");
  git(f.repo, "mv", "old-name.txt", "new-name.txt");
  git(f.repo, "commit", "-am", "second");
  git(f.repo, "branch", "side");
  mkdirSync(join(f.remote, ".."), { recursive: true });
  git(f.repo, "init", "--bare", "--initial-branch=main", f.remote);
  git(f.repo, "remote", "add", "origin", f.remote);
  git(f.repo, "push", "-u", "origin", "main", "side");

  put("long.txt", lines({ 2: "second changed", 28: "twenty-eighth changed" }));
  put("src/index.ts", "export const answer = 43;\n");
  git(f.repo, "rm", "-q", "gone.txt");
  put("src/staged.ts", "export const staged = true;\n");
  git(f.repo, "add", "src/staged.ts");
  put("untracked.txt", "new\n");
  put("noise.log", "ignored\n");
  put("node_modules/pkg/index.js", "module.exports = 1;\n");
  put(".topics-secrets/key", "secret\n");

  writeFileSync(join(f.sibling, "secret.txt"), "private\n");
  writeFileSync(join(outside, "outside.txt"), "outside\n");
  writeFileSync(join(f.plain, "note.txt"), "plain\n");
  symlinkSync(outside, join(f.repo, "escape-dir"));
  symlinkSync(join(outside, "outside.txt"), join(f.repo, "escape-file"));
  symlinkSync(join(outside, "not-there"), join(f.repo, "dangling"));
  symlinkSync(join(f.repo, "src"), join(f.repo, "inside-link"));
  symlinkSync(join(f.repo, ".topics-secrets"), join(f.repo, "secret-link"));
  return f;
}

export function filesScenarios(target: Pick<Target, "home">, f: FilesFixture): Case[] {
  const kept: Record<string, any> = {};
  const q = encodeURIComponent;
  const at = (path: string) => join(f.repo, path);
  const get = (name: string, path: string, match: Case["match"] = "value", extra: Partial<Case> = {}): Case => ({ name, method: "GET", path, match, ...extra });
  const post = (name: string, path: string, body: unknown, match: Case["match"] = "value", extra: Partial<Case> = {}): Case => ({ name, method: "POST", path, body, match, ...extra });
  const del = (name: string, path: string, body: unknown, match: Case["match"] = "value"): Case => ({ name, method: "DELETE", path, body, match });
  const later = (c: Omit<Case, "path" | "body"> & { path: () => string; body?: () => unknown }): Case => ({
    ...c,
    get path() { return c.path(); },
    get body() { return c.body?.(); },
  });
  const form = (fields: Record<string, string>, files: Array<[string, string, string]> = []): FormData => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.append(key, value);
    for (const [key, name, text] of files) data.append(key, new File([text], name));
    return data;
  };
  const repo = f.repo;
  const gitQ = (route: string, more = "", path = repo) => `/api/git/${route}?path=${q(path)}${more}`;

  /** Every way out of the project, against a route that reads and one that writes. */
  const refused: Array<[string, string]> = [
    ["a folder outside every project", "/etc"],
    ["a parent reached with dot-dot", `${repo}/../../outside`],
    ["a sibling that shares the prefix", f.sibling],
    ["a symlink that leads outside", at("escape-dir")],
    ["a file behind a symlinked folder", at("escape-dir/outside.txt")],
    ["a symlink to a file outside", at("escape-file")],
    ["a dangling symlink", at("dangling")],
    ["the reserved credentials folder", at(".topics-secrets")],
    ["the credentials folder in another case", at(".Topics-Secrets/key")],
    ["a symlink to the credentials folder", at("secret-link/key")],
    ["a Windows drive path", "C:\\Users\\someone\\project"],
    ["a Windows path with forward slashes", "C:/Users/someone/project"],
    ["a UNC path", "\\\\server\\share\\project"],
    ["backslashes used to climb", `${repo}\\..\\..\\outside`],
    ["a home shorthand outside every project", "~/outside"],
  ];

  return [
    post("register the files project", "/api/projects", { name: "files", path: repo }, "shape"),
    post("register the plain folder", "/api/projects", { name: "plain", path: f.plain }, "shape"),

    ...refused.flatMap(([why, path]): Case[] => [
      get(`read refused: ${why}`, `/api/files/content?path=${q(path)}`),
      post(`write refused: ${why}`, "/api/files/save", { path, content: "x" }),
    ]),
    get("a symlink that stays inside is followed", `/api/files/content?path=${q(at("inside-link/index.ts"))}`),
    get("a home shorthand into a project", `/api/files/content?path=${q("~/projects/files/src/index.ts")}`),
    get("content of a missing file", `/api/files/content?path=${q(at("missing.txt"))}`),
    get("content without a path", "/api/files/content"),

    get("tree of the files project", `/api/files?path=${q(repo)}&depth=3`, "value", { unordered: true }),
    get("tree of a file", `/api/files?path=${q(at("long.txt"))}`),
    get("tree of a missing folder", `/api/files?path=${q(at("missing"))}`),
    get("flat list", `/api/files/flat?path=${q(repo)}`, "value", { unordered: true }),
    get("search", `/api/files/search?path=${q(repo)}&q=export+const`, "value", { unordered: true }),
    get("search, regex and case", `/api/files/search?path=${q(repo)}&q=ans.er&regex=true&caseSensitive=true`, "value", { unordered: true }),
    get("search without a query", `/api/files/search?path=${q(repo)}`),
    get("search outside every project", "/api/files/search?path=%2Fetc&q=root"),
    get("package scripts", `/api/files/package-scripts?path=${q(repo)}`),

    get("status with every kind of change", gitQ("status")),
    get("status of a subfolder", gitQ("status", "", f.sub)),
    get("status of a folder that is not a repository", gitQ("status", "", f.plain)),
    get("status outside every project", gitQ("status", "", "/etc")),
    get("diff of the tree", gitQ("diff", "&file=long.txt")),
    get("diff of a staged file", gitQ("diff", "&file=src/staged.ts")),
    get("show at HEAD", gitQ("show", "&file=long.txt")),
    get("show at HEAD from a subfolder", gitQ("show", "&file=index.ts", f.sub)),
    get("show the index side", gitQ("show", "&file=src/staged.ts&side=index")),
    get("show a file that revision does not have", gitQ("show", "&file=nope.txt")),
    get("show with a bad revision", gitQ("show", "&file=long.txt&rev=HEAD:x")),
    get("show with a bad side", gitQ("show", "&file=long.txt&side=work")),
    get("hunks of the tree", gitQ("hunks", "&file=long.txt")),
    get("hunks of the index", gitQ("hunks", "&file=src/staged.ts&side=staged")),
    get("line changes", gitQ("line-changes", "&file=long.txt")),
    get("log of the repository", gitQ("log"), "value", { keep: (b) => { kept.commit = b[0].hash; } }),
    get("log of a subfolder", gitQ("log", "&limit=5", f.sub)),
    later({ name: "files of a commit", method: "GET", path: () => gitQ("commit-files", `&hash=${kept.commit}`), match: "value" }),
    later({ name: "files of a commit, from a subfolder", method: "GET", path: () => gitQ("commit-files", `&hash=${kept.commit}`, f.sub), match: "value" }),
    get("files of a commit that is not there", gitQ("commit-files", "&hash=0000000000")),
    get("files of a commit with a bad hash", gitQ("commit-files", "&hash=HEAD")),
    get("branches", gitQ("branches")),
    get("branches of a folder that is not a repository", gitQ("branches", "", f.plain)),
    get("remotes", gitQ("remotes")),
    get("diff summary", gitQ("diff-summary")),

    post("apply a hunk: stage", "/api/git/apply-hunks", { path: repo, file: "long.txt", hunks: [0], action: "stage" }),
    get("hunks after staging one", gitQ("hunks", "&file=long.txt")),
    post("apply a hunk: unstage", "/api/git/apply-hunks", { path: repo, file: "long.txt", hunks: [0], action: "unstage" }),
    post("apply a hunk: discard", "/api/git/apply-hunks", { path: repo, file: "long.txt", hunks: [1], action: "discard" }),
    post("apply a hunk that is gone", "/api/git/apply-hunks", { path: repo, file: "long.txt", hunks: [7], action: "stage" }),
    post("apply hunks with a bad action", "/api/git/apply-hunks", { path: repo, file: "long.txt", hunks: [0], action: "drop" }),
    post("apply hunks without hunks", "/api/git/apply-hunks", { path: repo, file: "long.txt", hunks: [], action: "stage" }),

    post("stage a batch", "/api/git/stage", { path: repo, files: ["untracked.txt", "src/index.ts"] }),
    post("stage a file that is not there", "/api/git/stage", { path: repo, file: "nope.txt" }),
    post("stage without files", "/api/git/stage", { path: repo }),
    post("unstage one", "/api/git/unstage", { path: repo, file: "src/index.ts" }),
    post("unstage all", "/api/git/unstage-all", { path: repo }),
    get("status after unstaging all", gitQ("status")),
    post("discard a tracked and an untracked file", "/api/git/discard", { path: repo, files: ["src/index.ts", "untracked.txt"] }),
    post("discard outside the folder", "/api/git/discard", { path: f.sub, files: ["../../outside/outside.txt"] }),
    post("stage all of a subfolder", "/api/git/stage-all", { path: f.sub }),
    post("stage all of a folder with no repository", "/api/git/stage-all", { path: f.plain }),
    post("stage all", "/api/git/stage-all", { path: repo }),
    post("commit", "/api/git/commit", { path: repo, message: "from the contract" }),
    post("commit with nothing staged", "/api/git/commit", { path: repo, message: "empty" }, "keys"),
    post("commit without a message", "/api/git/commit", { path: repo }),
    post("push", "/api/git/push", { path: repo }, "keys"),
    post("fetch", "/api/git/fetch", { path: repo }, "keys"),
    post("pull", "/api/git/pull", { path: repo }, "keys"),
    post("push of a folder with no repository", "/api/git/push", { path: f.plain }, "keys"),

    post("checkout a branch", "/api/git/checkout", { path: repo, branch: "side" }),
    post("checkout a bad name", "/api/git/checkout", { path: repo, branch: "a;b" }),
    post("checkout a branch that is not there", "/api/git/checkout", { path: repo, branch: "nope" }, "keys"),
    post("checkout back", "/api/git/checkout", { path: repo, branch: "main" }),
    post("create a branch", "/api/git/create-branch", { path: repo, name: "feature/one", checkout: false }),
    post("create a branch that exists", "/api/git/create-branch", { path: repo, name: "side" }, "keys"),
    post("delete a branch", "/api/git/delete-branch", { path: repo, name: "feature/one" }),
    post("delete a branch with a bad name", "/api/git/delete-branch", { path: repo, name: "-f x" }),
    post("add a remote", "/api/git/remote-add", { path: repo, name: "second", url: "https://example.com/r.git" }),
    post("add a remote that looks like a flag", "/api/git/remote-add", { path: repo, name: "third", url: "--upload-pack=x" }),
    get("remotes after the add", gitQ("remotes")),
    post("remove a remote", "/api/git/remote-remove", { path: repo, name: "second" }),
    post("remove a remote that is not there", "/api/git/remote-remove", { path: repo, name: "second" }, "keys"),
    post("commit message: not a repository", "/api/git/ai-commit-message", { path: f.plain }),
    post("init a repository", "/api/git/init", { path: f.plain }),
    get("status of the new repository", gitQ("status", "", f.plain)),
    get("branches of the new repository", gitQ("branches", "", f.plain)),

    post("commit message: nothing staged", "/api/git/ai-commit-message", { path: repo }),

    post("save a file", "/api/files/save", { path: at("saved.txt"), content: "alpha\r\nbeta  \r\ngamma\n" }),
    post("save without content", "/api/files/save", { path: at("saved.txt") }),
    post("apply an edit", "/api/files/apply-edit", { filePath: at("saved.txt"), searchText: "alpha", replaceText: "ALPHA" }),
    post("apply an edit across line endings", "/api/files/apply-edit", { filePath: at("saved.txt"), searchText: "ALPHA\nbeta", replaceText: "one\ntwo" }),
    post("apply an edit that does not match", "/api/files/apply-edit", { filePath: at("saved.txt"), searchText: "delta", replaceText: "x" }),
    post("apply an edit to a missing file", "/api/files/apply-edit", { filePath: at("missing.txt"), searchText: "a", replaceText: "b" }),
    post("apply an edit without a search", "/api/files/apply-edit", { filePath: at("saved.txt") }),
    post("undo the edit", "/api/files/undo-edit", { filePath: at("saved.txt") }),
    get("content after the undo", `/api/files/content?path=${q(at("saved.txt"))}`),
    post("undo with no backup", "/api/files/undo-edit", { filePath: at("long.txt") }),

    post("create a file", "/api/files/create", { path: at("made/new.txt") }),
    post("create a folder", "/api/files/create", { path: at("made/dir"), type: "dir" }),
    post("create what exists", "/api/files/create", { path: at("made/new.txt") }),
    post("rename", "/api/files/rename", { oldPath: at("made/new.txt"), newPath: at("made/renamed.txt") }),
    post("rename a missing file", "/api/files/rename", { oldPath: at("made/new.txt"), newPath: at("made/other.txt") }),
    post("rename onto a file", "/api/files/rename", { oldPath: at("made/renamed.txt"), newPath: at("long.txt") }),
    post("rename out of the project", "/api/files/rename", { oldPath: at("made/renamed.txt"), newPath: at("escape-dir/x") }),
    post("move", "/api/files/move", { from: at("made/renamed.txt"), to: at("made/dir/moved.txt") }),
    post("move out of the project", "/api/files/move", { from: at("made/dir/moved.txt"), to: "/tmp/x" }),
    post("copy a folder", "/api/files/copy", { from: at("made"), to: at("made-copy") }),
    post("copy onto itself", "/api/files/copy", { from: at("made"), to: at("made-copy") }),
    post("copy from outside", "/api/files/copy", { from: at("escape-file"), to: at("stolen.txt") }),
    post("duplicate a file", "/api/files/duplicate", { path: at("long.txt") }),
    post("duplicate it again", "/api/files/duplicate", { path: at("long.txt") }),
    post("duplicate the duplicate", "/api/files/duplicate", { path: at("long copy.txt") }),
    post("duplicate a folder", "/api/files/duplicate", { path: at("made") }),
    post("duplicate a missing file", "/api/files/duplicate", { path: at("missing.txt") }),
    del("delete a folder", "/api/files/delete", { path: at("made-copy") }),
    del("delete a missing file", "/api/files/delete", { path: at("made-copy") }),
    del("delete outside every project", "/api/files/delete", { path: at("escape-file") }),
    post("reveal a missing path", "/api/files/reveal", { path: at("missing.txt") }),
    post("reveal with an unknown action", "/api/files/reveal", { path: at("long.txt"), action: "run" }),
    post("open a file is refused", "/api/files/reveal", { path: at("long.txt"), action: "open" }),
    post("reveal outside every project", "/api/files/reveal", { path: at("escape-dir") }),

    post("upload into the project", "/api/files/upload", undefined, "value", {
      form: () => form({ targetDir: at("made"), relativePaths: JSON.stringify(["up/a.txt", "up/a.txt"]), emptyDirs: JSON.stringify(["up/empty"]) }, [["files", "a.txt", "first"], ["files", "a.txt", "second"]]),
    }),
    post("upload that climbs out", "/api/files/upload", undefined, "value", {
      form: () => form({ targetDir: at("made"), relativePaths: JSON.stringify(["../../x.txt"]) }, [["files", "x.txt", "x"]]),
    }),
    post("upload with backslashes that climb out", "/api/files/upload", undefined, "value", {
      form: () => form({ targetDir: at("made"), relativePaths: JSON.stringify(["..\\..\\x.txt"]) }, [["files", "x.txt", "x"]]),
    }),
    post("upload through a symlink", "/api/files/upload", undefined, "value", {
      form: () => form({ targetDir: repo, relativePaths: JSON.stringify(["escape-dir/x.txt"]) }, [["files", "x.txt", "x"]]),
    }),
    post("upload outside every project", "/api/files/upload", undefined, "value", { form: () => form({ targetDir: "/etc" }, [["files", "x.txt", "x"]]) }),
    post("upload nothing", "/api/files/upload", undefined, "value", { form: () => form({ targetDir: repo }) }),

    post("upload an attachment", "/api/upload", undefined, "value", {
      form: () => form({}, [["file", "note one.txt", "attached"]]),
      keep: (b) => { kept.upload = b.path; },
    }),
    later({ name: "read the attachment back", method: "GET", path: () => `/api/media?path=${q(kept.upload)}`, match: "value" }),
    later({ name: "read a range of it", method: "GET", path: () => `/api/media?path=${q(kept.upload)}`, headers: { range: "bytes=1-4" }, match: "value" }),
    later({ name: "read past its end", method: "GET", path: () => `/api/media?path=${q(kept.upload)}`, headers: { range: "bytes=900-" }, match: "value" }),
    post("upload active content", "/api/upload", undefined, "value", { form: () => form({}, [["file", "page.html", "<script>1</script>"]]) }),
    post("upload without a file", "/api/upload", undefined, "value", { form: () => form({}) }),
    get("media the cleanup has removed", "/api/media-cleanup/removed"),
    get("media outside every folder", "/api/media?path=%2Fetc%2Fpasswd"),
    get("media that is a folder", `/api/media?path=${q(repo)}`),
    post("paste an image", "/api/upload-image", { dataUrl: "data:image/png;base64,iVBORw0KGgo=", mimeType: "image/png" }),
    post("paste without a data url", "/api/upload-image", { dataUrl: "nope", mimeType: "image/png" }),

    post("a topic for context files", "/api/topics", { name: "Context" }, "shape", { keep: (b) => { kept.topic = b.id; kept.session = b.sessionKey; } }),
    later({
      name: "upload a context file", method: "POST", path: () => "/api/context-upload", match: "value",
      form: () => form({ topicId: kept.topic }, [["file", "context.txt", "context"]]),
      keep: (b) => { kept.context = b.path; },
    }),
    post("upload a context file with a bad topic", "/api/context-upload", undefined, "value", {
      form: () => form({ topicId: "../x" }, [["file", "context.txt", "context"]]),
    }),
    later({ name: "delete a context file outside its storage", method: "DELETE", path: () => "/api/context-file", body: () => ({ topicId: kept.topic, filePath: at("long.txt") }), match: "value" }),
    later({ name: "delete the context file", method: "DELETE", path: () => "/api/context-file", body: () => ({ topicId: kept.topic, filePath: kept.context }), match: "value" }),

    later({ name: "seed a root message", method: "POST", path: () => "/api/test/seed-message", body: () => ({ sessionKey: kept.session, role: "user", content: "first", sortOrder: 0 }), match: "shape", keep: (b) => { kept.message = b.id ?? b.messageId ?? b.message?.id; } }),
    later({ name: "switch to a branch", method: "POST", path: () => `/api/messages/${kept.message}/switch-branch`, body: () => ({ branchIndex: 0 }), match: "shape" }),
    later({ name: "switch without an index", method: "POST", path: () => `/api/messages/${kept.message}/switch-branch`, body: () => ({}), match: "value" }),
    later({ name: "delete a message", method: "DELETE", path: () => `/api/messages/${kept.message}`, match: "value" }),
    later({ name: "delete a message that is gone", method: "DELETE", path: () => `/api/messages/${kept.message}`, match: "value" }),

    get("disk space", "/api/disk-space", "keys"),
    post("measure the disk space", "/api/disk-space/measure", {}, "keys"),
    get("what is open", "/api/open", "keys"),
    { name: "turn the readable fallback off", method: "PUT", path: "/api/readable-view/settings", body: { fallbackEnabled: false, model: "" }, match: "shape" },
    post("readable view with the fallback off", "/api/readable-view", { toolName: "tool", value: { a: 1 } }),
    post("readable view without a value", "/api/readable-view", { toolName: "tool" }),
    post("tool phrase with the fallback off", "/api/tool-phrase", { toolName: "tool", argKeys: ["a"] }),
    post("tool phrase without a tool", "/api/tool-phrase", {}),
  ];
}

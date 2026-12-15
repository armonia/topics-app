// node --test tools/broker.test.mjs
// The broker of the wall: a push from a group only proposes (new branches, then a PR), never lands on the default
// branch, a protected one or a branch of the owner, never rewrites or deletes; gh never merges. A real git client pushes
// through the real broker to a fake GitHub (git http-backend on bare repos, and the few REST answers the broker reads).
// No sandbox here: it runs on Linux too (CI).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer, request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ghPlan, pushPlan, startBroker } from "./broker.mjs";

const ZERO = "0".repeat(40);
let root, ghRoot, bare, gitServer, gitPort, broker, branchesFile;
const apiCalls = [];

const git = (args, cwd, env = {}) => new Promise((ok) => execFile("git", args, { cwd, env: { ...clientEnv, ...env }, timeout: 60_000 }, (err, out, errOut) =>
  ok({ code: err ? (err.code ?? 1) : 0, out: String(out).trim(), err: String(errOut).trim() })));
const bareRev = (ref) => { try { return execFileSync("git", ["--git-dir", bare, "rev-parse", "--verify", "-q", ref], { encoding: "utf8" }).trim(); } catch { return null; } };
let clientEnv;

// GitHub, faked: the git endpoints through `git http-backend`, the REST answers from the same bare repo
function fakeGithub() {
  return {
    token: async () => "token-finto",
    api: async (method, apiPath) => {
      apiCalls.push(`${method} ${apiPath}`);
      const u = new URL(apiPath, "http://x");
      if (u.pathname === "/repos/o/r") return { status: 200, json: { private: true, default_branch: execFileSync("git", ["--git-dir", bare, "symbolic-ref", "--short", "HEAD"], { encoding: "utf8" }).trim() } };
      if (u.pathname === "/repos/o/r/branches" && u.searchParams.get("protected") === "true") return { status: 200, json: [{ name: "protetto" }] };
      const ref = u.pathname.match(/^\/repos\/o\/r\/git\/ref\/(heads\/.+)$/);
      if (ref) return bareRev(`refs/${decodeURIComponent(ref[1])}`) ? { status: 200, json: {} } : { status: 404, json: {} };
      return { status: 404, json: null };
    },
    request: (opts, cb) => request({ host: "127.0.0.1", port: gitPort, ...opts }, cb),
  };
}

before(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "broker-test-")));
  ghRoot = path.join(root, "github");
  bare = path.join(ghRoot, "o", "r.git");
  clientEnv = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"), GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Jarvis", GIT_AUTHOR_EMAIL: "j@example.com", GIT_COMMITTER_NAME: "Jarvis", GIT_COMMITTER_EMAIL: "j@example.com" };
  writeFileSync(clientEnv.GIT_CONFIG_GLOBAL, "");
  // the owner's repo on «GitHub»: default branch `sviluppo` (not main: the broker must read it), a branch of the owner,
  // a protected one, a tag
  const seed = path.join(root, "seme");
  mkdirSync(seed);
  await git(["init", "-q", "-b", "sviluppo"], seed);
  await git(["commit", "-q", "--allow-empty", "-m", "base"], seed);
  for (const b of ["main", "del-proprietario", "protetto"]) await git(["branch", b], seed);
  await git(["tag", "v1"], seed);
  mkdirSync(path.dirname(bare), { recursive: true });
  await git(["clone", "-q", "--bare", seed, bare], root);
  await git(["--git-dir", bare, "config", "http.receivepack", "true"], root);
  gitServer = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const p = spawn("git", ["http-backend"], { env: { ...process.env, GIT_PROJECT_ROOT: ghRoot, GIT_HTTP_EXPORT_ALL: "1", REQUEST_METHOD: req.method,
      PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), CONTENT_TYPE: req.headers["content-type"] || "", HTTP_CONTENT_ENCODING: req.headers["content-encoding"] || "",
      ...(req.headers["content-length"] ? { CONTENT_LENGTH: req.headers["content-length"] } : {}) } });
    req.pipe(p.stdin);
    const out = [];
    p.stdout.on("data", (c) => out.push(c));
    p.on("close", () => {
      const all = Buffer.concat(out);
      const cut = all.indexOf("\r\n\r\n");
      const head = all.subarray(0, cut).toString("latin1").split("\r\n");
      const headers = {};
      let status = 200;
      for (const l of head) {
        const [k, ...v] = l.split(":");
        if (/^status$/i.test(k)) status = parseInt(v.join(":"), 10);
        else headers[k] = v.join(":").trim();
      }
      res.writeHead(status, headers);
      res.end(all.subarray(cut + 4));
    });
  });
  gitPort = await new Promise((ok) => gitServer.listen(0, "127.0.0.1", () => ok(gitServer.address().port)));
  branchesFile = path.join(root, "guest-branches.json");
  broker = await startBroker({ ghProfile: "/nonexistent", stateDir: root, note: () => {}, dirs: [root], homes: { [root]: "o/r" }, github: fakeGithub(), branchesFile });
  clientEnv = { ...clientEnv, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${broker.url}/git/github.com/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" };
});
after(() => {
  broker?.close();
  gitServer?.close();
  rmSync(root, { recursive: true, force: true });
});

// a clone of the group's repo in the guest's folder, as the wall tells the guest to work
async function guestClone(name) {
  const dir = path.join(root, name);
  const r = await git(["clone", "-q", "https://github.com/o/r", dir], root);
  assert.equal(r.code, 0, r.err);
  return dir;
}
const rejected = (r, re) => {
  assert.notEqual(r.code, 0, `push accettato: ${r.out} ${r.err}`);
  assert.match(r.err, re, r.err);
};

test("push: il ramo principale (letto da GitHub), un ramo protetto e uno del proprietario non si toccano", async () => {
  const c = await guestClone("clone-protetti");
  await git(["commit", "-q", "--allow-empty", "-m", "dall'ospite"], c);
  const before = { sviluppo: bareRev("sviluppo"), protetto: bareRev("protetto"), proprietario: bareRev("del-proprietario"), main: bareRev("main") };
  rejected(await git(["push", "origin", "HEAD:sviluppo"], c), /\[remote rejected\] HEAD -> sviluppo \(muro: sviluppo è il ramo principale/);
  rejected(await git(["push", "origin", "HEAD:protetto"], c), /muro: protetto è un ramo protetto/);
  rejected(await git(["push", "origin", "HEAD:del-proprietario"], c), /muro: del-proprietario non l'ha creato un ospite/);
  rejected(await git(["push", "origin", "HEAD:main"], c), /muro: main non l'ha creato un ospite/);
  assert.deepEqual({ sviluppo: bareRev("sviluppo"), protetto: bareRev("protetto"), proprietario: bareRev("del-proprietario"), main: bareRev("main") }, before);
});

test("push: un ramo nuovo si crea e poi va avanti; niente --force, +refspec, cancellazioni, tag, --mirror, --all", async () => {
  const c = await guestClone("clone-ramo");
  await git(["checkout", "-q", "-b", "ospite-1"], c);
  await git(["commit", "-q", "--allow-empty", "-m", "primo"], c);
  const created = await git(["push", "-q", "origin", "ospite-1"], c);
  assert.equal(created.code, 0, created.err);
  assert.deepEqual(JSON.parse(readFileSync(branchesFile, "utf8"))["o/r"], ["ospite-1"], "il ramo creato dall'ospite è annotato");
  await git(["commit", "-q", "--allow-empty", "-m", "secondo"], c);
  const forward = await git(["push", "-q", "origin", "ospite-1"], c);
  assert.equal(forward.code, 0, forward.err);
  const tip = bareRev("ospite-1");
  assert.equal(tip, (await git(["rev-parse", "HEAD"], c)).out);
  // history rewritten: refused with --force and with +refspec, the branch stays where it was
  await git(["commit", "-q", "--amend", "--allow-empty", "-m", "riscritto"], c);
  rejected(await git(["push", "--force", "origin", "ospite-1"], c), /muro: solo in avanti/);
  rejected(await git(["push", "origin", "+ospite-1:ospite-1"], c), /muro: solo in avanti/);
  rejected(await git(["push", "--force-with-lease", "origin", "ospite-1"], c), /muro: solo in avanti/);
  assert.equal(bareRev("ospite-1"), tip);
  rejected(await git(["push", "origin", "--delete", "ospite-1"], c), /muro: niente cancellazioni/);
  rejected(await git(["push", "origin", ":refs/heads/ospite-1"], c), /muro: niente cancellazioni/);
  assert.equal(bareRev("ospite-1"), tip);
  await git(["tag", "v2"], c);
  rejected(await git(["push", "origin", "v2"], c), /muro: solo rami nuovi: niente tag/);
  rejected(await git(["push", "--tags", "origin"], c), /muro: solo rami nuovi: niente tag/);
  assert.equal(bareRev("v2"), null);
  rejected(await git(["push", "--mirror", "origin"], c), /muro: /);
  rejected(await git(["push", "--all", "--force", "origin"], c), /muro: /);
  assert.equal(bareRev("ospite-1"), tip);
  assert.notEqual(bareRev("sviluppo"), null);
});

test("push: le regole, una per una", () => {
  const facts = { defaultBranch: "trunk", branches: { trunk: { exists: true }, p: { exists: true, protected: true }, x: { exists: true }, g: { exists: true }, n: { exists: false } }, guestBranches: new Set(["g"]) };
  const a = "a".repeat(40), b = "b".repeat(40);
  const one = (old, nu, ref) => pushPlan([{ old, new: nu, ref }], facts);
  assert.match(one(a, b, "refs/heads/trunk").refused.get("refs/heads/trunk"), /ramo principale/);
  assert.match(one(a, b, "refs/heads/p").refused.get("refs/heads/p"), /protetto/);
  assert.match(one(ZERO, b, "refs/heads/x").refused.get("refs/heads/x"), /esiste già/, "un «nuovo» ramo che esiste già");
  assert.match(one(a, b, "refs/heads/x").refused.get("refs/heads/x"), /non l'ha creato un ospite/);
  assert.match(one(a, ZERO, "refs/heads/g").refused.get("refs/heads/g"), /cancellazioni/);
  assert.match(one(ZERO, b, "refs/tags/t").refused.get("refs/tags/t"), /niente tag/);
  assert.match(one(ZERO, b, "refs/notes/commits").refused.get("refs/notes/commits"), /niente tag né altri riferimenti/);
  assert.deepEqual(one(ZERO, b, "refs/heads/n"), { creates: ["n"], updates: [] });
  assert.deepEqual(one(a, b, "refs/heads/g").updates.map((c) => c.ref), ["refs/heads/g"]);
  // one refused command refuses the whole push
  assert.ok(pushPlan([{ old: ZERO, new: b, ref: "refs/heads/n" }, { old: a, new: b, ref: "refs/heads/trunk" }], facts).refused);
});

test("gh del broker: niente merge delle PR né api in scrittura", () => {
  const ctx = { dirs: ["/w/progetto"], homes: { "/w/progetto": "o/r" } };
  for (const args of [["pr", "merge", "1"], ["pr", "merge", "1", "--auto", "--squash"], ["pr", "merge", "--admin", "-R", "o/r", "1"],
    ["api", "-X", "PUT", "repos/o/r/pulls/1/merge"], ["api", "--method", "POST", "repos/o/r/merges"], ["api", "-X", "PATCH", "repos/o/r/git/refs/heads/main"]]) {
    assert.match(ghPlan(args, "/w/progetto", ctx).error ?? "", /non è disponibile/, args.join(" "));
  }
  assert.ok(ghPlan(["pr", "create", "--head", "ospite-1"], "/w/progetto", ctx).full);
});

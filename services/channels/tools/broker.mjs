// Ponte verso GitHub per i turni murati (era broker.js di group-guard, importato da lì fino al 14/12: codice che gira
// fuori dal muro non sta più in una cartella che un gruppo può aprire). Il token di gh resta in questo processo: il Bash
// nel sandbox parla con 127.0.0.1 e non lo vede mai, né in un file né in una variabile d'ambiente.
//   /<key>/git/github.com/<owner>/<repo>/...  proxy smart-HTTP per fetch/pull/push
//   /<key>/gh                                 esegue gh per conto dello shim
// Il token vale solo per i repo del turno (`homes`: l'origin GitHub delle `paths` del gruppo, letto dal ponte all'avvio).
// Prima la cartella di lavoro la dichiarava l'ospite nella richiesta, e -R era libero: dal canale di collaudo una POST
// che dichiarava ~/Projects/Jarvis/group-guard listava le PR di un repo privato del proprietario (14/12).
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { gunzipSync, inflateSync } from "node:zlib";
import { inside } from "./guest-policy.mjs";

const GH = "/opt/homebrew/bin/gh";
const TTL = 5 * 60 * 1000;

// Solo gli endpoint del protocollo git: con questo proxy non si chiama l'API.
const GIT_PATH = /^\/git\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/.*)$/;

// Sottocomandi gh ammessi; null = tutte le azioni salvo quelle negate. Fuori restano auth (stampa il token), api,
// extension, alias, config, e ciò che fa girare git o apre il browser.
const GH_ALLOW = {
  // merge: the PR is the owner's review, a guest never closes it on its own (16/12: `gh pr merge` passed)
  pr: { deny: ["checkout", "merge"] },
  issue: { deny: ["develop"] },
  run: { deny: ["download"] },
  workflow: { allow: ["list", "view", "run"] },
  repo: { allow: ["view"] },
};

const pkt = (s) => (s.length + 4).toString(16).padStart(4, "0") + s;

// «owner/repo» da come lo scrive chi chiama: owner/repo, github.com/owner/repo, un URL https o ssh di GitHub
export function repoName(raw) {
  const m = String(raw || "").trim().replace(/\.git$/, "").match(/^(?:(?:https?:\/\/|ssh:\/\/git@|git@)?github\.com[/:])?([\w.-]+)\/([\w.-]+)\/?$/i);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

// I repo che il gh di questa richiesta nomina con -R/--repo (tutte le forme), o [] se nessuno.
export function explicitRepos(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-R" || a === "--repo") out.push(args[i + 1] ?? "");
    else if (a.startsWith("--repo=")) out.push(a.slice(7));
    else if (/^-R./.test(a)) out.push(a.slice(2));
  }
  return out;
}

// La riga di gh da eseguire, o {error}. `cwd` è già risolta; `homes` mappa ogni cartella del turno che è un repo nel suo
// «owner/repo». Il repo si fissa sempre qui: con -R deve essere un repo del turno, senza è quello della cartella.
export function ghPlan(args, cwd, { dirs, homes }) {
  const [sub, action] = args;
  const rule = GH_ALLOW[sub];
  if (!rule || (rule.allow && !rule.allow.includes(action)) || rule.deny?.includes(action))
    return { error: `\`gh ${[sub, action].filter(Boolean).join(" ")}\` non è disponibile nelle chat di gruppo (ammessi: pr, issue, run, workflow list/view/run, repo view).` };
  if (args.some((a) => a === "--web" || a === "-w")) return { error: "--web non è disponibile nelle chat di gruppo" };
  if (!inside(cwd, dirs)) return { error: "gh gira solo nelle cartelle di questo gruppo" };
  const allowed = new Set(Object.values(homes));
  const named = explicitRepos(args);
  if (named.length) {
    const bad = named.find((r) => !allowed.has(repoName(r)));
    if (bad !== undefined) return { error: `gh: il repo «${bad}» non è fra quelli di questo gruppo (${[...allowed].join(", ") || "nessuno"})` };
    return { full: args };
  }
  const home = Object.keys(homes).find((d) => inside(cwd, [d]));
  // a clone in the work folder is not a project of the turn: there the repo is named with -R (still one of the turn's)
  if (!home) return { error: `gh: fuori dai progetti del gruppo nomina il repo con -R (${[...allowed].join(", ") || "nessuno"}), per esempio \`gh pr create -R <repo> --head <ramo>\`` };
  const repo = homes[home];
  // `repo view` vuole il repo come argomento: lo si mette in fondo (dopo `--json campo` resta un argomento a sé)
  return { full: sub === "repo" ? [...args, repo] : [sub, action, "-R", repo, ...args.slice(2)] };
}

// ---- push: the PR is mandatory (16/12). Until then the broker let a guest push on any branch of the group's repos,
// `main` included. Now a push only creates a new branch, or moves forward a branch that a guest created through the
// broker; never the default branch (read from GitHub), a protected branch, a tag or another ref, never a deletion,
// never a rewrite (`--force`, `+refspec`). `--mirror` and `--all` carry those commands and are refused with them.
const ZERO = "0".repeat(40);
const pktBuf = (b) => Buffer.concat([Buffer.from((b.length + 4).toString(16).padStart(4, "0")), b]);

// The ref commands of a receive-pack request (`<old> <new> <ref>`, the capabilities after NUL on the first one), the
// push options if any, and the pack that follows. Throws on anything it does not know (fail closed).
export function parsePush(body) {
  const cmds = [];
  let caps = [];
  let pos = 0;
  const next = () => {
    if (pos + 4 > body.length) throw new Error("richiesta di push tronca");
    const head = body.subarray(pos, pos + 4).toString("latin1");
    if (!/^[0-9a-f]{4}$/.test(head)) throw new Error("richiesta di push non valida");
    const len = parseInt(head, 16);
    if (len === 0) { pos += 4; return null; }
    if (len < 5 || pos + len > body.length) throw new Error("richiesta di push non valida");
    const line = body.subarray(pos + 4, pos + len);
    pos += len;
    return line;
  };
  for (let line; (line = next()) !== null; ) {
    const nul = line.indexOf(0);
    if (nul >= 0) caps = line.subarray(nul + 1).toString("utf8").trim().split(" ").filter(Boolean);
    const text = (nul >= 0 ? line.subarray(0, nul) : line).toString("utf8").replace(/\n$/, "");
    if (text.startsWith("shallow ")) continue;
    const m = text.match(/^([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)$/);
    if (!m) throw new Error(`comando di push non riconosciuto: ${text.slice(0, 60)}`);
    cmds.push({ old: m[1], new: m[2], ref: m[3] });
  }
  if (caps.includes("push-options")) while (next() !== null);
  return { cmds, caps, pack: body.subarray(pos) };
}

// Which commands go and which not. `facts`: the default branch, for each branch named {exists, protected}, and the
// branches the guests created through the broker. {refused: Map ref → reason} or {creates, updates}.
export function pushPlan(cmds, facts) {
  if (!cmds.length) return { refused: new Map([["", "push senza rami"]]) };
  const refused = new Map();
  const creates = [], updates = [];
  for (const c of cmds) {
    const name = c.ref.startsWith("refs/heads/") ? c.ref.slice("refs/heads/".length) : null;
    const b = (name && facts.branches[name]) || {};
    let why = null;
    if (!name) why = "solo rami nuovi: niente tag né altri riferimenti";
    else if (c.new === ZERO) why = "niente cancellazioni di rami";
    else if (name === facts.defaultBranch) why = `${name} è il ramo principale: si propone con una PR`;
    else if (b.protected) why = `${name} è un ramo protetto: si propone con una PR`;
    else if (c.old === ZERO) {
      if (b.exists) why = `${name} esiste già: pusha su un ramo nuovo`;
      else creates.push(name);
    } else if (!facts.guestBranches.has(name)) why = `${name} non l'ha creato un ospite: pusha su un ramo nuovo e apri una PR`;
    else updates.push(c);
    if (why) refused.set(c.ref, why);
  }
  return refused.size ? { refused } : { creates, updates };
}

// The commits of a pack and their parents (sha → [parent]), deltas resolved when their base is in the pack. What cannot
// be resolved is left out: a check that needs it fails closed.
function applyDelta(base, delta) {
  let p = 0;
  const varint = () => { let v = 0, s = 0, b; do { b = delta[p++]; v += (b & 0x7f) * 2 ** s; s += 7; } while (b & 0x80); return v; };
  varint();
  const out = Buffer.alloc(varint());
  let o = 0;
  while (p < delta.length) {
    const op = delta[p++];
    if (op & 0x80) {
      let off = 0, len = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) off += delta[p++] * 2 ** (8 * i);
      for (let i = 0; i < 3; i++) if (op & (1 << (4 + i))) len += delta[p++] * 2 ** (8 * i);
      base.copy(out, o, off, off + (len || 0x10000));
      o += len || 0x10000;
    } else if (op) {
      delta.copy(out, o, p, p + op);
      o += op;
      p += op;
    } else throw new Error("delta non valido");
  }
  return out;
}
export function packCommits(pack) {
  const commits = new Map();
  if (pack.length < 12 || pack.subarray(0, 4).toString("latin1") !== "PACK") return commits;
  const count = pack.readUInt32BE(8);
  const byOffset = new Map(), byCommitSha = new Map(), deltas = [];
  const addCommit = (e) => {
    const sha = createHash("sha1").update(`commit ${e.data.length}\0`).update(e.data).digest("hex");
    byCommitSha.set(sha, e);
    const head = e.data.toString("utf8").split("\n\n")[0];
    commits.set(sha, [...head.matchAll(/^parent ([0-9a-f]{40})$/gm)].map((x) => x[1]));
  };
  let pos = 12;
  for (let i = 0; i < count; i++) {
    const start = pos;
    let b = pack[pos++];
    const type = (b >> 4) & 7;
    while (b & 0x80) b = pack[pos++];
    let base = null;
    if (type === 6) {
      b = pack[pos++];
      let off = b & 0x7f;
      while (b & 0x80) { b = pack[pos++]; off = (off + 1) * 128 + (b & 0x7f); }
      base = { offset: start - off };
    } else if (type === 7) {
      base = { sha: pack.subarray(pos, pos + 20).toString("hex") };
      pos += 20;
    }
    const r = inflateSync(pack.subarray(pos), { info: true });
    pos += r.engine.bytesWritten;
    const e = { type: base ? 0 : type, data: type === 1 || base ? r.buffer : null, base };
    byOffset.set(start, e);
    if (e.type === 1) addCommit(e);
    if (base) deltas.push(e);
  }
  // a delta takes the type of its base: resolve until nothing moves
  for (let moved = true; moved; ) {
    moved = false;
    for (const e of deltas) {
      if (e.type) continue;
      const base = e.base.offset !== undefined ? byOffset.get(e.base.offset) : byCommitSha.get(e.base.sha);
      if (!base?.type) continue;
      moved = true;
      if (base.type !== 1) { e.type = base.type; e.data = null; continue; }
      e.data = applyDelta(base.data, e.data);
      e.type = 1;
      addCommit(e);
    }
  }
  return commits;
}

// `next` comes after `old` without rewriting: `old` is reached walking the parents from `next` inside the pack. A
// legitimate update whose commits are already on GitHub (pushed on another branch) also lands here: it goes on a new
// branch instead (fail closed).
export function fastForward(old, next, commits) {
  const seen = new Set();
  const todo = [next];
  while (todo.length) {
    const x = todo.pop();
    if (x === old) return true;
    if (seen.has(x)) continue;
    seen.add(x);
    for (const p of commits.get(x) ?? []) todo.push(p);
  }
  return false;
}

// The answer git shows for a refused push: «! [remote rejected] main -> main (reason)» for each ref.
function refusedPushReply(cmds, caps, refused) {
  const report = Buffer.concat([
    pktBuf(Buffer.from("unpack ok\n")),
    ...cmds.map((c) => pktBuf(Buffer.from(`ng ${c.ref} muro: ${refused.get(c.ref) ?? "rifiutato insieme al resto del push"}\n`))),
    Buffer.from("0000"),
  ]);
  if (!caps.includes("side-band-64k") && !caps.includes("side-band")) return report;
  return Buffer.concat([pktBuf(Buffer.concat([Buffer.from([1]), report])), Buffer.from("0000")]);
}

const MAX_PUSH = 512 * 1024 * 1024;
const MAX_CHECKED_PACK = 64 * 1024 * 1024;
const readBody = async (req) => {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > MAX_PUSH) throw new Error("push troppo grande");
    chunks.push(c);
  }
  return Buffer.concat(chunks);
};

// GitHub as the broker reaches it: the token (gh of the owner), the REST API, the git endpoints. A test passes its own.
const realGithub = {
  token: () => new Promise((ok, ko) => execFile(GH, ["auth", "token"], (err, out) => (err || !out.trim() ? ko(new Error("gh auth token non risponde")) : ok(out.trim())))),
  api: (method, apiPath, token) => new Promise((ok) => {
    https.request({ host: "api.github.com", method, path: apiPath, headers: { authorization: `token ${token}`, "user-agent": "jarvis-channels", accept: "application/vnd.github+json" } }, (r) => {
      let b = "";
      r.on("data", (c) => (b += c));
      r.on("end", () => { let json = null; try { json = JSON.parse(b); } catch { /* not json */ } ok({ status: r.statusCode, json }); });
    }).on("error", () => ok({ status: 0, json: null })).end();
  }),
  request: (opts, cb) => https.request({ host: "github.com", ...opts }, cb),
};

export function startBroker({ ghProfile, stateDir, note, dirs = [], homes = {}, github = realGithub, branchesFile = path.join(stateDir, "guest-branches.json") }) {
  const key = randomBytes(16).toString("hex");
  const allowed = new Set(Object.values(homes));
  let token, tokenAt = 0;
  const vis = new Map();

  const getToken = async () => {
    if (Date.now() - tokenAt < TTL) return token;
    token = await github.token();
    tokenAt = Date.now();
    return token;
  };

  // A push from a group goes only to private repos: push-guard, which stops the names of people on public ones, does not
  // read the list of names inside the sandbox. The same answer gives the default branch.
  async function repoInfo(repo) {
    const hit = vis.get(repo);
    if (hit && Date.now() - hit.at < TTL) return hit;
    const r = await github.api("GET", `/repos/${repo}`, await getToken());
    const info = { priv: r.status === 200 && r.json?.private === true, defaultBranch: r.status === 200 ? r.json?.default_branch : null, at: Date.now() };
    vis.set(repo, info);
    return info;
  }
  const isPrivate = async (repo) => (await repoInfo(repo)).priv;

  // the branches the guests created through the broker, per repo (outside every sandbox: neither the Bash nor gh write here)
  const guestBranches = (repo) => {
    try { return new Set(JSON.parse(readFileSync(branchesFile, "utf8"))[repo] ?? []); } catch { return new Set(); }
  };
  const addGuestBranch = (repo, name) => {
    let all = {};
    try { all = JSON.parse(readFileSync(branchesFile, "utf8")); } catch { /* first one */ }
    all[repo] = [...new Set([...(all[repo] ?? []), name])];
    const tmp = `${branchesFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    renameSync(tmp, branchesFile);
  };

  async function pushFacts(repo, cmds) {
    const t = await getToken();
    const info = await repoInfo(repo);
    if (!info.defaultBranch) throw new Error(`ramo principale di ${repo} non letto`);
    const prot = new Set();
    for (let page = 1; ; page++) {
      const r = await github.api("GET", `/repos/${repo}/branches?protected=true&per_page=100&page=${page}`, t);
      if (r.status !== 200 || !Array.isArray(r.json)) throw new Error(`rami protetti di ${repo} non letti (${r.status})`);
      for (const b of r.json) prot.add(b.name);
      if (r.json.length < 100) break;
    }
    const branches = {};
    for (const c of cmds) {
      if (!c.ref.startsWith("refs/heads/")) continue;
      const name = c.ref.slice("refs/heads/".length);
      const r = await github.api("GET", `/repos/${repo}/git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`, t);
      if (r.status !== 200 && r.status !== 404) throw new Error(`ramo ${name} di ${repo} non letto (${r.status})`);
      branches[name] = { exists: r.status === 200, protected: prot.has(name) };
    }
    return { defaultBranch: info.defaultBranch, branches, guestBranches: guestBranches(repo) };
  }

  async function receivePack(req, res, m, url, repo) {
    const body = await readBody(req);
    const raw = /gzip/i.test(String(req.headers["content-encoding"] || "")) ? gunzipSync(body) : body;
    let parsed;
    try {
      parsed = parsePush(raw);
    } catch (e) {
      res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
      return res.end(Buffer.concat([pktBuf(Buffer.from(`unpack muro: ${e.message}\n`)), Buffer.from("0000")]));
    }
    let plan = pushPlan(parsed.cmds, await pushFacts(repo, parsed.cmds));
    if (!plan.refused && plan.updates.length) {
      const why = parsed.pack.length > MAX_CHECKED_PACK ? "aggiornamento troppo grande da controllare: pusha su un ramo nuovo"
        : "solo in avanti: niente --force né storia riscritta (pusha su un ramo nuovo)";
      const commits = parsed.pack.length > MAX_CHECKED_PACK ? new Map() : packCommits(parsed.pack);
      const bad = plan.updates.filter((c) => !fastForward(c.old, c.new, commits));
      if (bad.length) plan = { refused: new Map(bad.map((c) => [c.ref, why])) };
    }
    if (plan.refused) {
      note("broker", "git", `push refused ${repo}: ${[...plan.refused.entries()].map(([r, w]) => `${r} (${w})`).join("; ")}`);
      res.writeHead(200, { "content-type": "application/x-git-receive-pack-result" });
      return res.end(refusedPushReply(parsed.cmds, parsed.caps, plan.refused));
    }
    const headers = { ...req.headers, host: "github.com", "content-length": String(body.length) };
    delete headers["transfer-encoding"];
    headers.authorization = `Basic ${Buffer.from(`x-access-token:${await getToken()}`).toString("base64")}`;
    const up = github.request({ method: "POST", path: `/${m[1]}/${m[2]}.git/${m[3]}${url.search}`, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      const seen = [];
      r.on("data", (c) => { seen.push(c); res.write(c); });
      r.on("end", () => {
        res.end();
        // a branch is the guest's only once GitHub said it created it
        const text = Buffer.concat(seen);
        for (const name of plan.creates) if (text.includes(Buffer.from(`ok refs/heads/${name}\n`))) addGuestBranch(repo, name);
      });
    });
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(String(e.message));
    });
    up.end(body);
    note("broker", "git", `push ${repo} ${parsed.cmds.map((c) => c.ref).join(" ")}`);
  }

  async function git(req, res, m, url) {
    const repo = `${m[1]}/${m[2]}`.toLowerCase();
    const tail = m[3];
    const push = tail === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack" || tail.startsWith("info/lfs/");
    const ours = allowed.has(repo);
    if (push && !(ours && (await isPrivate(repo)))) {
      note("broker", "git", `refused ${repo}`);
      // ERR nel protocollo: git lo mostra come «remote error: …».
      const msg = `ERR muro: dalle chat di gruppo si pusha solo sui repo GitHub privati di questo gruppo (${repo} no).\n`;
      res.writeHead(200, { "content-type": "application/x-git-receive-pack-advertisement" });
      return res.end(pkt("# service=git-receive-pack\n") + "0000" + pkt(msg));
    }
    if (tail === "git-receive-pack" && req.method === "POST") return receivePack(req, res, m, url, repo);
    // fuori dai repo del gruppo si scarica come chiunque, senza il token: i pubblici sì, i privati no
    const headers = { ...req.headers, host: "github.com" };
    delete headers.authorization;
    if (ours) headers.authorization = `Basic ${Buffer.from(`x-access-token:${await getToken()}`).toString("base64")}`;
    const up = github.request({ method: req.method, path: `/${m[1]}/${m[2]}.git/${tail}${url.search}`, headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", (e) => {
      res.writeHead(502);
      res.end(String(e.message));
    });
    req.pipe(up);
    note("broker", "git", `${push ? "push" : "fetch"} ${repo}${ours ? "" : " (senza token)"}`);
  }

  async function gh(req, res) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const [cwdRaw, ...args] = Buffer.concat(chunks).toString("utf8").split("\0").slice(0, -1);
    const fail = (msg) => {
      res.writeHead(200, { "x-exit": "1" });
      res.end(`muro: ${msg}\n`);
    };
    let cwd;
    try {
      cwd = realpathSync.native(cwdRaw);
    } catch {
      return fail("cartella di lavoro inesistente");
    }
    const plan = ghPlan(args, cwd, { dirs, homes });
    if (plan.error) {
      note("broker", "gh", `negato ${args.slice(0, 2).join(" ")}`);
      return fail(plan.error);
    }
    const t = await getToken();
    const conf = mkdtempSync(path.join(stateDir, "gh-"));
    writeFileSync(path.join(conf, "hosts.yml"), `github.com:\n    oauth_token: ${t}\n    git_protocol: https\n`, { mode: 0o600 });
    // gh gira con GIT_DIR finto, così non esegue mai config o hook del repo (che il Bash di gruppo può scrivere): il
    // repo glielo diamo noi. L'ambiente è intero a elenco: niente di quello del ponte
    const env = {
      HOME: conf,
      PATH: "/opt/homebrew/bin:/usr/bin:/bin",
      TMPDIR: conf,
      GH_CONFIG_DIR: conf,
      GH_PROMPT_DISABLED: "1",
      GH_PAGER: "cat",
      GH_NO_UPDATE_NOTIFIER: "1",
      NO_COLOR: "1",
      BROWSER: "/usr/bin/false",
      GIT_DIR: "/nonexistent/jarvis-walled",
    };
    const p = spawn("/usr/bin/sandbox-exec", ["-f", ghProfile, GH, ...plan.full], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    p.stdout.on("data", (c) => out.push(c));
    p.stderr.on("data", (c) => out.push(c));
    const timer = setTimeout(() => p.kill(), 120_000);
    p.on("close", (code) => {
      clearTimeout(timer);
      rmSync(conf, { recursive: true, force: true });
      note("broker", "gh", `${args[0]} ${args[1] ?? ""} -> ${code}`);
      res.writeHead(200, { "x-exit": String(code ?? 1) });
      res.end(Buffer.concat(out));
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    const prefix = `/${key}`;
    // La chiave nel percorso tiene fuori le pagine web che chiamano 127.0.0.1.
    if (!url.pathname.startsWith(prefix + "/")) {
      res.writeHead(404);
      return res.end();
    }
    const rest = url.pathname.slice(prefix.length);
    const m = rest.match(GIT_PATH);
    const job = m ? git(req, res, m, url) : rest === "/gh" && req.method === "POST" ? gh(req, res) : null;
    if (!job) {
      res.writeHead(404);
      return res.end();
    }
    job.catch((e) => {
      if (!res.headersSent) res.writeHead(502, { "x-exit": "1" });
      res.end(`muro: ${e.message}\n`);
    });
  });
  server.unref();
  return new Promise((ok, ko) => {
    server.once("error", ko);
    server.listen(0, "127.0.0.1", () =>
      ok({
        url: `http://127.0.0.1:${server.address().port}/${key}`,
        close: () => server.close(),
      }),
    );
  });
}

// Ponte verso GitHub per i turni murati (era broker.js di group-guard, importato da lì fino al 14/12: codice che gira
// fuori dal muro non sta più in una cartella che un gruppo può aprire). Il token di gh resta in questo processo: il Bash
// nel sandbox parla con 127.0.0.1 e non lo vede mai, né in un file né in una variabile d'ambiente.
//   /<key>/git/github.com/<owner>/<repo>/...  proxy smart-HTTP per fetch/pull/push
//   /<key>/gh                                 esegue gh per conto dello shim
// Il token vale solo per i repo del turno (`homes`: l'origin GitHub delle `paths` del gruppo, letto dal ponte all'avvio).
// Prima la cartella di lavoro la dichiarava l'ospite nella richiesta, e -R era libero: dal canale di collaudo una POST
// che dichiarava ~/Projects/Jarvis/group-guard listava le PR di un repo privato del proprietario (14/12).
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { inside } from "./guest-policy.mjs";

const GH = "/opt/homebrew/bin/gh";
const TTL = 5 * 60 * 1000;

// Solo gli endpoint del protocollo git: con questo proxy non si chiama l'API.
const GIT_PATH = /^\/git\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/.*)$/;

// Sottocomandi gh ammessi; null = tutte le azioni salvo quelle negate. Fuori restano auth (stampa il token), api,
// extension, alias, config, e ciò che fa girare git o apre il browser.
const GH_ALLOW = {
  pr: { deny: ["checkout"] },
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

export function startBroker({ ghProfile, stateDir, note, dirs = [], homes = {} }) {
  const key = randomBytes(16).toString("hex");
  const allowed = new Set(Object.values(homes));
  let token, tokenAt = 0;
  const vis = new Map();

  const getToken = () =>
    Date.now() - tokenAt < TTL
      ? Promise.resolve(token)
      : new Promise((ok, ko) =>
          execFile(GH, ["auth", "token"], (err, out) => {
            if (err || !out.trim()) return ko(new Error("gh auth token non risponde"));
            token = out.trim();
            tokenAt = Date.now();
            ok(token);
          }),
        );

  // Un push da un gruppo va solo verso repo privati: push-guard, che ferma i nomi di persone sui pubblici, nel sandbox
  // non legge l'elenco dei nomi.
  async function isPrivate(repo) {
    const hit = vis.get(repo);
    if (hit && Date.now() - hit.at < TTL) return hit.priv;
    const t = await getToken();
    const priv = await new Promise((ok) => {
      https
        .get(`https://api.github.com/repos/${repo}`, { headers: { authorization: `token ${t}`, "user-agent": "jarvis-channels" } }, (r) => {
          let b = "";
          r.on("data", (c) => (b += c));
          r.on("end", () => {
            try {
              ok(r.statusCode === 200 && JSON.parse(b).private === true);
            } catch {
              ok(false);
            }
          });
        })
        .on("error", () => ok(false));
    });
    vis.set(repo, { priv, at: Date.now() });
    return priv;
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
    // fuori dai repo del gruppo si scarica come chiunque, senza il token: i pubblici sì, i privati no
    const headers = { ...req.headers, host: "github.com" };
    delete headers.authorization;
    if (ours) headers.authorization = `Basic ${Buffer.from(`x-access-token:${await getToken()}`).toString("base64")}`;
    const up = https.request({ host: "github.com", method: req.method, path: `/${m[1]}/${m[2]}.git/${tail}${url.search}`, headers }, (r) => {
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

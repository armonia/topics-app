#!/usr/bin/env python3
"""The single manifest of what the main-node jobs use, and the four steps that move it.

The manifest (docs/principale-manifest.txt of the jarvis repo) lists, one item per line:
  repo    DEST [SECRET]      a git checkout: travels as a git bundle of its current branch, main and origin/main (full
                             history), so the node needs no remote URL. SECRET: name of its git-crypt key in the node's
                             secret store
  marker  PATH TEXT WHY...   the file PATH (in a checkout) must contain TEXT: without it the script is the Mac-only one.
                             A content check, not a commit hash: a squash or a rebase does not make it refuse forever
  job     ID LABEL...        a job that must run on the main node (ID: the job id or its first 8 characters)
  macjob  ID LABEL...        a job that must stay on the Mac (it would run blind on the node): refused if `principale`
  file    PATH               a file the jobs read that no repo tracks (untracked or ignored): copied as it is
  dir     PATH/              every file under PATH that its repo does not track (tracked files come with the bundle)
  cred    PATH/ | PATH       like dir (or file), for credentials: kept 0600/0700, never printed beyond its name
  keyfile SRC STORE FILE DIR...  the secret SRC (SERVICE/ACCOUNT on the packing machine, `$USER` expanded) travels into
                             the node's secret store as STORE; every folder matching one of the DIRs gets FILE as a link
                             to it. For keys a tool keeps in the macOS Keychain and reads from a file elsewhere (gws:
                             .encryption_key). Before anything is placed the key must open the folders it serves
                             (place --key-check), and the files of those folders get a backup copy (place --backup-dir)
  bin     NAME               a script found on PATH of the packing machine, placed in $HOME/.local/bin on the node
  tool    NAME WHY...        a command the node must have on PATH (installed by hand: the line says what for)
  pymod   NAME WHY...        a Python module python3 on the node must import
  secret  SERVICE/ACCOUNT VAR  a secret the node must have (Keychain on macOS, secrets/SERVICE/ACCOUNT elsewhere); the
                             scheduler hands it to every command job as the variable VAR (job-secrets, written by unpack)
A `?` after the kind (`file?`, `dir?`, `cred?`, `bin?`, `tool?`, `pymod?`) makes the item optional: missing = a warning.
Paths start with $HOME (or ~); a `*` in the last folder name of dir/cred matches several folders (`.bak` copies left out).

  principale-manifest.py ready   --manifest M --home H --jobs MIGRATED.json   exit 1 unless every marker and job holds
  principale-manifest.py collect --manifest M --home H --out DIR [--no-repos] repos/, home/, manifest copy into DIR
                                                                             (--no-repos: no bundles; the repos must still exist)
  principale-manifest.py keys    --manifest M --out DIR                       the keyfile values into DIR/keys (read now)
  principale-manifest.py preflight --manifest M [--secrets-dir S] [--os OS]   exit 1 when a required tool/secret is missing
  principale-manifest.py place   --from DIR --home H --secrets-dir S [--key-check CMD] --backup-dir B [--over D]
                                                                             exit 1 (nothing placed) on any conflict; with
                                                                             --over a differing home file goes to D/home/<rel>
  principale-manifest.py job-secrets --manifest M --out FILE                  the VARIABLE service/account lines
  principale-manifest.py probe   --manifest M --home H --jobs MIGRATED.json   every main job in probe mode (Linux only)
"""
import argparse, glob, hashlib, json, os, re, shutil, subprocess, sys, tempfile

KINDS = {"repo", "marker", "job", "macjob", "file", "dir", "cred", "keyfile", "bin", "tool", "pymod", "secret"}
VAR_RE = re.compile(r"^[A-Z][A-Z0-9_]*$")


def die(msg, code=1):
    print("principale-manifest: " + msg, file=sys.stderr)
    sys.exit(code)


def warn(msg):
    print("principale-manifest: ATTENZIONE " + msg, file=sys.stderr)


def parse(path):
    """-> list of dicts {kind, optional, args, line}. Unknown kinds and malformed lines are an error."""
    items = []
    with open(path) as f:
        for n, raw in enumerate(f, 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            w = line.split()
            kind, opt = w[0].rstrip("?"), w[0].endswith("?")
            need = {"repo": 1, "marker": 2, "job": 1, "macjob": 1, "file": 1, "dir": 1, "cred": 1, "keyfile": 4, "bin": 1,
                    "tool": 1, "pymod": 1, "secret": 2}
            if kind not in KINDS or len(w) - 1 < need[kind]:
                die("%s:%d: riga non valida: %s" % (path, n, line), 2)
            if opt and kind in ("repo", "marker", "job", "macjob", "secret", "keyfile"):
                die("%s:%d: %s non può essere facoltativo" % (path, n, kind), 2)
            if kind == "dir" and not w[1].endswith("/"):
                die("%s:%d: %s vuole la / finale: %s" % (path, n, kind, w[1]), 2)
            if kind in ("repo", "marker", "file", "dir", "cred") and rel_of(w[1]) is None:
                die("%s:%d: il percorso deve iniziare da $HOME: %s" % (path, n, w[1]), 2)
            if kind == "secret" and not VAR_RE.match(w[2]):
                die("%s:%d: nome di variabile non valido: %s" % (path, n, w[2]), 2)
            if kind == "keyfile" and (any(rel_of(d) is None or not d.endswith("/") for d in w[4:]) or "/" not in w[2]
                                      or "/" in w[3]):
                die("%s:%d: keyfile SRC SERVIZIO/USO FILE $HOME/CARTELLA/...: %s" % (path, n, line), 2)
            items.append({"kind": kind, "optional": opt, "args": w[1:], "line": n})
    return items


def rel_of(p):
    for pre in ("$HOME/", "${HOME}/", "~/"):
        if p.startswith(pre):
            return p[len(pre):]
    return None


def at(home, p):
    return os.path.join(home, rel_of(p))


def git(repo, *args):
    return subprocess.run(["git", "-C", repo] + list(args), capture_output=True, text=True)


def is_repo(d):
    return os.path.exists(os.path.join(d, ".git"))


# ------------------------------------------------------------------------------------------------- ready

def repo_of(path, repos):
    """The innermost manifest repo that holds path (a submodule inside a repo wins), or None."""
    hits = [r for r in repos if path.startswith(r.rstrip("/") + "/")]
    return max(hits, key=len) if hits else None


def committed_text(repo, path):
    """The file as HEAD of repo has it (smudge filters applied: git-crypt files in clear), None when HEAD lacks it."""
    r = subprocess.run(["git", "-C", repo, "cat-file", "--filters", "HEAD:" + os.path.relpath(path, repo)],
                       capture_output=True)
    return r.stdout.decode("utf-8", "replace") if r.returncode == 0 else None


def ready(items, home, jobs_path):
    """Every `marker` is in its file and, for a file of a manifest repo, in HEAD (the bundle carries HEAD, not the
    working copy); every `job` is in the migrated file with host principale and every `macjob` with host mac."""
    bad = []
    repos = [at(home, it["args"][0]) for it in items if it["kind"] == "repo"]
    for it in items:
        if it["kind"] != "marker":
            continue
        p, text = at(home, it["args"][0]), it["args"][1]
        why = " ".join(it["args"][2:]) or "senza motivo"
        try:
            with open(p, encoding="utf-8", errors="replace") as f:
                found = text in f.read()
        except OSError:
            bad.append("manca %s (%s)" % (it["args"][0], why))
            continue
        if not found:
            bad.append("%s non contiene «%s» (%s): aggiorna il checkout prima del passaggio" % (it["args"][0], text, why))
            continue
        repo = repo_of(p, repos)
        if repo and is_repo(repo):
            head = committed_text(repo, p)
            if head is None:
                bad.append("%s non è nel commit HEAD del suo repo (%s): il bundle non lo porta, committalo" % (it["args"][0], why))
            elif text not in head:
                bad.append("%s: «%s» è solo nella copia di lavoro, non in HEAD (%s): il bundle porta HEAD, committalo"
                           % (it["args"][0], text, why))
    with open(jobs_path) as f:
        jobs = json.load(f)
    for it in items:
        if it["kind"] not in ("job", "macjob"):
            continue
        jid, label = it["args"][0], " ".join(it["args"][1:]) or it["args"][0]
        # the marker is the id (whole, or its first 8 characters when unique), never a name or a path
        hits = [j for j in jobs if j.get("id") == jid or (len(jid) >= 8 and str(j.get("id", "")).startswith(jid))]
        if len(hits) != 1:
            bad.append("job %s (%s): %s nel jobs.json" % (jid, label, "assente" if not hits else "ambiguo"))
            continue
        j = hits[0]
        if it["kind"] == "macjob":
            if j.get("host") != "mac":
                bad.append("job %s (%s) deve restare sul Mac e risulta %s: serve un override con il motivo" % (jid, label, j.get("host")))
            continue
        if j.get("host") != "principale":
            bad.append("job %s (%s) risulta %s dopo la migrazione: %s" % (jid, label, j.get("host"),
                                                                            j.get("host_reason") or "senza motivo"))
    return bad


# ------------------------------------------------------------------------------------------------- collect

def tracked_by_repos(repos):
    """{absolute path: True} of every file the manifest repos track (innermost repo wins, submodules included)."""
    out = set()
    for d in repos:
        r = subprocess.run(["git", "-C", d, "ls-files", "-z"], capture_output=True)
        if r.returncode == 0:
            out.update(os.path.join(d, p) for p in r.stdout.decode("utf-8", "replace").split("\0") if p)
    return out


def bundle_name(rel):
    return rel.strip("/").replace("/", "-").lstrip(".") + ".bundle"


def private_copy(src, dst):
    """A copy readable by this user only: files 0600 (0700 when executable), folders 0700, whoever owned the source."""
    os.makedirs(os.path.dirname(dst), mode=0o700, exist_ok=True)
    shutil.copy2(src, dst)
    os.chmod(dst, 0o700 if os.stat(src).st_mode & 0o100 else 0o600)


def copy_file(src, dst):
    if os.path.lexists(dst):
        return  # named twice (a file inside a listed folder): one copy
    if os.path.islink(src):
        os.makedirs(os.path.dirname(dst), mode=0o700, exist_ok=True)
        os.symlink(os.readlink(src), dst)
        return
    private_copy(src, dst)


def walk_files(root):
    for d, ds, fs in os.walk(root):
        ds[:] = [x for x in ds if x != ".git"]
        for f in fs:
            yield os.path.join(d, f)


def which(name, path):
    for d in path.split(os.pathsep):
        p = os.path.join(d, name)
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    return None


def folders(home, item):
    """The folders a dir/cred/keyfile item names; a `*` matches several, and `.bak` copies never travel."""
    pattern = at(home, item).rstrip("/")
    if not any(c in pattern for c in "*?["):
        return [pattern] if os.path.isdir(pattern) else []
    return sorted(d for d in glob.glob(pattern) if os.path.isdir(d) and ".bak" not in os.path.basename(d))


def read_secret(ref, os_name, secrets_dir, exists_only=False):
    """The value of SERVICE/ACCOUNT on this machine (Keychain on macOS, the secrets folder elsewhere), None if absent.
    Read through a pipe, never an argument or a log line. exists_only: '' when present (no value read)."""
    svc, _, acc = ref.rpartition("/")
    if os_name == "Darwin":
        args = ["security", "find-generic-password", "-s", svc, "-a", acc] + ([] if exists_only else ["-w"])
        r = subprocess.run(args, capture_output=True, text=True)
        v = r.stdout.strip() if not exists_only else ""
        return v if r.returncode == 0 and (exists_only or v) else None
    try:
        with open(os.path.join(secrets_dir, svc, acc)) as f:
            v = f.read().strip()
    except OSError:
        return None
    return ("" if exists_only else v) if v else None


def key_folders(home, it):
    """The folders a keyfile line serves: every match of each of its DIRs, once."""
    return sorted({d for rel in it["args"][3:] for d in folders(home, rel)})


def write_key(it, out, os_name, secrets_dir, dry=False):
    """The value of a keyfile line into out/keys/STORE (0600, never overwritten). dry: only check it exists.
    -> None, or the reason it is missing."""
    src, store = it["args"][0].replace("$USER", os.environ.get("USER", "")), it["args"][1]
    value = read_secret(src, os_name, secrets_dir, dry)
    if value is None:
        return "segreto %s assente o illeggibile su questa macchina (serve a %s)" % (src, " ".join(it["args"][3:]))
    if not dry:
        dst = os.path.join(out, "keys", store)
        os.makedirs(os.path.dirname(dst), mode=0o700, exist_ok=True)
        fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(value)
    return None


def keys(items, out, os_name, secrets_dir):
    """The value of every keyfile line read now, into out/keys/ (0600). pack --stop runs it BEFORE stopping the service:
    a Keychain that denies the read (or no session to show its prompt) must leave the Mac running, not stopped with
    no archive. -> list of failures."""
    os.umask(0o077)
    return [e for e in (write_key(it, out, os_name, secrets_dir) for it in items if it["kind"] == "keyfile") if e]


def collect(items, home, out, path_env, dry=False, os_name="Darwin", secrets_dir="", no_repos=False):
    """Bundles and files into out. dry: only check that every required item is there (nothing written). no_repos: the
    repos are checked but not bundled and out/repos is not made (the machine that receives keeps its own checkouts)."""
    os.umask(0o077)
    repos = [at(home, it["args"][0]) for it in items if it["kind"] == "repo"]
    errors = []
    if not dry and not no_repos:
        os.makedirs(os.path.join(out, "repos"), exist_ok=True)
    lines = []
    for it in items:
        if it["kind"] != "repo":
            continue
        dest = at(home, it["args"][0])
        if not is_repo(dest):
            errors.append("repo assente: %s" % it["args"][0])
            continue
        name = bundle_name(rel_of(it["args"][0]))
        if dry or no_repos:
            lines.append(name)
            continue
        branch = git(dest, "symbolic-ref", "--short", "-q", "HEAD").stdout.strip()
        refs = ["HEAD"] + ([branch] if branch else [])
        # main and origin/main as this machine has them, also when the checkout is on another branch: jobs read
        # `origin/main:` (the quote drafts read the offers there). The clone makes main origin/main; principale-setup.sh
        # then puts this machine's origin/main back over it
        for ref in ("refs/heads/main", "refs/remotes/origin/main"):
            if ref != "refs/heads/" + branch and git(dest, "show-ref", "--verify", "-q", ref).returncode == 0:
                refs.append(ref)
        r = git(dest, "bundle", "create", "-q", os.path.join(out, "repos", name), *refs)
        if r.returncode != 0:
            errors.append("bundle di %s fallito: %s" % (it["args"][0], r.stderr.strip()[:200]))
            continue
        dirty = [l for l in git(dest, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules").stdout.splitlines() if l.strip()]
        if dirty:
            warn("%s ha %d file tracciati non committati: viaggiano come nell'ultimo commit" % (it["args"][0], len(dirty)))
        lines.append(" ".join([name, it["args"][0]] + it["args"][1:2]))
    if not dry and not no_repos:
        with open(os.path.join(out, "repos", "repos.txt"), "w") as f:
            f.write("# <bundle> <destination> [git-crypt secret name], read by scripts/principale-setup.sh (PRINCIPALE_BUNDLES)\n")
            f.write("".join(l + "\n" for l in lines))
    tracked = tracked_by_repos(repos)
    # a key a `keyfile` line moves through the secret store is never copied as a plain file of its folder
    keyfiles = {os.path.join(d, it["args"][2]) for it in items if it["kind"] == "keyfile" for d in key_folders(home, it)}
    H = os.path.join(out or "", "home")
    n = 0
    for it in items:
        kind, opt = it["kind"], it["optional"]
        if kind == "file":
            src = at(home, it["args"][0])
            if not os.path.lexists(src):
                (warn if opt else errors.append)("file assente: %s" % it["args"][0])
                continue
            if not dry:
                copy_file(src, os.path.join(H, rel_of(it["args"][0])))
            n += 1
        elif kind == "cred" and not it["args"][0].endswith("/"):
            src = at(home, it["args"][0])
            if not os.path.isfile(src):
                (warn if opt else errors.append)("file assente: %s" % it["args"][0])
                continue
            if not dry:
                copy_file(src, os.path.join(H, rel_of(it["args"][0])))
            n += 1
        elif kind in ("dir", "cred"):
            dirs = folders(home, it["args"][0])
            if not dirs:
                (warn if opt else errors.append)("cartella assente: %s" % it["args"][0])
                continue
            for d in dirs:
                for p in walk_files(d):
                    if p in tracked or p in keyfiles:
                        continue  # the bundle brings it / the key comes from the secret store
                    if not dry:
                        copy_file(p, os.path.join(H, os.path.relpath(p, home)))
                    n += 1
        elif kind == "keyfile":
            if not dry and os.path.isfile(os.path.join(out, "keys", it["args"][1])):
                n += 1  # read by `keys` before the service stopped (pack --stop): never asked twice
                continue
            err = write_key(it, out, os_name, secrets_dir, dry)
            if err:
                errors.append(err)
                continue
            n += 1
        elif kind == "bin":
            name = it["args"][0]
            src = which(name, path_env)
            if not src:
                (warn if opt else errors.append)("comando %s non trovato nel PATH di questa macchina" % name)
                continue
            src = os.path.realpath(src)
            with open(src, "rb") as f:
                head = f.read(4)
            if not head.startswith(b"#!"):
                # a compiled binary is built for this system only: the node installs its own
                (warn if opt else errors.append)("%s non è uno script (%s): va installato sul nodo, non portato" % (name, src))
                continue
            if not dry:
                copy_file(src, os.path.join(H, ".local/bin", name))
            n += 1
    if errors:
        for e in errors:
            print("principale-manifest: MANCA " + e, file=sys.stderr)
        die("%d elementi del manifest mancano: niente archivio" % len(errors))
    print("principale-manifest: %d repo %s, %d file" % (len(lines), "presenti" if dry or no_repos else "in bundle", n))


# ------------------------------------------------------------------------------------------------- preflight

def has_secret(svc, acc, os_name, secrets_dir):
    if os_name == "Darwin":
        return subprocess.run(["security", "find-generic-password", "-s", svc, "-a", acc],
                              capture_output=True).returncode == 0
    p = os.path.join(secrets_dir, svc, acc)
    return os.path.isfile(p) and os.path.getsize(p) > 0


def preflight(items, path_env, os_name, secrets_dir, home):
    """Before an archive is opened: the repos are cloned, the required tools are on PATH, the secrets are there."""
    bad = []
    for it in items:
        if it["kind"] == "repo" and not is_repo(at(home, it["args"][0])):
            bad.append("manca il checkout %s: prima scripts/principale-setup.sh con PRINCIPALE_BUNDLES" % it["args"][0])
        if it["kind"] == "tool":
            name, why = it["args"][0], " ".join(it["args"][1:]) or "usato dai job"
            if not which(name, path_env):
                if it["optional"]:
                    warn("strumento facoltativo assente: %s (%s)" % (name, why))
                else:
                    bad.append("strumento da installare: %s (%s)" % (name, why))
        elif it["kind"] == "pymod":
            name, why = it["args"][0], " ".join(it["args"][1:]) or "usato dai job"
            if subprocess.run(["python3", "-c", "import " + name], capture_output=True).returncode != 0:
                (warn if it["optional"] else bad.append)("modulo Python da installare: %s (%s)" % (name, why))
        elif it["kind"] == "secret":
            svc, _, acc = it["args"][0].rpartition("/")
            if not acc or not has_secret(svc, acc, os_name, secrets_dir):
                where = "Portachiavi" if os_name == "Darwin" else os.path.join(secrets_dir, svc, acc)
                bad.append("segreto assente: %s (%s)" % (it["args"][0], where))
    return bad


# ------------------------------------------------------------------------------------------------- place

def same(a, b):
    if os.path.islink(a) or os.path.islink(b):
        return os.path.islink(a) and os.path.islink(b) and os.readlink(a) == os.readlink(b)
    if os.path.getsize(a) != os.path.getsize(b):
        return False
    h = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
    return h(a) == h(b)


def place(items, src, home, secrets_dir, key_check=None, backup_dir=None, over=None):
    """Every file of src/home at the same path under home, every key of src/keys in the secret store and its links.
    Checked first, then placed: a conflict places nothing. Placed files belong to this user and are private to it.
    key_check: a command run as `CMD verify KEY DIR` for every folder a keyfile line serves (in the archive), before
    anything is placed: a key that does not open its folder places nothing (gws would delete what it cannot decrypt).
    backup_dir: every file of those folders also gets a copy there (0600, at its home-relative path), out of reach of
    the tool that owns the folder.
    over: the way back, onto the machine that handed over. A home file that differs is not a conflict: the machine's
    own copy moves to over/home/<rel> and the one from the archive takes its place. A key that differs in the secret
    store, a gws folder the key does not open, a backup that differs: still refused."""
    os.umask(0o077)
    bad = []
    for it in items:
        if it["kind"] == "repo" and not is_repo(at(home, it["args"][0])):
            bad.append("manca il checkout %s: prima scripts/principale-setup.sh con PRINCIPALE_BUNDLES" % it["args"][0])
    H = os.path.join(src, "home")
    todo, aside = [], []
    for d, _ds, fs in os.walk(H):
        for f in fs:
            s = os.path.join(d, f)
            rel = os.path.relpath(s, H)
            t = os.path.join(home, rel)
            if os.path.lexists(t):
                if not same(s, t):
                    if over:
                        dst = os.path.join(over, "home", rel)
                        if os.path.lexists(dst):
                            bad.append("%s esiste già: non lo sovrascrivo" % dst)
                        aside.append((t, dst))
                        todo.append((s, t))
                    else:
                        bad.append("%s esiste già ed è diverso: non lo sovrascrivo" % ("$HOME/" + rel))
                continue
            todo.append((s, t))
    # keys: into the secret store, then a link at FILE in every folder the line names (the folders come with home/)
    links, backups = [], []
    for it in items:
        if it["kind"] != "keyfile":
            continue
        if backup_dir is None:
            die("--backup-dir è obbligatorio con una riga keyfile", 2)
        s = os.path.join(src, "keys", it["args"][1])
        if not os.path.isfile(s):
            bad.append("l'archivio non porta la chiave %s" % it["args"][1])
            continue
        store = os.path.join(secrets_dir, it["args"][1])
        if os.path.lexists(store):
            if not same(s, store):
                bad.append("%s esiste già nel deposito ed è diverso: non lo sovrascrivo" % it["args"][1])
        else:
            todo.append((s, store))
        # each folder the key will serve, read where its files are now: from the archive, or already on this machine
        served = {os.path.relpath(x, H): x for x in key_folders(H, it)}
        for x in key_folders(home, it):
            served.setdefault(os.path.relpath(x, home), x)
        for rel, d in sorted(served.items()):
            if key_check:
                r = subprocess.run(list(key_check) + ["verify", s, d], capture_output=True, text=True)
                if r.returncode != 0:
                    bad.append("la chiave %s non apre $HOME/%s: %s" % (it["args"][1], rel, (r.stderr or r.stdout).strip()[-300:]))
            for f in sorted(os.listdir(d)):
                fp = os.path.join(d, f)
                if f == it["args"][2] or os.path.islink(fp) or not os.path.isfile(fp):
                    continue
                b = os.path.join(backup_dir, rel, f)
                if os.path.lexists(b) and not same(fp, b):
                    bad.append("%s esiste già ed è diverso: non lo sovrascrivo" % b)
                elif not os.path.lexists(b):
                    backups.append((fp, b))
        for d in sorted(os.path.join(home, rel) for rel in served):
            ln = os.path.join(d, it["args"][2])
            if os.path.lexists(ln):
                if not (os.path.islink(ln) and os.readlink(ln) == store):
                    bad.append("%s esiste già e non è il collegamento alla chiave del deposito" % ln)
                continue
            links.append((store, ln))
    if bad:
        for b in bad:
            print("principale-manifest: " + b, file=sys.stderr)
        die("niente messo al suo posto")
    for t, dst in aside:
        os.makedirs(os.path.dirname(dst), mode=0o700, exist_ok=True)
        os.rename(t, dst)
    for s, t in todo:
        if os.path.islink(s):
            os.makedirs(os.path.dirname(t), mode=0o700, exist_ok=True)
            os.symlink(os.readlink(s), t)
        else:
            private_copy(s, t)
    for store, ln in links:
        os.makedirs(os.path.dirname(ln), mode=0o700, exist_ok=True)
        os.symlink(store, ln)
    for s, b in backups:
        private_copy(s, b)
        os.chmod(b, 0o600)  # a backup is data, never run
    print("principale-manifest: %d file al loro posto, %d collegamenti alle chiavi, %d copie di riserva in %s"
          % (len(todo), len(links), len(backups), backup_dir or "-"))
    if aside:
        print("principale-manifest: %d file di prima messi da parte in %s" % (len(aside), os.path.join(over, "home")))


# ------------------------------------------------------------------------------------------------- job-secrets

def job_secrets(items):
    """The lines of job-secrets (read by the scheduler): one `VARIABLE service/account` per `secret` line."""
    return "".join("%s %s\n" % (it["args"][1], it["args"][0]) for it in items if it["kind"] == "secret")


# ------------------------------------------------------------------------------------------------- probe

# what a script writes in the probe file: `NAME ok VAR...` after reading its secrets, `NAME manca VAR` before exiting
PROBE_OK = re.compile(r"^(\S+) ok((?: [A-Z][A-Z0-9_]*)*)$")


def expand(s, home):
    return s.replace("${HOME}", home).replace("$HOME", home) if isinstance(s, str) else s


def probe(items, jobs_path, home, path_env):
    """Every job of the manifest (job lines), as the scheduler starts it, with JARVIS_SECRETS_PROBE naming a file: each
    script of the job reads the secrets it needs, writes `NAME ok VAR...` there, prints NO_REPLY (the wrappers of the
    jobs treat it as nothing to do) and stops before doing anything. Pass 1, with a test value for every secret
    variable and a `security` first on PATH that records any call: exit 0, only `ok` lines, nobody calls the Keychain.
    Pass 2, for each variable a job names, the job without it, with no `security` at all and JC_SECRETS_DIR an empty
    folder (the store file would answer a run by hand): exit non-zero and a `NAME manca VAR` line. -> failures."""
    with open(jobs_path) as f:
        jobs = json.load(f)
    variables = [it["args"][1] for it in items if it["kind"] == "secret"]
    bad = []
    with tempfile.TemporaryDirectory() as fake:
        log, note = os.path.join(fake, "security-calls"), os.path.join(fake, "probe")
        sec = os.path.join(fake, "security")
        with open(sec, "w") as f:
            f.write('#!/bin/sh\necho "$*" >> "%s"\nexit 44\n' % log)
        os.chmod(sec, 0o755)
        base = {k: v for k, v in os.environ.items() if k not in variables and not k.startswith("JC_SECRET_")}
        # the scripts fall back to the secret store file when the variable is missing (a run by hand on the node): the
        # probe points JC_SECRETS_DIR at an empty folder, so what it measures is the variable the scheduler hands over
        empty_store = os.path.join(fake, "empty-store")
        os.makedirs(empty_store)
        base.update(HOME=home, JARVIS_SECRETS_PROBE=note, JC_SECRETS_DIR=empty_store)
        for it in items:
            if it["kind"] != "job":
                continue
            jid = it["args"][0]
            hits = [j for j in jobs if j.get("id") == jid or (len(jid) >= 8 and str(j.get("id", "")).startswith(jid))]
            if len(hits) != 1 or hits[0]["run"].get("kind") != "command":
                bad.append("job %s: non è un job a comando del jobs.json" % jid)
                continue
            run = hits[0]["run"]
            argv = [expand(a, home) for a in run["argv"]]
            cwd = expand(run.get("cwd"), home) or home
            extra = {k: expand(v, home) for k, v in (run.get("env") or {}).items()}
            # a job with its own PATH keeps it: the recording `security` goes in front of it
            own_path = extra.pop("PATH", None) or path_env

            def go(env, path):
                for f in (log, note):
                    if os.path.exists(f):
                        os.remove(f)
                e = dict(base)
                e.update(extra)
                e.update(env, JARVIS_CRON_JOB=hits[0]["id"], PATH=path)
                try:
                    r = subprocess.run(argv, cwd=cwd, env=e, capture_output=True, text=True, timeout=120,
                                       input=expand(run.get("input"), home))
                except (OSError, subprocess.TimeoutExpired) as ex:
                    r = subprocess.CompletedProcess(argv, 127, "", str(ex))
                lines = open(note).read().splitlines() if os.path.exists(note) else []
                calls = open(log).read() if os.path.exists(log) else ""
                return r, lines, calls

            r, lines, calls = go({v: "probe-" + v for v in variables}, fake + os.pathsep + own_path)
            oks = [PROBE_OK.match(l) for l in lines]
            if r.returncode != 0 or not lines or not all(oks):
                bad.append("job %s: in prova esce %d, righe %s: %s" % (jid, r.returncode, lines or "nessuna",
                                                                     (r.stderr or r.stdout).strip()[-300:]))
                continue
            if calls:
                bad.append("job %s chiede il Portachiavi invece della variabile: security %s" % (jid, calls.split("\n")[0][:120]))
                continue
            used = sorted({v for m in oks for v in m.group(2).split()})
            unknown = [v for v in used if v not in variables]
            if unknown:
                bad.append("job %s legge %s, che il manifest non nomina (riga secret)" % (jid, " ".join(unknown)))
            for v in used:
                r, lines, _ = go({w: "probe-" + w for w in variables if w != v}, own_path)
                if r.returncode == 0 or not any(l.endswith(" manca " + v) for l in lines):
                    bad.append("job %s senza %s: esce %d, righe %s" % (jid, v, r.returncode, lines or "nessuna"))
            print("principale-manifest: job %s in prova: %s" % (jid, ", ".join(used) or "nessun segreto"))
    return bad

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("step", choices=["ready", "collect", "keys", "preflight", "place", "job-secrets", "probe"])
    ap.add_argument("--manifest")
    ap.add_argument("--home", default=os.path.expanduser("~"))
    ap.add_argument("--jobs")
    ap.add_argument("--out")
    ap.add_argument("--from", dest="src")
    ap.add_argument("--os", default=os.uname().sysname)
    ap.add_argument("--secrets-dir", default="")
    ap.add_argument("--dry", action="store_true", help="collect: only check that every required item is there")
    ap.add_argument("--key-check", help="place: executable run as `CMD verify KEY DIR` for every folder a key serves")
    ap.add_argument("--backup-dir", help="place: where the files of the folders a key serves get a backup copy")
    ap.add_argument("--over", help="place: a home file that differs goes to OVER/home/<rel> instead of refusing (the way back)")
    ap.add_argument("--no-repos", action="store_true", help="collect: no repo bundles (the receiver keeps its checkouts)")
    a = ap.parse_args()
    if a.step == "place":
        items = parse(a.manifest or os.path.join(a.src, "principale-manifest.txt"))
        if not a.secrets_dir:
            die("--secrets-dir è obbligatorio", 2)
        place(items, a.src, a.home, a.secrets_dir, [a.key_check] if a.key_check else None, a.backup_dir, a.over)
        return
    if not a.manifest:
        die("--manifest è obbligatorio", 2)
    items = parse(a.manifest)
    if a.step == "ready":
        if not a.jobs:
            die("--jobs è obbligatorio", 2)
        bad = ready(items, a.home, a.jobs)
        for b in bad:
            print("principale-manifest: NON PRONTO " + b, file=sys.stderr)
        if bad:
            die("%d condizioni del passaggio non tengono" % len(bad))
        print("principale-manifest: marcatori e job principali a posto")
    elif a.step == "collect":
        if not a.out and not a.dry:
            die("--out è obbligatorio", 2)
        collect(items, a.home, a.out, os.environ.get("PATH", ""), a.dry, a.os,
                a.secrets_dir or os.path.join(os.environ.get("JARVIS_CHANNELS_HOME", ""), "secrets"), a.no_repos)
        if not a.dry:
            shutil.copy2(a.manifest, os.path.join(a.out, "principale-manifest.txt"))
    elif a.step == "keys":
        if not a.out:
            die("--out è obbligatorio", 2)
        bad = keys(items, a.out, a.os, a.secrets_dir or os.path.join(os.environ.get("JARVIS_CHANNELS_HOME", ""), "secrets"))
        for b in bad:
            print("principale-manifest: MANCA " + b, file=sys.stderr)
        if bad:
            die("%d chiavi non lette: niente fermato" % len(bad))
        print("principale-manifest: chiavi lette")
    elif a.step == "job-secrets":
        if not a.out:
            die("--out è obbligatorio", 2)
        with open(a.out + ".tmp", "w") as f:
            f.write("# VARIABLE service/account: secrets the scheduler hands to command jobs (principale-manifest.py)\n")
            f.write(job_secrets(items))
        os.replace(a.out + ".tmp", a.out)
        print("principale-manifest: %d segreti per i job in %s" % (sum(it["kind"] == "secret" for it in items), a.out))
    elif a.step == "probe":
        if a.os == "Darwin":
            die("NON MISURATO: la prova dei segreti gira solo sul nodo (qui `security` risponderebbe davvero)", 2)
        if not a.jobs:
            die("--jobs è obbligatorio", 2)
        bad = probe(items, a.jobs, a.home, os.environ.get("PATH", ""))
        for b in bad:
            print("principale-manifest: SEGRETI " + b, file=sys.stderr)
        if bad:
            die("%d job non leggono i segreti come devono" % len(bad))
        print("principale-manifest: ogni job principale legge i segreti dalle variabili")
    elif a.step == "preflight":
        bad = preflight(items, os.environ.get("PATH", ""), a.os, a.secrets_dir, a.home)
        for b in bad:
            print("principale-manifest: " + b, file=sys.stderr)
        if bad:
            die("%d strumenti o segreti mancano sul nodo" % len(bad))
        print("principale-manifest: strumenti e segreti a posto")


if __name__ == "__main__":
    main()

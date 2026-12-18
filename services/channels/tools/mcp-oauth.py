#!/usr/bin/env python3
"""OAuth of a remote MCP server for the walled turns of a group (jarvis-channels), done once outside the wall.

A walled claude cannot log in by itself: no browser, and its sandbox opens neither the Keychain nor the state folder.
So the login is done here, as a real MCP client does it (discovery, dynamic registration, PKCE, consent, code), with the
account of the agent, and the tokens stay in the service's state. The engine renews the access token before every
walled turn of that group (`src/mcp_auth.rs`) and hands it to claude as a variable, never to the guest.

  mcp-oauth.py login <id> --url https://<crm>/mcp --email <agent mail> --password <service>/<account> [--practice <studio id>]
      the password of the agent is read from the Keychain (service/account), never from an argument or a file
  mcp-oauth.py check <id>
      exit 0 if the tokens renew now (the rotated ones are saved), 1 if a login is needed, 2 on a network error

Tokens: <secrets>/mcp-oauth/<id>.json (0600). <secrets> = JC_SECRETS_DIR, else secrets/ in JARVIS_CHANNELS_HOME
(default ~/Library/Application Support/jarvis-channels). The lock <id>.lock is the engine's too: the refresh token
rotates, and two processes renewing at once would burn one.
The consent is the agent consent of the CRM (practice-flows `scripts/agent-connector.py`): form with handle, mail and
password, then the choice of the studio. The redirect has no listener: the code is read from the Location header.
"""
import argparse, base64, fcntl, hashlib, html, http.cookiejar, json, os, re, secrets, subprocess, sys, time
import urllib.error, urllib.parse, urllib.request

REDIRECT = "http://127.0.0.1:53682/callback"
# Cloudflare's WAF answers 403/1010 to the user agent of python-urllib
UA = "jarvis-channels-mcp-oauth"


def secrets_dir():
    if os.environ.get("JC_SECRETS_DIR"):
        return os.environ["JC_SECRETS_DIR"]
    home = os.environ.get("JARVIS_CHANNELS_HOME") or os.path.expanduser("~/Library/Application Support/jarvis-channels")
    return os.path.join(home, "secrets")


def state_path(ident):
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_-]{0,63}", ident):
        sys.exit(f"id non valido: {ident}")
    return os.path.join(secrets_dir(), "mcp-oauth", f"{ident}.json")


def write_private(path, text):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    os.chmod(os.path.dirname(path), 0o700)
    tmp = f"{path}.tmp{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, path)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def request(url, data=None, headers=None, opener=None):
    req = urllib.request.Request(url, data=data, headers={"user-agent": UA, **(headers or {})})
    try:
        resp = (opener or urllib.request.build_opener(NoRedirect)).open(req, timeout=60)
        return resp.status, resp.headers, resp.read()
    except urllib.error.HTTPError as e:
        return e.code, e.headers, e.read()


def get_json(url):
    status, _, body = request(url)
    return json.loads(body) if status == 200 else None


def discover(mcp_url):
    """The endpoints from the server's metadata (RFC 9728, then RFC 8414), as a real client finds them."""
    u = urllib.parse.urlparse(mcp_url)
    origin = f"{u.scheme}://{u.netloc}"
    issuer = origin
    prm = get_json(f"{origin}/.well-known/oauth-protected-resource{u.path}") or get_json(f"{origin}/.well-known/oauth-protected-resource")
    if prm and prm.get("authorization_servers"):
        issuer = prm["authorization_servers"][0].rstrip("/")
    meta = get_json(f"{issuer}/.well-known/oauth-authorization-server") or {}
    return {
        "register": meta.get("registration_endpoint", f"{issuer}/register"),
        "authorize": meta.get("authorization_endpoint", f"{issuer}/authorize"),
        "token": meta.get("token_endpoint", f"{issuer}/token"),
        "resource": (prm or {}).get("resource", mcp_url),
    }


def keychain(ref):
    service, _, account = ref.rpartition("/")
    out = subprocess.run(["security", "find-generic-password", "-s", service, "-a", account, "-w"], capture_output=True, text=True)
    if out.returncode != 0 or not out.stdout.strip():
        sys.exit(f"manca la password nel Portachiavi ({service} / {account})")
    return out.stdout.strip()


def token_call(url, body):
    status, _, raw = request(url, urllib.parse.urlencode(body).encode(), {"content-type": "application/x-www-form-urlencoded"})
    payload = json.loads(raw or b"{}")
    if status != 200:
        raise PermissionError(f"{url} {status}: {payload.get('error')}")
    return payload


def save(path, ends, client_id, tok, old_refresh=None):
    state = {"token_url": ends["token"], "client_id": client_id, "refresh_token": tok.get("refresh_token") or old_refresh,
             "access_token": tok["access_token"], "expires_at": int(time.time()) + int(tok.get("expires_in", 3600)), "resource": ends["resource"]}
    write_private(path, json.dumps(state, indent=2))


def login(args):
    path = state_path(args.id)
    password = keychain(args.password)
    ends = discover(args.url)
    status, _, raw = request(ends["register"], json.dumps({
        "client_name": f"Jarvis, muro degli ospiti ({args.id})", "redirect_uris": [REDIRECT],
        "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"], "token_endpoint_auth_method": "none",
    }).encode(), {"content-type": "application/json"})
    client = json.loads(raw)
    if status not in (200, 201):
        sys.exit(f"registrazione {status}: {client.get('error')}")
    client_id = client["client_id"]
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(16)
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()), NoRedirect)
    query = urllib.parse.urlencode({"response_type": "code", "client_id": client_id, "redirect_uri": REDIRECT, "scope": "practice", "state": state,
                                    "code_challenge": challenge, "code_challenge_method": "S256", "resource": ends["resource"]})
    status, _, raw = request(f"{ends['authorize']}?{query}", opener=opener)
    m = re.search(r'name="handle" value="([^"]+)"', raw.decode())
    if status != 200 or not m:
        sys.exit(f"consenso {status}: pagina inattesa")
    handle = html.unescape(m.group(1))
    headers = {}
    # first submit with mail and password; with more studios the page comes back with the choice, and the second does it
    for fields in ({"email": args.email, "password": password}, {}):
        status, headers, _ = request(ends["authorize"], urllib.parse.urlencode({"handle": handle, "decision": "approve", "practice": args.practice or "", **fields}).encode(),
                                     {"content-type": "application/x-www-form-urlencoded"}, opener=opener)
        if status in (302, 303):
            break
        if status != 200:
            sys.exit(f"consenso {status}")
    params = urllib.parse.parse_qs(urllib.parse.urlparse(headers.get("location", "")).query)
    if params.get("state", [""])[0] != state or "code" not in params:
        sys.exit(f"consenso senza codice: {params.get('error', ['?'])[0]}")
    tok = token_call(ends["token"], {"grant_type": "authorization_code", "code": params["code"][0], "redirect_uri": REDIRECT, "client_id": client_id,
                                     "code_verifier": verifier, "resource": ends["resource"]})
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with open(f"{path[:-5]}.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        save(path, ends, client_id, tok)
    print(f"{args.id}: collegato {args.email}; gettoni in {path}")


def check(args):
    path = state_path(args.id)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(f"{path[:-5]}.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            with open(path) as f:
                st = json.load(f)
        except (OSError, ValueError):
            print(f"{args.id}: nessun gettone, serve il login")
            return 1
        body = {"grant_type": "refresh_token", "refresh_token": st["refresh_token"], "client_id": st["client_id"]}
        if st.get("resource"):
            body["resource"] = st["resource"]
        try:
            tok = token_call(st["token_url"], body)
        except PermissionError as e:
            print(f"{args.id}: rinnovo rifiutato ({e}), serve il login")
            return 1
        except (OSError, ValueError) as e:
            print(f"{args.id}: rete o risposta illeggibile ({e})")
            return 2
        save(path, {"token": st["token_url"], "resource": st.get("resource")}, st["client_id"], tok, st["refresh_token"])
    print(f"{args.id}: gettone rinnovato, vale un'ora")
    return 0


def main():
    p = argparse.ArgumentParser(description="OAuth di un server MCP per i turni murati")
    sub = p.add_subparsers(dest="cmd", required=True)
    lg = sub.add_parser("login")
    lg.add_argument("id")
    lg.add_argument("--url", required=True)
    lg.add_argument("--email", required=True)
    lg.add_argument("--password", required=True, help="servizio/conto nel Portachiavi")
    lg.add_argument("--practice", default="")
    ck = sub.add_parser("check")
    ck.add_argument("id")
    args = p.parse_args()
    if args.cmd == "login":
        login(args)
        return 0
    return check(args)


if __name__ == "__main__":
    sys.exit(main())

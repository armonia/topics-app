# TEMPORARY: every 2 s, PSS of every process, grouped by who it is.
# The group of a process is decided by its command line and its ancestors.
import json, os, sys, time

def read(path):
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""

def processes():
    out = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        cmd = read(f"/proc/{name}/cmdline").replace("\0", " ").strip()
        stat = read(f"/proc/{name}/stat")
        if not cmd or not stat:
            continue
        pss = 0
        for line in read(f"/proc/{name}/smaps_rollup").splitlines():
            if line.startswith("Pss:"):
                pss = int(line.split()[1])
        out[int(name)] = (int(stat.rsplit(")", 1)[1].split()[1]), cmd, pss)
    return out

def ancestors(pid, table):
    up = table[pid][0]
    while up in table and up > 1:
        yield table[up][1]
        up = table[up][0]

def group(pid, table):
    cmd = table[pid][1]
    exe = cmd.split(" ")[0]
    above = list(ancestors(pid, table))
    under_server = any("topics-server-rs" in a.split(" ")[0] or "start-test-server" in a for a in above)
    if "ms-playwright/ffmpeg" in cmd or "/ffmpeg-" in exe:
        return "browser: ffmpeg"
    if "ms-playwright/webkit" in cmd or "WebKit" in exe or "WPE" in exe or "MiniBrowser" in exe:
        return ("server browser: " if under_server else "browser: ") + "webkit"
    if "headless_shell" in exe or "headless-shell" in exe or "chrome-linux" in exe or exe.endswith("/chrome"):
        kind = cmd.split("--type=", 1)[1].split()[0] if "--type=" in cmd else "main"
        return ("server browser: chromium " if under_server else "browser: chromium ") + kind
    if "topics-server-rs" in exe:
        return "server: topics-server-rs"
    if under_server:
        return "server: child " + os.path.basename(exe)
    if "turn-host" in exe or "ai-bridge" in cmd or "pty-bridge" in cmd:
        return "server: bridges (detached)"
    if "process/workerProcessEntry" in cmd or "workerProcessEntry" in cmd or "workerMain" in cmd:
        return "playwright: worker"
    if "playwright" in cmd and " test" in cmd:
        return "playwright: runner"
    if any("playwright" in a and " test" in a for a in above):
        return "playwright: runner children " + os.path.basename(exe)
    return "rest: system and CI agent"

out = open(sys.argv[1], "w")
start = time.time()
while True:
    table = processes()
    groups = {}
    for pid, (_, _, pss) in table.items():
        if pid == os.getpid():
            continue
        g = group(pid, table)
        groups[g] = groups.get(g, 0) + pss
    info = dict(l.split(":", 1) for l in read("/proc/meminfo").splitlines())
    used = int(info["MemTotal"].split()[0]) - int(info["MemAvailable"].split()[0])
    out.write(json.dumps({"t": round(time.time() - start), "used": used, "groups": groups}) + "\n")
    out.flush()
    time.sleep(2)

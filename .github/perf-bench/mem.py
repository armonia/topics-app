# TEMPORARY: every 2 s, resident memory (PSS) of every process, grouped by who it is.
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
        cmd = read(f"/proc/{name}/cmdline").replace("\0", " ")
        stat = read(f"/proc/{name}/stat")
        if not cmd or not stat:
            continue
        pss = 0
        for line in read(f"/proc/{name}/smaps_rollup").splitlines():
            if line.startswith("Pss:"):
                pss = int(line.split()[1])
        out[int(name)] = (int(stat.rsplit(")", 1)[1].split()[1]), cmd, pss)
    return out

def group(pid, table):
    _, cmd, _ = table[pid]
    under_server, up = False, pid
    while up in table and up > 1:
        if "server.ts" in table[up][1]:
            under_server = up != pid
            break
        up = table[up][0]
    kind = ""
    if "--type=" in cmd:
        kind = " " + cmd.split("--type=", 1)[1].split()[0]
    if "ms-playwright/ffmpeg" in cmd:
        return "video encoder (ffmpeg)"
    if "ms-playwright/webkit" in cmd or "WebKit" in cmd.split(" ")[0] or "WPE" in cmd.split(" ")[0]:
        return "webkit " + os.path.basename(cmd.split(" ")[0])
    if "chrome-linux" in cmd or "chrome-headless" in cmd or "/chrome " in cmd:
        return ("chromium of server" if under_server else "chromium") + (kind or " main")
    if "server.ts" in cmd and "bun" in cmd:
        return "test server"
    if under_server:
        return "server child " + os.path.basename(cmd.split(" ")[0])
    if "vite" in cmd or "playwright" in cmd:
        return "playwright (runner and workers)"
    return "other (system, CI agent)"

out = open(sys.argv[1], "w")
start = time.time()
while True:
    table = processes()
    groups = {}
    for pid, (_, _, pss) in table.items():
        g = group(pid, table)
        groups[g] = groups.get(g, 0) + pss
    info = dict(l.split(":", 1) for l in read("/proc/meminfo").splitlines())
    used = int(info["MemTotal"].split()[0]) - int(info["MemAvailable"].split()[0])
    out.write(json.dumps({"t": round(time.time() - start), "used": used, "groups": groups}) + "\n")
    out.flush()
    time.sleep(2)

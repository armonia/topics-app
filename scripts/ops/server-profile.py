#!/usr/bin/env python3
"""Names and weights of a macOS `sample` of the Rust server, or of a memory profile of it.

The shipped program carries no function names; CI keeps them as an artifact of the build
(ci-server-symbols.sh). This finds the ones of the sampled program, refuses those of any
other build (a wrong file answers wrong names with no error), and prints where the time goes.

Usage: server-profile.py <sample.txt> [--symbols <x.dSYM>] [--repo owner/name] [--json out.json]
  without --symbols the artifact is looked for among the latest builds, by program key,
  and kept in $TOPICS_SYMBOLS_DIR (default ~/.cache/topics-symbols, about 700 MB each)
       server-profile.py --memory <profile.txt> [--symbols <x.dSYM>]
  who holds the memory, as the trial build writes it (server-rs/src/heap_profile.rs)
Exit: 0 report printed · 1 no symbols of this build · 2 not a sample of the server
"""
import argparse, collections, glob, json, os, re, shutil, subprocess, sys, tempfile

PROGRAM = "topics-server-rs"
# A thread parked in one of these is waiting, not working.
WAITS = set("""__psynch_cvwait __semwait_signal __wait4 semaphore_timedwait_trap semaphore_wait_trap
__ulock_wait __ulock_wait2 mach_msg2_trap kevent __workq_kernreturn __accept poll __psynch_mutexwait
start_wqthread read swtch_pri __recvfrom __select __sigwait""".split())
# A function of ours, not the runtime's frame that carries its type as an argument.
OWN = re.compile(r"^[<(&]*(?:dyn )?topics_[a-z_]+::(?!.*(?:block_on|catch_unwind))")


def run(*args, **kw):
    return subprocess.run(args, capture_output=True, text=True, **kw)


def uuid_of(path):
    found = re.search(r"UUID: (\S+)", run("dwarfdump", "--uuid", path).stdout)
    return found and found.group(1)


def key_of(wanted):
    """The program key of the installed program with this identifier: its folder is named so."""
    home = os.environ.get("TOPICS_HOME") or os.path.expanduser("~/.topics")
    for program in glob.glob(os.path.join(home, "server-rs", "*", PROGRAM)):
        if uuid_of(program) == wanted:
            return os.path.basename(os.path.dirname(program))
    return None


def key_at(commit):
    root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..")
    ask = lambda: run("bash", os.path.join(root, "scripts/server-program-key.sh"), root, commit).stdout.strip()
    return ask() or (run("git", "-C", root, "fetch", "-q", "origin", commit), ask())[1]


def fetch(wanted, repo):
    """The .dSYM whose identifier is `wanted`: the kept ones first, then the build of its key.
    A program that is no longer installed has no key: then every build is tried."""
    home = os.environ.get("TOPICS_SYMBOLS_DIR") or os.path.expanduser("~/.cache/topics-symbols")
    kept = os.path.join(home, wanted + ".dSYM")
    if os.path.isdir(kept):
        return kept
    name = PROGRAM + "-symbols-macOS-arm64"
    where = f"repos/{repo}" if repo else "repos/{owner}/{repo}"
    listed = run("gh", "api", f"{where}/actions/artifacts?per_page=30&name={name}",
                 "--jq", '.artifacts[]|select(.expired|not)|"\\(.workflow_run.id) \\(.workflow_run.head_sha)"')
    key = key_of(wanted)
    for build, commit in (line.split() for line in listed.stdout.splitlines()):
        if key and key_at(commit) != key:
            continue
        with tempfile.TemporaryDirectory() as work:
            run("gh", "run", "download", build, "-n", name, "-D", work, *(["-R", repo] if repo else []))
            got = os.path.join(work, PROGRAM + ".dSYM")
            if os.path.isdir(got) and uuid_of(got) == wanted:
                os.makedirs(home, exist_ok=True)
                shutil.move(got, kept)
                return kept
        print(f"run {build}: another build", file=sys.stderr)
    return None


def stacks(text):
    """(frames, samples) of every line of the call graph, samples being its own alone."""
    out, open_lines, inside = [], [], False
    for line in text.split("\n"):
        if line.startswith("Call graph"):
            inside = True
            continue
        if line.startswith("Total number in stack"):
            break
        found = inside and re.match(r"^([ +!:|]*)(\d+) (.*)$", line)
        if not found:
            continue
        depth, count, rest = len(found.group(1)), int(found.group(2)), found.group(3)
        address = re.search(re.escape(PROGRAM) + r"\).*\[(0x[0-9a-f]+)", rest)
        name = address.group(1) if address else re.sub(r"\s+\(in .*", "", rest).strip()
        while open_lines and open_lines[-1][0] >= depth:
            open_lines.pop()
        if open_lines:
            open_lines[-1][2][0] -= count
        own = [count]
        open_lines.append((depth, name, own))
        out.append(([entry[1] for entry in open_lines], own))
    return [(frames, own[0]) for frames, own in out if own[0] > 0]


def clean(name):
    name = re.sub(r" \(in [^)]*\)", "", name)
    return re.sub(r"\[[0-9a-f]{12,16}\]", "", name).strip()


def name_addresses(addresses, load, dsym):
    """address -> names, outermost first, inlined functions included."""
    dwarf = os.path.join(dsym, "Contents/Resources/DWARF")
    with tempfile.NamedTemporaryFile("w", suffix=".txt") as listed:
        listed.write("\n".join(addresses) + "\n")
        listed.flush()
        said = run("atos", "-o", os.path.join(dwarf, os.listdir(dwarf)[0]), "-arch", "arm64",
                   "-l", load, "-i", "-f", listed.name).stdout
    # One blank line closes an address; a code with no name answers a blank line of its own first.
    groups, lines = [], []
    for line in run("c++filt", input=said).stdout.split("\n")[:-1]:
        if line or not lines:
            lines.append(line or "no name")
        else:
            groups.append(lines)
            lines = []
    if len(groups) != len(addresses):
        sys.exit(f"atos answered {len(groups)} groups for {len(addresses)} addresses")
    return {a: [clean(n) for n in reversed(g)] for a, g in zip(addresses, groups)}


def memory(path, symbols, repo, top):
    lines = open(path).read().split("\n")
    if lines[0] != "memory-profile 1":
        print(f"{path}: not a memory profile", file=sys.stderr)
        return 2
    head = dict(line.split(" ", 1) for line in lines[1:4])
    wanted = uuid_of(head["program"])
    dsym = symbols or (wanted and fetch(wanted, repo))
    if not dsym or not wanted or uuid_of(dsym) != wanted:
        print(f"no symbols of build {wanted} ({head['program']})", file=sys.stderr)
        return 1
    held = []
    for line in filter(None, lines[4:]):
        weight, _, *stack = line.split(" ")
        held.append((int(weight), stack))
    addresses = sorted({address for _, stack in held for address in stack})
    names = name_addresses(addresses, head["base"], dsym)
    inside, chains = collections.Counter(), collections.Counter()
    for weight, stack in held:
        # Written from the innermost out, and each address from the outermost in.
        own = [n for address in reversed(stack) for n in names[address] if OWN.search(n)]
        for name in set(own):
            inside[name] += weight
        chains[" > ".join(short(n) for n in own[-4:]) or "no function of ours"] += weight
    print(f"{int(head['held']) / 1e6:.0f} MB held by the program, SQLite apart")
    for title, count in (("where it was asked for", chains), ("with what it calls", inside)):
        print(f"\n== {title}")
        for name, value in count.most_common(top):
            print(f"{value / 1e6:8.1f} MB  {name[-230:]}")
    return 0


def short(name):
    """Without the types it was built for: they hide the function."""
    out, depth, at = "", 0, 0
    while at < len(name):
        if depth == 0 and name.startswith("::<", at):
            depth, at = 1, at + 3
            continue
        if depth == 0:
            out += name[at]
        # The arrow of a function type closes nothing.
        elif name[at] == "<":
            depth += 1
        elif name[at] == ">" and name[at - 1] != "-":
            depth -= 1
        at += 1
    return out.replace("topics_server_", "")


def main():
    ask = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ask.add_argument("sample")
    ask.add_argument("--memory", action="store_true")
    ask.add_argument("--symbols")
    ask.add_argument("--repo")
    ask.add_argument("--json")
    ask.add_argument("--top", type=int, default=40)
    args = ask.parse_args()
    if args.memory:
        return memory(args.sample, args.symbols, args.repo, args.top)
    text = open(args.sample, errors="replace").read()
    image = re.search(r"(0x[0-9a-f]+) -\s+0x[0-9a-f]+ \+?" + re.escape(PROGRAM) + r" .*?<([0-9A-F-]+)>", text)
    if not image:
        print(f"{args.sample}: no {PROGRAM} in this sample", file=sys.stderr)
        return 2
    load, wanted = image.groups()
    dsym = args.symbols or fetch(wanted, args.repo)
    if not dsym or uuid_of(dsym) != wanted:
        print(f"no symbols of build {wanted}", file=sys.stderr)
        return 1
    found = stacks(text)
    # Every thread is counted at every tick, so the busiest count is the length of the sample.
    threads = collections.Counter()
    for frames, count in found:
        threads[frames[0]] += count
    ticks = max(threads.values())
    addresses = sorted({f for frames, _ in found for f in frames if f.startswith("0x")})
    names = name_addresses(addresses, load, dsym)
    full = [([n for f in frames for n in names.get(f, [f])], count) for frames, count in found]
    if args.json:
        json.dump({"ticks": ticks, "stacks": full}, open(args.json, "w"))
    busy = [(frames, count) for frames, count in full if frames[-1].split(" ")[0] not in WAITS]
    leaves, inside = collections.Counter(), collections.Counter()
    for frames, count in busy:
        leaves[frames[-1]] += count
        for own in {f for f in frames if OWN.search(f)}:
            inside[own] += count
    print(f"{sum(c for _, c in busy) * 100 / ticks:.1f}% of one core, {ticks} ticks (a disk wait counts as work)")
    for title, count in (("itself", leaves), ("with what it calls", inside)):
        print(f"\n== {title}")
        for name, value in count.most_common(args.top):
            print(f"{value * 100 / ticks:6.2f}%  {name[:170]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

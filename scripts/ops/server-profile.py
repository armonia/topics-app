#!/usr/bin/env python3
"""Names and weights of a macOS `sample` of the Rust server.

The shipped program carries no function names; CI keeps them as an artifact of the build
(ci-server-symbols.sh). This finds the ones of the sampled program, refuses those of any
other build (a wrong file answers wrong names with no error), and prints where the time goes.

Usage: server-profile.py <sample.txt> [--symbols <x.dSYM>] [--repo owner/name] [--json out.json]
  without --symbols the artifact is looked for among the latest builds, by program key,
  and kept in $TOPICS_SYMBOLS_DIR (default ~/.cache/topics-symbols, about 700 MB each); once found,
  the copies of other builds leave, except one that another profile is reading
Exit: 0 report printed · 1 no symbols of this build · 2 not a sample of the server
"""
import argparse, collections, fcntl, glob, json, os, re, shutil, subprocess, sys, tempfile

PROGRAM = "topics-server-rs"
# A thread parked in one of these is waiting, not working.
WAITS = set("""__psynch_cvwait __semwait_signal __wait4 semaphore_timedwait_trap semaphore_wait_trap
__ulock_wait __ulock_wait2 mach_msg2_trap kevent __workq_kernreturn __accept poll __psynch_mutexwait
start_wqthread read swtch_pri __recvfrom __select __sigwait""".split())
# A function of ours, not the runtime's frame that carries its type as an argument.
OWN = re.compile(r"^[<(&]*(?:dyn )?topics_[a-z_]+::(?!.*(?:block_on|catch_unwind))")
# A kept copy is named by the identifier of its build: nothing else in the folder is ours to remove.
COPY = re.compile(r"[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}\.dSYM")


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


def lock(copy, how):
    """An open handle with the lock on the copy, or None. The system drops it when the process ends, however it ends."""
    try:
        handle = os.open(copy, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return None
    try:
        fcntl.flock(handle, how)
        return handle
    except OSError:
        os.close(handle)
        return None


def keep_only(kept):
    """One build on the disk: every update of the server used to leave another 700 MB behind."""
    for name in os.listdir(os.path.dirname(kept)):
        other = os.path.join(os.path.dirname(kept), name)
        inside = glob.glob(os.path.join(other, "Contents/Resources/DWARF/*"))
        # The build writes the name of the program with underscores.
        if other == kept or not COPY.fullmatch(name) or PROGRAM not in [os.path.basename(f).replace("_", "-") for f in inside]:
            continue
        # Another profile reads this one: it leaves with the next.
        handle = lock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if handle is None:
            continue
        shutil.rmtree(other, onerror=lambda _, path, why: print(f"{path}: not removed, {why[1]}", file=sys.stderr))
        os.close(handle)


def fetch(wanted, repo):
    """The .dSYM whose identifier is `wanted`: the kept ones first, then the build of its key.
    A program that is no longer installed has no key: then every build is tried."""
    home = os.environ.get("TOPICS_SYMBOLS_DIR") or os.path.expanduser("~/.cache/topics-symbols")
    kept = os.path.join(home, wanted + ".dSYM")
    # The lock is held until this process ends. Who waited for a removal finds nothing and downloads.
    if lock(kept, fcntl.LOCK_SH) is not None and os.path.isdir(kept):
        keep_only(kept)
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
                lock(got, fcntl.LOCK_SH)
                shutil.move(got, kept)
                keep_only(kept)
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


def main():
    ask = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ask.add_argument("sample")
    ask.add_argument("--symbols")
    ask.add_argument("--repo")
    ask.add_argument("--json")
    ask.add_argument("--top", type=int, default=40)
    args = ask.parse_args()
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

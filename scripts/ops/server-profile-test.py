#!/usr/bin/env python3
"""server-profile.py on a sample written by hand: weights, waits, the build it refuses, and the copies it leaves on the disk."""
import importlib.util, os, subprocess, sys, tempfile, types

here = os.path.dirname(os.path.abspath(__file__))
tool = os.path.join(here, "server-profile.py")
spec = importlib.util.spec_from_file_location("server_profile", tool)
profile = importlib.util.module_from_spec(spec)
spec.loader.exec_module(profile)

SAMPLE = """Call graph:
    100 Thread_1: main
    + 90 ???  (in topics-server-rs)  load address 0x100 + 0x10  [0x110]
    + ! 60 __psynch_cvwait  (in libsystem_kernel.dylib) + 8  [0x9]
    + ! 30 ???  (in topics-server-rs)  load address 0x100 + 0x20  [0x120]
    + 10 stat  (in libsystem_kernel.dylib) + 8  [0x8]

Total number in stack (recursive counted multiple, when >=5):

Binary Images:
       0x100 -        0x900 +topics-server-rs (0) <AAAA-BBBB> /x/topics-server-rs
"""

# Each line keeps only its own samples, so that nothing is counted twice.
found = {"/".join(frames): count for frames, count in profile.stacks(SAMPLE)}
assert found == {
    "Thread_1: main/0x110/__psynch_cvwait": 60,
    "Thread_1: main/0x110/0x120": 30,
    "Thread_1: main/stat": 10,
}, found
assert profile.clean("serve (in topics_server_rs) (serve.rs:7)") == "serve (serve.rs:7)"

with tempfile.TemporaryDirectory() as work:
    path = os.path.join(work, "sample.txt")
    with open(path, "w") as out:
        out.write(SAMPLE)
    # Symbols of another build, here none at all: refused, never a wrong name.
    said = subprocess.run([sys.executable, tool, path, "--symbols", work], capture_output=True, text=True)
    assert said.returncode == 1 and "no symbols of build AAAA-BBBB" in said.stderr, said
    with open(path, "w") as out:
        out.write("Call graph:\n")
    assert subprocess.run([sys.executable, tool, path], capture_output=True).returncode == 2

# The symbols kept on the disk: one build alone, and nothing that is not a copy of ours.
NEW, OLD, READ = (f"{digit * 8}-AAAA-BBBB-CCCC-DDDDDDDDDDDD" for digit in "123")


def copy(home, name, program="topics_server_rs"):
    inside = os.path.join(home, name, "Contents/Resources/DWARF")
    os.makedirs(inside)
    open(os.path.join(inside, program), "w").close()


with tempfile.TemporaryDirectory() as work:
    home = os.environ["TOPICS_SYMBOLS_DIR"] = os.path.join(work, "symbols")
    os.environ["TOPICS_HOME"] = work
    others = ["notes", "Another.dSYM", f"{'4' * 8}-AAAA-BBBB-CCCC-DDDDDDDDDDDD.dSYM", f"{'5' * 8}-AAAA-BBBB-CCCC-DDDDDDDDDDDD.dSYM", f"{'6' * 8}-AAAA-BBBB-CCCC-DDDDDDDDDDDD.dSYM"]
    copy(home, others[0])
    copy(home, others[1])
    copy(home, others[2], program="another-program")
    os.makedirs(os.path.join(home, others[3]))
    copy(work, "elsewhere")
    os.symlink(os.path.join(work, "elsewhere"), os.path.join(home, others[4]))
    for build in (OLD, READ):
        copy(home, build + ".dSYM")

    def left():
        return sorted(set(os.listdir(home)) - set(others))

    builds = {"1": OLD, "2": NEW}

    def fake(*args, **_):
        said = ""
        if args[:2] == ("gh", "api"):
            said = "".join(f"{build} commit\n" for build in builds)
        elif args[:3] == ("gh", "run", "download"):
            copy(args[args.index("-D") + 1], "topics-server-rs.dSYM")
            fake.build = builds[args[3]]
        elif args[0] == "dwarfdump":
            said = f"UUID: {fake.build} (arm64)"
        return types.SimpleNamespace(stdout=said)

    profile.run = fake
    # No build answers: nothing was found, so nothing leaves.
    builds.pop("2")
    assert profile.fetch(NEW, "x/y") is None and left() == [OLD + ".dSYM", READ + ".dSYM"], left()
    # Another profile is reading one copy, in a process of its own: that one stays, the other leaves.
    reader = subprocess.Popen([sys.executable, "-c", f"""
import importlib.util, sys
spec = importlib.util.spec_from_file_location("p", {tool!r}); p = importlib.util.module_from_spec(spec); spec.loader.exec_module(p)
p.keep_only = lambda kept: None
print(p.fetch({READ!r}, None), flush=True); sys.stdin.read()"""], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    assert reader.stdout.readline().strip().endswith(READ + ".dSYM")
    builds["2"] = NEW
    assert profile.fetch(NEW, "x/y") == os.path.join(home, NEW + ".dSYM")
    assert left() == [NEW + ".dSYM", READ + ".dSYM"], left()
    # It ended: the next profile, which finds its symbols already here, takes the copy away.
    reader.communicate()
    profile.fetch(NEW, "x/y")
    assert left() == [NEW + ".dSYM"], left()
    assert sorted(set(os.listdir(home)) - {NEW + ".dSYM"}) == sorted(others) and os.listdir(os.path.join(work, "elsewhere")), "a folder that is not a copy was touched"
print("server-profile: ok")

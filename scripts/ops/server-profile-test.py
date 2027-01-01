#!/usr/bin/env python3
"""server-profile.py on a sample written by hand: weights, waits, and the build it refuses."""
import importlib.util, os, subprocess, sys, tempfile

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
    # A file that is no memory profile, and one of a program with no symbols.
    assert subprocess.run([sys.executable, tool, "--memory", path], capture_output=True).returncode == 2
    with open(path, "w") as out:
        out.write("memory-profile 1\nprogram /nowhere\nbase 0x100\nheld 10\n10 1 0x110\n")
    assert subprocess.run([sys.executable, tool, "--memory", path, "--symbols", work], capture_output=True).returncode == 1
assert profile.short("<a::B>::run::<core::X<u8>>") == "<a::B>::run"
print("server-profile: ok")

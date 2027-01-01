"""Runs the Bun test files under native/ against the Rust crates of this checkout. CI only.

No Bun server takes part: each comparison reads the answers recorded from it, and
Bun is only the test runner. The crates are built as one workspace (one-workspace.py,
so this changes the Cargo.toml files of the checkout), then each crate gets its own
binaries in its own `target`, where its tests look for them: several crates name a
binary `driver`, and in one workspace the last one built takes the shared name.

    python3 scripts/rust-port/native-parity.py [shard/of]
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[2]
server = root / "server-rs" / "Cargo.toml"
target = root / "server-rs" / "target"
# Debug information of forty crates does not fit on a hosted runner's disk.
env = {**os.environ, "CARGO_PROFILE_DEV_DEBUG": "0", "CARGO_INCREMENTAL": "0",
       "CARGO_PROFILE_RELEASE_LTO": "false", "CARGO_PROFILE_RELEASE_CODEGEN_UNITS": "16"}


def run(*command):
    subprocess.run(command, cwd=root, env=env, check=True)


if not re.search(r"(?m)^\[workspace\]", server.read_text(encoding="utf-8")):
    run(sys.executable, "scripts/rust-port/one-workspace.py")
for flags in (["--release"], []):
    run("cargo", "build", *flags, "--workspace", "--bins", "--examples", "--manifest-path", str(server))
run("cargo", "build", "--release", "--manifest-path", "native/turn-host/Cargo.toml")

metadata = json.loads(subprocess.check_output(
    ["cargo", "metadata", "--no-deps", "--format-version=1", "--manifest-path", str(server)], cwd=root))
for package in metadata["packages"]:
    crate = Path(package["manifest_path"]).parent
    if crate.parent.name != "native":
        continue
    built = [(t["name"], "" if "bin" in t["kind"] else "examples") for t in package["targets"]
             if "bin" in t["kind"] or "example" in t["kind"]]
    for profile in ("release", "debug"):
        where = target / profile / "build" / package["name"]
        for name, sub in built:
            found = sorted([*where.glob(f"*/out/{name}"), *where.glob(f"*/out/{name.replace('-', '_')}")],
                           key=os.path.getmtime)
            if not found:
                sys.exit(f"no {profile} build of {name} in {package['name']}")
            out = crate / "target" / profile / sub
            out.mkdir(parents=True, exist_ok=True)
            (out / name).unlink(missing_ok=True)
            shutil.copy2(found[-1], out / name)

files = sorted(subprocess.check_output(["git", "ls-files", "native/*.test.ts"], cwd=root, text=True).split())
if len(sys.argv) > 1:
    shard, of = (int(part) for part in sys.argv[1].split("/"))
    files = files[shard - 1::of]

failed = []
for file in files:
    parts = file.split("/")
    cwd = root / "native" / parts[1] if (root / "native" / parts[1]).is_dir() else root / "native"
    print(f"::group::{file}", flush=True)
    result = subprocess.run(["bun", "test", "--timeout", "180000", f"./{(root / file).relative_to(cwd)}"], cwd=cwd, env=env)
    print("::endgroup::", flush=True)
    if result.returncode != 0:
        failed.append(file)

print(f"{len(files) - len(failed)} of {len(files)} test files passed")
if failed:
    sys.exit("failed:\n  " + "\n  ".join(failed))

"""Makes one Cargo workspace of the Rust server and its crates, in this checkout. CI only.

On its own each crate has its lock file and its target, which is what lets the areas be
written in parallel. In CI that meant building the same dependencies once per crate, forty
times, and a red run for every lock file left behind by a merge. Here they become members
of `server-rs`: one lock, one build. Python because the three hosted systems have it and
Bun is installed on Linux only.
"""
import re
from pathlib import Path

root = Path(__file__).resolve().parents[2]
native = root / "native"
crates = [native / "gate", *sorted(native.glob("server-*"))]
crates = [crate for crate in crates if (crate / "Cargo.toml").is_file()]

for crate in crates:
    path = crate / "Cargo.toml"
    tables = re.split(r"(?m)^(?=\[)", path.read_text(encoding="utf-8"))
    # Only the root of a workspace may have these.
    kept = "".join(table for table in tables if not re.match(r"\[(workspace|profile)[\].]", table))
    path.write_text(kept.replace("[package]\n", '[package]\nworkspace = "../../server-rs"\n', 1), encoding="utf-8")

server = root / "server-rs" / "Cargo.toml"
manifest = server.read_text(encoding="utf-8")
if re.search(r"(?m)^\[workspace\]", manifest):
    raise SystemExit("server-rs is already a workspace: this script is not needed any more")
members = ", ".join(f'"../native/{crate.name}"' for crate in crates)
server.write_text(f"{manifest.rstrip()}\n\n[workspace]\nmembers = [{members}]\n", encoding="utf-8")
print(f"one workspace: server-rs and {len(crates)} crates")

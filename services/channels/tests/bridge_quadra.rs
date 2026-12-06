// Il client Acme del ponte (tools/quadra.mjs) dentro `cargo test`: una barra sola per il repo.
use std::process::Command;

#[test]
fn bridge_quadra() {
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("quadra: node assente, salto");
        return;
    }
    let test = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tools/quadra.test.mjs");
    let out = Command::new("node").arg("--test").arg(&test).output().expect("node --test");
    assert!(out.status.success(), "{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
}

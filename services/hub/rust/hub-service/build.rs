//! Which sources this binary was built from, for `/health`. The deploy script passes them in; a hand build says
//! "unknown", which the deploy check reads as "not main".
fn main() {
    for var in ["HUB_BUILD_COMMIT", "HUB_BUILD_TREE"] {
        println!("cargo:rerun-if-env-changed={var}");
        println!("cargo:rustc-env={var}={}", std::env::var(var).unwrap_or_else(|_| "unknown".to_string()));
    }
}

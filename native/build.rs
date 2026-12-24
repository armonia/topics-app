fn main() {
    // Node's link flags belong to the addon alone: a Rust caller has no Node.
    if std::env::var_os("CARGO_FEATURE_ADDON").is_some() {
        napi_build::setup();
    }
}

//! The daemon as a program of its own: `topics-ai-bridge --socket … --store-dir … --parent-pid …`.

fn main() {
    let args = std::env::args().skip(1).collect();
    std::process::exit(topics_server_claude_code::bridge::daemon::run(args));
}

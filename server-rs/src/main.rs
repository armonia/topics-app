/// The allocator and how it is set; why, in `memory.rs`. Here and not in the
/// library: the linker takes the setting only from the binary itself.
#[cfg(all(not(target_env = "msvc"), not(all(unix, feature = "memory-profile"))))]
#[global_allocator]
static ALLOCATOR: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

/// The trial build that says who holds the memory (`heap_profile.rs`).
#[cfg(all(unix, feature = "memory-profile"))]
#[global_allocator]
static ALLOCATOR: topics_server_rs::heap_profile::Profiled<tikv_jemallocator::Jemalloc> = topics_server_rs::heap_profile::Profiled(tikv_jemallocator::Jemalloc);

#[cfg(not(target_env = "msvc"))]
#[export_name = "_rjem_malloc_conf"]
pub static MALLOC_CONF: &[u8] = topics_server_rs::memory::CONFIG;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--program") {
        println!("{}", topics_server_rs::program::identity());
        return;
    }
    // The same check as `server/sidecar-entry.ts`, which CI runs on the shipped
    // program: the git code is linked in and reads the checkout it stands in.
    if std::env::args().nth(1).as_deref() == Some("--native-selftest") {
        let here = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
        match topics_server_files::git_head_commit_id(here.clone()) {
            Some(commit) => println!("native ok {} {commit}", topics_server_files::native_version()),
            None => {
                eprintln!("native selftest failed: HEAD not found in {here}");
                std::process::exit(1);
            }
        }
        return;
    }
    // The process of one round of the disk map: nothing of the server starts.
    if std::env::args().nth(1).as_deref() == Some(topics_server_fleet::nodes::disk_map::round::ROUND_FLAG) {
        if let Err(error) = topics_server_fleet::nodes::disk_map::round::run_child() {
            eprintln!("[disk-map] {error}");
            std::process::exit(1);
        }
        return;
    }
    // The Topics tools of an agent's CLI, over stdio: the same program stands in
    // for `bun run topics-mcp-bridge` where there is no Bun (the installed app).
    if std::env::args().nth(1).as_deref() == Some(topics_server_app::MCP_BRIDGE_FLAG) {
        if let Err(error) = run_mcp_bridge(std::env::args().skip(2).collect()) {
            eprintln!("[topics-mcp] {error}");
            std::process::exit(1);
        }
        return;
    }
    // Any other option asks something and never starts the server: `--version` opened the database
    // of the computer it was asked on. `--started-by=` is no option: it names a test server in the process list.
    if let Some(option) = std::env::args().nth(1).filter(|arg| arg.starts_with('-') && !arg.starts_with("--started-by=")) {
        if matches!(option.as_str(), "--version" | "-V") {
            println!("topics-server-rs {}", topics_server_rs::program::identity());
            return;
        }
        eprintln!("topics-server-rs: unknown option {option}. The server starts with no option at all.");
        std::process::exit(2);
    }
    // Before the first line and the first thread: the server outlives whoever reads its log.
    topics_server_rs::log_relay::outlive_the_reader();
    // A paired node's service outranks the work it runs (`server/lib/low-priority.ts`).
    topics_server_shared::server::low_priority::raise_node_service();
    // Before anybody opens a database.
    topics_server_rs::memory::give_sqlite_the_allocator();
    // Before the runtime: it changes the environment, which no thread may be reading.
    if topics_server_rs::solo::enabled() {
        topics_server_rs::boot::prepare_environment();
    }
    topics_server_rs::memory::start();
    #[cfg(all(unix, feature = "memory-profile"))]
    topics_server_rs::heap_profile::start();
    // `gh` and git's remote calls get the token the server holds, so they stop opening the Keychain.
    topics_server_core::github_token::enable();
    let runtime = match tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("[front] {error}");
            std::process::exit(1);
        }
    };
    topics_server_rs::sign_of_life::start(runtime.handle().clone());
    if let Err(error) = runtime.block_on(topics_server_rs::run()) {
        eprintln!("[front] {error}");
        std::process::exit(1);
    }
}

/// One thread: a bridge lives beside every chat.
fn run_mcp_bridge(args: Vec<String>) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|e| e.to_string())?;
    let root = std::env::var_os("TOPICS_FRONT_ROOT").map(std::path::PathBuf::from).or_else(|| std::env::current_dir().ok()).unwrap_or_default();
    runtime.block_on(topics_server_app::run_mcp_bridge(root, args))
}
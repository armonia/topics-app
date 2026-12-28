/// The allocator and how it is set; why, in `memory.rs`. Here and not in the
/// library: the linker takes the setting only from the binary itself.
#[cfg(not(target_env = "msvc"))]
#[global_allocator]
static ALLOCATOR: tikv_jemallocator::Jemalloc = tikv_jemallocator::Jemalloc;

#[cfg(not(target_env = "msvc"))]
#[export_name = "_rjem_malloc_conf"]
pub static MALLOC_CONF: &[u8] = topics_server_rs::memory::CONFIG;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--program") {
        println!("{}", topics_server_rs::program::identity());
        return;
    }
    // The detached daemon that owns the CLI children: this program under its flag.
    if let Some(code) = topics_server_app::ai_bridge_daemon_entry() {
        std::process::exit(code);
    }
    // The MCP server an agent CLI starts for its session: this program under its flag.
    if let Some(code) = topics_server_app::mcp_bridge_entry() {
        std::process::exit(code);
    }
    // The process of one round of the disk map: nothing of the server starts.
    if std::env::args().nth(1).as_deref() == Some(topics_server_fleet::nodes::disk_map::round::ROUND_FLAG) {
        if let Err(error) = topics_server_fleet::nodes::disk_map::round::run_child() {
            eprintln!("[disk-map] {error}");
            std::process::exit(1);
        }
        return;
    }
    // Before anybody opens a database.
    topics_server_rs::memory::give_sqlite_the_allocator();
    // Before the runtime: it changes the environment, which no thread may be reading.
    if topics_server_rs::solo::enabled() {
        topics_server_rs::boot::prepare_environment();
    }
    topics_server_rs::memory::start();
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

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--program") {
        println!("{}", topics_server_rs::program::identity());
        return;
    }
    // Before the runtime: it changes the environment, which no thread may be reading.
    if topics_server_rs::solo::enabled() {
        topics_server_rs::boot::prepare_environment();
    }
    let runtime = match tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("[front] {error}");
            std::process::exit(1);
        }
    };
    if let Err(error) = runtime.block_on(topics_server_rs::run()) {
        eprintln!("[front] {error}");
        std::process::exit(1);
    }
}

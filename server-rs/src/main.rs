#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    if let Err(error) = topics_server_rs::run().await {
        eprintln!("[front] {error}");
        std::process::exit(1);
    }
}

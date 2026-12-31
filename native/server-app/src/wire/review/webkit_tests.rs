//! The capture from the server to the driver and back. @covers KANBAN-119

use std::path::Path;

use super::*;

/// A `playwright-core` with no browser behind it: what it is asked ends up in the picture.
const FAKE: &str = r#"
const { writeFileSync } = require("node:fs");
let url = "";
const page = {
  goto: async (to) => { if (to.includes("closed")) throw new Error("net::ERR_CONNECTION_REFUSED\n  at goto"); url = to; },
  screenshot: async ({ path, type }) => writeFileSync(path, `${type} ${url}`),
  evaluate: async () => "Welcome to Topics",
};
exports.webkit = { launch: async () => ({ on() {}, close: async () => {}, newContext: async () => ({ newPage: async () => page, close: async () => {} }) }) };
"#;

#[tokio::test(flavor = "multi_thread")]
async fn a_preview_is_photographed_through_the_driver() {
    let at = std::env::temp_dir().join(format!("wire-webkit-{}", std::process::id()));
    let package = at.join("node_modules/playwright-core");
    std::fs::create_dir_all(&package).unwrap();
    std::fs::write(package.join("package.json"), r#"{"main":"index.js"}"#).unwrap();
    std::fs::write(package.join("index.js"), FAKE).unwrap();
    let engine = WebKit::new(at.clone(), at.join("data"));
    let options = preview_api::PreviewBrowserOptions { settle: Duration::ZERO, ..Default::default() };
    let photos = preview_api::PreviewBrowser::new(engine, options);

    let out = at.join("shot.png").to_string_lossy().into_owned();
    let taken = photos.screenshot("http://localhost:1/card", &out, 1440, preview_api::ShotFormat::Png).await;
    assert!(taken, "{:?}", photos.last_failure());
    assert_eq!(std::fs::read_to_string(Path::new(&out)).unwrap(), "png http://localhost:1/card");
    assert!(photos.empty_app_shell("http://localhost:1/card").await);

    assert!(!photos.screenshot("http://closed:1/", &out, 1440, preview_api::ShotFormat::Jpeg(70)).await);
    assert_eq!(photos.last_failure().as_deref(), Some("net::ERR_CONNECTION_REFUSED"));
    photos.close().await;
    std::fs::remove_dir_all(at).unwrap();
}

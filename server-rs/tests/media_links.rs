//! What `/media/` and `/uploads/` serve through a link, asked to the real server.
#![cfg(unix)]

#[allow(dead_code)]
mod support;

use std::io::Read;
use std::os::unix::fs::symlink;

use serde_json::Value;
use support::Server;

/// A link in a served folder opens nothing outside it, whichever road asks.
/// @covers PROJECT-11
#[test]
fn a_link_in_a_served_folder_opens_nothing_outside() {
    let mut server = Server::new("media-links", false);
    let (media, uploads, keys) = (server.root.join("app/media"), server.root.join("data/uploads"), server.root.join("keys"));
    let mirror = server.root.join("archive/media/moved");
    for dir in [&media, &uploads, &keys, &mirror] {
        std::fs::create_dir_all(dir).unwrap();
    }
    for file in [media.join("own.txt"), uploads.join("own.txt"), keys.join("id.txt"), mirror.join("old.txt")] {
        std::fs::write(file, "text").unwrap();
    }
    for dir in [&media, &uploads] {
        symlink(&keys, dir.join("out")).unwrap();
    }
    symlink(&mirror, media.join("moved")).unwrap();
    server.start();
    let status = |path: &str| {
        let mut said = String::new();
        let _ = server.open("GET", path, &Value::Null).take(12).read_to_string(&mut said);
        said.get(9..12).unwrap_or("").to_string()
    };
    let own = [status("/media/own.txt"), status("/uploads/own.txt"), status("/media/moved/old.txt")];
    assert_eq!(own, ["200", "200", "200"]);
    let out = [status("/media/out/id.txt"), status("/uploads/out/id.txt")];
    assert_eq!(out, ["404", "403"]);
}

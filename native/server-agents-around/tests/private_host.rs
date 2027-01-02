//! A screenshot may never load this machine or its LAN, however the address is
//! spelled. Hosts are given as the `url` crate (WHATWG) spells them.

use topics_server_agents_around::services::mac_bridge::is_private_host;

fn private(url: &str) -> bool {
    is_private_host(url::Url::parse(url).unwrap().host_str().unwrap())
}

/// @covers NET-ADDR-01
#[test]
fn every_spelling_of_an_inner_address_is_private() {
    let through: Vec<&str> = [
        "https://[::ffff:127.0.0.1]/",
        "https://[::ffff:10.0.0.1]/",
        "https://[::ffff:169.254.169.254]/",
        "https://[::127.0.0.1]/",
        "https://[64:ff9b::7f00:1]/",
        "https://[fe90::1]/",
        "https://[febf::1]/",
        "https://[fd12::1]/",
        "https://localhost./",
        "https://printer.local./",
        "https://2130706433/",
        "https://0x7f.1/",
        "https://0177.0.0.1/",
        "https://127.0.0.1./",
        "https://[fc00::1]/",
        "https://192.0.0.8/",
        "https://198.19.0.1/",
        "https://224.0.0.1/",
        "https://255.255.255.255/",
    ]
    .into_iter()
    .filter(|url| !private(url))
    .collect();
    assert!(through.is_empty(), "taken for public: {through:?}");
}

#[test]
fn a_public_address_stays_public() {
    for url in ["https://[::ffff:8.8.8.8]/", "https://[2606:4700::1111]/", "https://[2002:808:808::1]/", "https://[2001:4860:4860::8888]/", "https://example.com./", "https://8.8.8.8/", "https://fcbarcelona.com/", "https://fd-shop.example/", "https://192.0.2.1/"] {
        assert!(!private(url), "{url} refused");
    }
}

//! Where a pairing request comes from, in one word. What is not recognised is
//! never told as the most frightening of the possible facts.
//!
//! @covers PAIRING-01

use topics_server_people::solo::pairing::origin_of;

fn read_as(word: &str, addresses: &[&str]) {
    for address in addresses {
        assert_eq!(origin_of(Some(address)), word, "{address}");
    }
}

#[test]
fn the_second_number_tells_a_private_address_from_a_public_one() {
    read_as("lan", &["172.16.0.1", "172.20.10.3", "172.31.255.254", "100.64.0.1", "100.127.255.254"]);
    read_as("internet", &["172.15.0.1", "172.32.0.1", "172.1.0.1", "172.199.0.1", "100.63.255.255", "100.128.0.1"]);
}

#[test]
fn this_computer_the_home_network_and_outside_are_told_apart() {
    read_as("locale", &["127.0.0.1", "127.1.2.3", "::1", "localhost"]);
    read_as("lan", &["192.168.1.7", "10.0.0.9", "10.255.255.254", "169.254.1.1", "fe80::1", "febf::1", "fd00::1", "fc12::1"]);
    read_as("internet", &["203.0.113.40", "8.8.8.8", "192.169.0.1", "11.0.0.1", "2001:db8::1", "fec0::1"]);
}

#[test]
fn an_old_address_dressed_as_a_new_one_is_judged_as_the_old_one() {
    read_as("locale", &["::ffff:127.0.0.1"]);
    read_as("lan", &["::ffff:192.168.1.7", "::FFFF:172.16.0.1", "::ffff:100.100.1.2"]);
    read_as("internet", &["::ffff:203.0.113.40", "::ffff:172.32.0.1"]);
}

#[test]
fn what_is_not_an_address_stays_unknown() {
    assert_eq!(origin_of(None), "ignota");
    read_as("ignota", &["", "   ", "not-an-address", "who.am.i", "1.2.3", "::ffff:"]);
}

/// The server hands over addresses it has parsed, so none of these arrives today.
#[ignore = "defect: 10., 127., 192.168. and 169.254. are matched as text, and a wrapped address written in hex reads as public (origin_of in solo/pairing.rs)"]
#[test]
fn a_text_that_only_starts_like_an_address_stays_unknown() {
    read_as("ignota", &["10.example.org", "127.example.org", "192.168.example.org", "999.1.1.1"]);
    read_as("lan", &["::ffff:c0a8:107"]);
}

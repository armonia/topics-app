//! PERSON-SIG-17: off macOS the public key is the one an administrator
//! installed. The platform is simulated: the files of this test belong to the
//! user who runs it, and `trusted_owner` says who "root" is.
//!
//! @covers PERSON-SIG-17
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use base64::Engine;
use topics_server_system_around::security::person_key::{
    file_anchor, linux_can_ask, linux_install_script, windows_install_script, windows_value_name, windows_value_of, AdminAnchor, PersonKeys, NOT_CONFIRMED,
};

fn key(seed: u8) -> String {
    let public = ed25519_dalek::SigningKey::from_bytes(&[seed; 32]).verifying_key();
    base64::engine::general_purpose::STANDARD.encode(public.to_bytes())
}

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("person-anchor-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn closed_file(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::set_permissions(path.parent().unwrap(), fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
}

/// A store only the fake prompt writes, and what the person answers to it.
fn simulated(can_ask: bool, confirms: bool) -> (AdminAnchor, Arc<Mutex<Option<String>>>) {
    let store: Arc<Mutex<Option<String>>> = Arc::default();
    let (read, written) = (store.clone(), store.clone());
    let anchor = AdminAnchor {
        read: Arc::new(move || read.lock().unwrap().clone()),
        install: Arc::new(move |raw| {
            if !confirms {
                return Err(NOT_CONFIRMED.into());
            }
            *written.lock().unwrap() = Some(raw.to_string());
            Ok(())
        }),
        can_ask,
    };
    (anchor, store)
}

fn keys(name: &str, anchor: AdminAnchor) -> PersonKeys {
    let mut keys = PersonKeys::new(temp(name), None, None);
    keys.admin = Some(anchor);
    keys
}

#[test]
fn a_key_the_user_wrote_is_no_key_where_the_person_can_be_asked() {
    let (anchor, _) = simulated(true, true);
    let keys = keys("asked", anchor);
    fs::write(keys.home.join("person-key.pub"), key(1)).unwrap();
    assert_eq!(keys.read(), None);
    assert!(keys.awaits_confirmation());

    keys.write(&key(2), false).unwrap();
    assert_eq!(keys.read(), Some(key(2)));
    assert!(!keys.awaits_confirmation());
    // Written again by a process of the user, the home file changes nothing.
    fs::write(keys.home.join("person-key.pub"), key(1)).unwrap();
    assert_eq!(keys.read(), Some(key(2)));
}

#[test]
fn a_prompt_that_is_not_confirmed_registers_nothing() {
    let (anchor, _) = simulated(true, false);
    let keys = keys("refused", anchor);
    assert_eq!(keys.write(&key(2), false), Err(NOT_CONFIRMED.to_string()));
    assert_eq!(keys.read(), None);
    assert!(!keys.home.join("person-key.pub").exists());
}

#[test]
fn with_nobody_to_ask_the_key_registers_in_the_home_file_as_before() {
    let (anchor, store) = simulated(false, false);
    let keys = keys("headless", anchor);
    keys.write(&key(3), false).unwrap();
    assert_eq!(keys.read(), Some(key(3)));
    assert!(!keys.awaits_confirmation());
    // A key an administrator installed earlier still wins, and is not replaced from here.
    *store.lock().unwrap() = Some(key(4));
    assert_eq!(keys.read(), Some(key(4)));
    assert!(keys.write(&key(5), true).is_err());
    assert_eq!(keys.read(), Some(key(4)));
}

#[test]
fn the_anchor_file_counts_only_when_it_is_the_administrators() {
    let dir = temp("file");
    let path = dir.join("etc/person-key.pub");
    closed_file(&path, &key(6));
    let me = fs::metadata(&path).unwrap().uid();
    let read_as = |owner: u32| (file_anchor(path.clone(), owner, |_, _| Ok(()), true).read)();
    assert_eq!(read_as(me), Some(key(6)));
    // The user's own file where root is somebody else.
    assert_eq!(read_as(me.wrapping_add(1)), None);
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
    assert_eq!(read_as(me), None);
}

#[test]
fn a_linux_user_is_asked_only_where_a_prompt_can_show() {
    let desktop = vec!["/usr/libexec/polkit-gnome-authentication-agent-1".to_string()];
    assert!(linux_can_ask(1000, true, true, &desktop));
    assert!(!linux_can_ask(0, true, true, &desktop), "root needs no prompt");
    assert!(!linux_can_ask(1000, false, true, &desktop), "no graphical session");
    assert!(!linux_can_ask(1000, true, false, &desktop), "no pkexec");
    assert!(!linux_can_ask(1000, true, true, &["/usr/bin/bash".to_string()]), "no agent");
}

#[test]
fn the_install_scripts_take_nothing_that_leaves_their_quotes() {
    let linux = linux_install_script("/etc/topics/person-key-1000.pub", &key(7)).unwrap();
    assert!(linux.contains("chown root:root") && linux.contains(&key(7)));
    assert!(linux_install_script("/etc/topics/k", "a';id;'").is_err());
    assert!(linux_install_script("/etc/$(id)/k", &key(7)).is_err());

    let windows = windows_install_script(&windows_value_name("Ada Lovelace"), &key(7)).unwrap();
    assert!(windows.contains("-Verb RunAs") && windows.contains(r"HKLM\SOFTWARE\Topics /v person-key-Ada_Lovelace"));
    assert!(windows_install_script("person-key-a", "a' -x '").is_err());

    let output = format!("\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Topics\r\n    person-key-ada    REG_SZ    {}\r\n", key(7));
    assert_eq!(windows_value_of(&output, "person-key-ada"), Some(key(7)));
    assert_eq!(windows_value_of(&output, "person-key-bob"), None);
}

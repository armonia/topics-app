//! What removing a folder gives back. `du` counts an APFS clone in full, and a
//! worktree born as a clone shares most of its blocks: on a real checkout `du`
//! says ten to sixty times what comes back.

use std::collections::HashMap;
use std::fs;
use std::path::Path;

/// The blocks only this file holds (`ATTR_CMNEXT_PRIVATESIZE`, getattrlist(2)).
#[cfg(target_os = "macos")]
fn private_bytes(path: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    #[repr(C, packed(4))]
    struct Reply {
        length: u32,
        private: i64,
    }
    const FSOPT_NOFOLLOW: u32 = 0x1;
    const FSOPT_ATTR_CMN_EXTENDED: u32 = 0x20;
    const ATTR_CMNEXT_PRIVATESIZE: u32 = 0x8;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut want = libc::attrlist { bitmapcount: 5, reserved: 0, commonattr: 0, volattr: 0, dirattr: 0, fileattr: 0, forkattr: ATTR_CMNEXT_PRIVATESIZE };
    let mut reply = Reply { length: 0, private: 0 };
    // SAFETY: `name` ends in NUL, and both buffers live for the call with their true size.
    let code = unsafe {
        libc::getattrlist(
            name.as_ptr(),
            std::ptr::addr_of_mut!(want).cast(),
            std::ptr::addr_of_mut!(reply).cast(),
            std::mem::size_of::<Reply>(),
            FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED,
        )
    };
    let (length, private) = (reply.length, reply.private);
    (code == 0 && length as usize >= std::mem::size_of::<Reply>()).then(|| private.max(0) as u64)
}

#[cfg(not(target_os = "macos"))]
fn private_bytes(_: &Path) -> Option<u64> {
    None
}

#[cfg(unix)]
fn on_disk(meta: &fs::Metadata) -> (u64, Option<((u64, u64), u64)>) {
    use std::os::unix::fs::MetadataExt;
    (meta.blocks() * 512, (meta.nlink() > 1).then(|| ((meta.dev(), meta.ino()), meta.nlink())))
}

#[cfg(not(unix))]
fn on_disk(meta: &fs::Metadata) -> (u64, Option<((u64, u64), u64)>) {
    (meta.len(), None)
}

/// A floor: blocks shared by two files of the same folder are left out, and so is
/// whatever cannot be read. Links are not followed.
pub fn own_bytes(root: &Path) -> u64 {
    let (mut total, mut stack, mut linked) = (0, vec![root.to_path_buf()], HashMap::new());
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(entry.path());
                continue;
            }
            let (blocks, link) = on_disk(&meta);
            // A hard link comes back only when every name of the file is in here.
            if let Some((file, names)) = link {
                let seen = linked.entry(file).or_insert(0);
                *seen += 1;
                if *seen < names {
                    continue;
                }
            }
            total += private_bytes(&entry.path()).unwrap_or(blocks);
        }
    }
    total
}

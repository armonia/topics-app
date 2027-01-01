//! What each system says about the entries of a folder.

use crate::Entry;
use std::io;
use std::path::Path;

#[cfg(unix)]
pub(crate) fn volume_of(path: &Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    Some(std::fs::metadata(path).ok()?.dev())
}

#[cfg(unix)]
pub(crate) fn read_dir(path: &Path, volume: u64) -> io::Result<Vec<Entry>> {
    use std::os::unix::fs::MetadataExt;
    let mut out = Vec::new();
    for item in std::fs::read_dir(path)? {
        let item = item?;
        // A file removed meanwhile is simply no longer here.
        let Ok(meta) = item.metadata() else { continue };
        let kind = meta.file_type();
        let dir = kind.is_dir();
        let allocated = meta.blocks() * 512;
        let mut entry = Entry {
            name: item.file_name(),
            dir,
            skip: kind.is_symlink() || meta.dev() != volume,
            bytes: allocated,
            reclaim: allocated,
            shared: None,
            own: 0,
            links: 1,
        };
        if !dir && !entry.skip {
            if meta.nlink() > 1 {
                // Another name keeps the data alive: removing this one gives nothing back for certain.
                entry.shared = Some((meta.dev(), meta.ino()));
                entry.reclaim = 0;
                entry.links = meta.nlink();
            }
            #[cfg(target_os = "macos")]
            apfs::apply(&item.path(), meta.dev(), &mut entry);
        }
        out.push(entry);
    }
    Ok(out)
}

/// Clones: `du` charges the same blocks to every copy.
#[cfg(target_os = "macos")]
mod apfs {
    use crate::Entry;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const ATTR_CMNEXT_PRIVATESIZE: u32 = 0x0000_0008;
    const ATTR_CMNEXT_CLONEID: u32 = 0x0000_0100;
    const FSOPT_NOFOLLOW: u32 = 0x0000_0001;
    const FSOPT_ATTR_CMN_EXTENDED: u32 = 0x0000_0020;
    /// Clone ids and inodes must not collide in the same set.
    const CLONE_SPACE: u64 = 1 << 63;

    #[repr(C, packed(4))]
    struct Answer {
        length: u32,
        returned: [u32; 5],
        private_size: i64,
        clone_id: u64,
    }

    pub(super) fn apply(path: &Path, dev: u64, entry: &mut Entry) {
        let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return };
        let mut list: libc::attrlist = unsafe { std::mem::zeroed() };
        list.bitmapcount = 5;
        list.commonattr = 0x8000_0000; // ATTR_CMN_RETURNED_ATTRS
        list.forkattr = ATTR_CMNEXT_PRIVATESIZE | ATTR_CMNEXT_CLONEID;
        let mut answer: Answer = unsafe { std::mem::zeroed() };
        let status = unsafe {
            libc::getattrlist(
                c_path.as_ptr(),
                (&mut list as *mut libc::attrlist).cast(),
                (&mut answer as *mut Answer).cast(),
                std::mem::size_of::<Answer>(),
                FSOPT_NOFOLLOW | FSOPT_ATTR_CMN_EXTENDED,
            )
        };
        let returned = answer.returned;
        let wanted = ATTR_CMNEXT_PRIVATESIZE | ATTR_CMNEXT_CLONEID;
        // Not APFS, or an older system: the allocated size stands.
        if status != 0 || returned[4] & wanted != wanted {
            return;
        }
        let private = u64::try_from(answer.private_size).unwrap_or(0).min(entry.bytes);
        if private < entry.bytes {
            entry.reclaim = entry.reclaim.min(private);
            if entry.shared.is_none() {
                entry.shared = Some((dev | CLONE_SPACE, answer.clone_id));
                entry.own = private;
            }
        }
    }
}

/// Runs the calling thread behind everything else, disk reads included where the system allows.
/// On Windows it does nothing: the walk lowers its disk reads folder by folder (`low_io`) and
/// keeps the normal CPU priority, because anything below it never runs on a computer whose
/// processors are all taken (measured: 76 s instead of 0.5 s for 2,000 folders).
pub fn lower_priority() {
    #[cfg(target_os = "macos")]
    unsafe {
        // PRIO_DARWIN_THREAD = 3, PRIO_DARWIN_BG = 0x1000: low CPU and throttled disk.
        libc::setpriority(3, 0, 0x1000);
    }
    #[cfg(target_os = "linux")]
    unsafe {
        // On Linux the nice value belongs to the thread.
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        // IOPRIO_WHO_PROCESS = 1, class IDLE = 3: disk reads wait for everybody else's.
        libc::syscall(libc::SYS_ioprio_set, 1, 0, 3 << 13);
    }
}

/// Asks the disk to serve the reads of this handle after those of everybody else.
#[cfg(windows)]
fn low_io(handle: windows_sys::Win32::Foundation::HANDLE) -> bool {
    use windows_sys::Win32::Storage::FileSystem::{
        FileIoPriorityHintInfo, IoPriorityHintLow, SetFileInformationByHandle, FILE_IO_PRIORITY_HINT_INFO,
    };
    // Windows wants this block on an 8 byte boundary.
    #[repr(C, align(8))]
    struct Hint(FILE_IO_PRIORITY_HINT_INFO);
    let hint = Hint(FILE_IO_PRIORITY_HINT_INFO { PriorityHint: IoPriorityHintLow });
    let size = std::mem::size_of::<FILE_IO_PRIORITY_HINT_INFO>() as u32;
    unsafe { SetFileInformationByHandle(handle, FileIoPriorityHintInfo, std::ptr::from_ref(&hint).cast(), size) != 0 }
}

#[cfg(windows)]
pub(crate) fn volume_of(path: &Path) -> Option<u64> {
    // Mount points are reparse points and are skipped while listing: nothing to compare here.
    std::fs::metadata(path).ok().map(|_| 0)
}

/// A directory listing that carries allocation size and file id: no file is opened.
#[cfg(windows)]
pub(crate) fn read_dir(path: &Path, _volume: u64) -> io::Result<Vec<Entry>> {
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::ERROR_NO_MORE_FILES;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdBothDirectoryInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_ID_BOTH_DIR_INFO,
    };
    const SYMLINK: u32 = 0xA000_000C;
    const MOUNT_POINT: u32 = 0xA000_0003;

    let folder = std::fs::OpenOptions::new().read(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path)?;
    let handle = folder.as_raw_handle() as _;
    let mut about: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut about) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // A volume that takes no hint is read all the same.
    low_io(handle);
    let serial = u64::from(about.dwVolumeSerialNumber);
    // u64 elements: the records are 8-byte aligned.
    let mut buffer = vec![0u64; 8 * 1024];
    let mut out = Vec::new();
    loop {
        let ok = unsafe {
            GetFileInformationByHandleEx(handle, FileIdBothDirectoryInfo, buffer.as_mut_ptr().cast(), (buffer.len() * 8) as u32)
        };
        if ok == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_NO_MORE_FILES as i32) {
                return Ok(out);
            }
            return Err(error);
        }
        let mut offset = 0usize;
        loop {
            let record = unsafe { &*buffer.as_ptr().cast::<u8>().add(offset).cast::<FILE_ID_BOTH_DIR_INFO>() };
            let name = unsafe { std::slice::from_raw_parts(record.FileName.as_ptr(), record.FileNameLength as usize / 2) };
            let name = std::ffi::OsString::from_wide(name);
            if name != "." && name != ".." {
                let dir = record.FileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0;
                // For a reparse point the extended-attribute size holds the tag. Cloud folders
                // are reparse points too and are walked: only links and mounts are not.
                let skip = record.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
                    && (record.EaSize == SYMLINK || record.EaSize == MOUNT_POINT);
                let allocated = u64::try_from(record.AllocationSize).unwrap_or(0);
                out.push(Entry {
                    name,
                    dir,
                    skip,
                    bytes: allocated,
                    reclaim: allocated,
                    // The listing does not count names, so every file is remembered.
                    shared: (!dir).then_some((serial, record.FileId as u64)),
                    own: 0,
                    links: 1,
                });
            }
            if record.NextEntryOffset == 0 {
                break;
            }
            offset += record.NextEntryOffset as usize;
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, GetThreadInformation, GetThreadPriority, ThreadMemoryPriority, MEMORY_PRIORITY_INFORMATION,
    };

    /// The memory and the processor priority of this thread.
    fn priorities() -> (u32, i32) {
        let mut memory: MEMORY_PRIORITY_INFORMATION = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<MEMORY_PRIORITY_INFORMATION>() as u32;
        let read = unsafe { GetThreadInformation(GetCurrentThread(), ThreadMemoryPriority, std::ptr::from_mut(&mut memory).cast(), size) };
        assert_ne!(read, 0);
        (memory.MemoryPriority, unsafe { GetThreadPriority(GetCurrentThread()) })
    }

    /// @covers SYSTEM-DISK-11
    #[test]
    fn the_walk_keeps_the_normal_processor_priority_and_lowers_the_disk() {
        std::thread::spawn(|| {
            // Compared with what the thread was born with: a runner of the CI starts its steps below the normal
            // memory priority. The background mode of Windows would leave 1 there, and starve the walk.
            let before = priorities();
            super::lower_priority();
            assert_eq!(priorities(), before);
        })
        .join()
        .unwrap();
        let folder = std::fs::OpenOptions::new().read(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(std::env::temp_dir()).unwrap();
        assert!(super::low_io(folder.as_raw_handle() as _));
    }
}

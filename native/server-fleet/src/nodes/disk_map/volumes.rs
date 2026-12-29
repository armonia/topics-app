//! The disks of this machine (`lib/disk-volumes.ts`). Nothing here blocks: a
//! network disk that stopped answering has a deadline, and is shown with its
//! last reading. On macOS the volumes of one APFS container are one disk.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Volume {
    pub mount: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub used_bytes: u64,
    /// Other mounts of the same disk: a folder under one of them is on this disk.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also: Vec<String>,
}

pub type Reading<'a> = Pin<Box<dyn Future<Output = Vec<Volume>> + Send + 'a>>;

/// How the disks are read: [`System`], or a fake.
pub trait Volumes: Send + Sync {
    fn read(&self) -> Reading<'_>;
}

const DEADLINE: Duration = Duration::from_secs(3);

#[derive(Default)]
struct Kept {
    last: HashMap<String, Volume>,
    /// A reading still stuck is not asked for again: each one holds a thread.
    pending: std::collections::HashSet<String>,
    /// Which container each device is in; `None` when it is not APFS.
    containers: HashMap<String, Option<String>>,
    mac: Vec<Volume>,
}

#[derive(Default, Clone)]
pub struct System(Arc<Mutex<Kept>>);

/// `(total, free for us, used)` of the filesystem of `mount`.
#[cfg(unix)]
fn stat(mount: &str) -> Option<(u64, u64, u64)> {
    let name = std::ffi::CString::new(mount).ok()?;
    // Safety: `name` is terminated and `stat` is read only on success.
    let stat = unsafe {
        let mut stat = std::mem::zeroed::<libc::statvfs>();
        (libc::statvfs(name.as_ptr(), &mut stat) == 0).then_some(stat)?
    };
    #[allow(clippy::unnecessary_cast)]
    let (size, blocks, free, available) = (stat.f_frsize as u64, stat.f_blocks as u64, stat.f_bfree as u64, stat.f_bavail as u64);
    Some((size * blocks, size * available, size * blocks.saturating_sub(free)))
}

#[cfg(windows)]
fn stat(mount: &str) -> Option<(u64, u64, u64)> {
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = mount.encode_utf16().chain([0]).collect();
    let (mut available, mut total, mut free) = (0u64, 0u64, 0u64);
    // Safety: `wide` is terminated and the three outputs live through the call.
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut available, &mut total, &mut free) };
    (ok != 0).then(|| (total, available, total.saturating_sub(free)))
}

/// Filesystems that hold a person's data.
fn is_linux_disk(kind: &str) -> bool {
    matches!(kind, "ext2" | "ext3" | "ext4" | "btrfs" | "xfs" | "f2fs" | "zfs" | "bcachefs" | "ntfs" | "ntfs3" | "fuseblk" | "exfat" | "vfat")
}

/// `/proc/mounts` writes a space as `\040`.
fn unescape(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find('\\') {
        let code = rest.get(at + 1..at + 4).and_then(|d| u8::from_str_radix(d, 8).ok());
        out.push_str(&rest[..at]);
        out.push(code.map_or('\\', char::from));
        rest = &rest[at + if code.is_some() { 4 } else { 1 }..];
    }
    out + rest
}

fn linux_mounts(table: &str) -> Vec<String> {
    let mut devices = std::collections::HashSet::new();
    let mut found = vec!["/".to_string()];
    for line in table.lines() {
        let mut parts = line.split(' ');
        let (Some(device), Some(mount), Some(kind)) = (parts.next(), parts.next(), parts.next()) else { continue };
        // The same device mounted twice is one disk.
        if !is_linux_disk(kind) || mount.starts_with("/boot") || !devices.insert(device) {
            continue;
        }
        let path = unescape(mount);
        if path != "/" {
            found.push(path);
        }
    }
    found
}

#[derive(Debug, PartialEq)]
struct DfRow {
    device: String,
    total: u64,
    free: u64,
    mount: String,
}

/// `df -kP` on macOS. Both a device ("map auto_home") and a mount may hold spaces.
fn df_rows(out: &str) -> Vec<DfRow> {
    let row = regex::Regex::new(r"^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(/.*)$").expect("a fixed pattern");
    out.lines()
        .filter_map(|line| {
            let m = row.captures(line)?;
            let kb = |i: usize| m[i].parse::<u64>().ok().map(|n| n.saturating_mul(1024));
            Some(DfRow { device: m[1].to_string(), total: kb(2)?, free: kb(4)?, mount: m[5].to_string() })
        })
        .collect()
}

async fn run(argv: &[&str]) -> Option<String> {
    let mut command = tokio::process::Command::new(argv[0]);
    command.args(&argv[1..]).kill_on_drop(true).stdin(std::process::Stdio::null());
    let out = tokio::time::timeout(DEADLINE, command.output()).await.ok()?.ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
}

/// The boot volume first, then the shortest name: it stands for its whole disk.
fn disks_of(mut rows: Vec<DfRow>, containers: &HashMap<String, Option<String>>) -> Vec<Volume> {
    rows.retain(|r| r.total > 0 && (r.mount == "/" || r.mount.starts_with("/Volumes/")));
    rows.sort_by_key(|r| r.mount.len());
    let number = regex::Regex::new(r"^/dev/(disk\d+)").expect("a fixed pattern");
    let mut disks: Vec<(String, Volume)> = Vec::new();
    for row in rows {
        let disk = number.captures(&row.device).map(|m| m[1].to_string());
        // A container is named after its disk, so a volume `diskutil` did not answer for still joins it.
        let container = disk.and_then(|n| containers.get(&row.device).map_or(Some(n), Clone::clone));
        let key = container.map_or_else(|| row.mount.clone(), |c| format!("{c}:{}", row.total));
        match disks.iter_mut().find(|(k, _)| *k == key) {
            Some((_, volume)) => volume.also.push(row.mount),
            // `Used` of one APFS volume leaves out the others: what the disk uses is all that is not available.
            None => disks.push((key, Volume { mount: row.mount, total_bytes: row.total, free_bytes: row.free, used_bytes: row.total.saturating_sub(row.free), also: Vec::new() })),
        }
    }
    disks.into_iter().map(|(_, v)| v).collect()
}

impl System {
    fn kept(&self) -> std::sync::MutexGuard<'_, Kept> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }

    async fn mac(&self) -> Vec<Volume> {
        let Some(out) = run(&["/bin/df", "-kP"]).await else { return self.kept().mac.clone() };
        let rows = df_rows(&out);
        let apfs = regex::Regex::new(r"<key>APFSContainerReference</key>\s*<string>([^<]+)</string>").expect("a fixed pattern");
        for row in rows.iter().filter(|r| r.device.starts_with("/dev/disk")) {
            if self.kept().containers.contains_key(&row.device) {
                continue;
            }
            let Some(info) = run(&["/usr/sbin/diskutil", "info", "-plist", &row.mount]).await.filter(|i| i.contains("<plist")) else { continue };
            let found = apfs.captures(&info).map(|m| m[1].to_string());
            self.kept().containers.insert(row.device.clone(), found);
        }
        let mut kept = self.kept();
        kept.mac = disks_of(rows, &kept.containers);
        kept.mac.clone()
    }

    async fn within(&self, mount: String) -> Option<Volume> {
        if !self.kept().pending.insert(mount.clone()) {
            return self.kept().last.get(&mount).cloned();
        }
        let (me, at) = (self.clone(), mount.clone());
        let asked = tokio::task::spawn_blocking(move || {
            let now = stat(&at).filter(|s| s.0 > 0).map(|(total_bytes, free_bytes, used_bytes)| Volume { mount: at.clone(), total_bytes, free_bytes, used_bytes, also: Vec::new() });
            let mut kept = me.kept();
            kept.pending.remove(&at);
            match &now {
                Some(volume) => kept.last.insert(at, volume.clone()),
                None => kept.last.remove(&at),
            };
            now
        });
        match tokio::time::timeout(DEADLINE, asked).await {
            Ok(done) => done.ok().flatten(),
            Err(_) => self.kept().last.get(&mount).cloned(),
        }
    }

    async fn all(&self) -> Vec<Volume> {
        if cfg!(target_os = "macos") {
            return self.mac().await;
        }
        let mounts: Vec<String> = if cfg!(windows) {
            ('C'..='Z').map(|letter| format!("{letter}:\\")).collect()
        } else {
            std::fs::read_to_string("/proc/mounts").map(|t| linux_mounts(&t)).unwrap_or_else(|_| vec!["/".into()])
        };
        let mut reading = tokio::task::JoinSet::new();
        for (index, mount) in mounts.into_iter().enumerate() {
            let me = self.clone();
            reading.spawn(async move { (index, me.within(mount).await) });
        }
        let mut found: Vec<(usize, Volume)> = reading.join_all().await.into_iter().filter_map(|(i, v)| Some((i, v?))).collect();
        found.sort_by_key(|(i, _)| *i);
        found.into_iter().map(|(_, v)| v).collect()
    }
}

impl Volumes for System {
    fn read(&self) -> Reading<'_> {
        Box::pin(self.all())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mac_disk_and_its_recovery_volume_are_one_and_system_volumes_are_left_out() {
        let out = "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
            /dev/disk3s1s1 1000 100 400 20% /\n\
            /dev/disk3s5 1000 500 400 56% /System/Volumes/Data\n\
            map auto_home 0 0 0 100% /System/Volumes/Data/home\n\
            /dev/disk3s3 1000 10 400 3% /Volumes/Recovery\n\
            /dev/disk5s1 2000 1000 900 53% /Volumes/My Disk\n";
        let containers = HashMap::from([("/dev/disk3s1s1".to_string(), Some("disk3".to_string()))]);
        let disks = disks_of(df_rows(out), &containers);
        assert_eq!(disks.iter().map(|d| d.mount.as_str()).collect::<Vec<_>>(), ["/", "/Volumes/My Disk"]);
        assert_eq!(disks[0].also, ["/Volumes/Recovery"]);
        assert_eq!(disks[0].used_bytes, 600 * 1024);
    }

    #[test]
    fn linux_mounts_are_the_disks_once_each() {
        let table = "/dev/a / ext4 rw 0 0\nproc /proc proc rw 0 0\n/dev/b /mnt/my\\040disk xfs rw 0 0\n/dev/b /mnt/again xfs rw 0 0\n/dev/c /boot vfat rw 0 0\n";
        assert_eq!(linux_mounts(table), ["/", "/mnt/my disk"]);
    }
}

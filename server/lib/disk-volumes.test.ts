/**
 * The disks of a machine: one per APFS container, and never a wait on a disk
 * that stopped answering. The texts below have the shape `df -kP` and
 * `diskutil info -plist` print on macOS.
 *
 * @covers SYSTEM-DISK-11
 */
import { describe, expect, test } from "bun:test";
import { createVolumeReader, type VolumeIo } from "./disk-volumes";

const DF = `Filesystem                1024-blocks      Used  Available Capacity  Mounted on
/dev/disk3s1s1              971350180  11204152   17890412    39%    /
devfs                             213       213          0   100%    /dev
/dev/disk3s6                971350180   7340052   17890412    30%    /System/Volumes/VM
/dev/disk3s2                971350180   8123456   17890412    32%    /System/Volumes/Preboot
/dev/disk3s4                971350180      6120   17890412     1%    /System/Volumes/Update
/dev/disk1s2                   512000      6168     495008     2%    /System/Volumes/xarts
/dev/disk3s5                971350180 925000000   17890412    99%    /System/Volumes/Data
map auto_home                       0         0          0   100%    /System/Volumes/Data/home
/dev/disk3s3                971350180   2000000   17890412    11%    /Volumes/Recovery
/dev/disk5s1                  1000000    400000     600000    40%    /Volumes/Old Backup
//guest@nas/share           500000000 100000000  400000000    20%    /Volumes/share
`;

const plist = (keys: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${keys}
</dict>
</plist>`;
const inContainer = (container: string) => plist(`\t<key>APFSContainerReference</key>
\t<string>${container}</string>
\t<key>FilesystemType</key>
\t<string>apfs</string>`);
const OUTSIDE_ANY_CONTAINER = plist(`\t<key>FilesystemType</key>
\t<string>hfs</string>`);

function mac(diskutil: (mount: string) => string | null): VolumeIo {
  return {
    platform: "darwin",
    run: async (argv) => (argv[0] === "/bin/df" ? DF : diskutil(argv.at(-1)!)),
    statfs: async () => { throw new Error("macOS reads df alone: statfs waits on a dead disk"); },
    mountTable: () => "",
    timeoutMs: 50,
  };
}

describe("disks of a Mac", () => {
  const answers = (mount: string) => (mount === "/Volumes/Old Backup" ? OUTSIDE_ANY_CONTAINER : inContainer("disk3"));

  test("the system, data and recovery volumes are one disk, used by all that is not available", async () => {
    const volumes = await createVolumeReader(mac(answers))();
    expect(volumes.map((v) => v.mount)).toEqual(["/", "/Volumes/share", "/Volumes/Old Backup"]);
    const [boot] = volumes;
    expect(boot!.also).toEqual(["/Volumes/Recovery"]);
    expect(boot!.usedBytes).toBe((971350180 - 17890412) * 1024);
    expect(boot!.freeBytes).toBe(17890412 * 1024);
  });

  test("a volume diskutil does not answer for still joins its container", async () => {
    const volumes = await createVolumeReader(mac((mount) => (mount === "/Volumes/Recovery" ? null : answers(mount))))();
    expect(volumes.map((v) => v.mount)).toEqual(["/", "/Volumes/share", "/Volumes/Old Backup"]);
  });
});

describe("a disk that stopped answering", () => {
  test("is waited for only up to the deadline, keeps its last reading and is not asked twice", async () => {
    let dead = false;
    let asked = 0;
    const read = createVolumeReader({
      platform: "linux",
      run: async () => null,
      statfs: (path) => {
        if (path === "/mnt/nas" && dead) { asked++; return new Promise<never>(() => {}); }
        return Promise.resolve({ bsize: 1024, blocks: 100, bfree: 40, bavail: 30 });
      },
      mountTable: () => "/dev/sda1 / ext4 rw 0 0\n/dev/sdb1 /mnt/nas ext4 rw 0 0\n",
      timeoutMs: 30,
    });
    expect((await read()).map((v) => v.mount)).toEqual(["/", "/mnt/nas"]);
    dead = true;
    const started = performance.now();
    expect((await read()).map((v) => v.mount)).toEqual(["/", "/mnt/nas"]);
    await read();
    expect(performance.now() - started).toBeLessThan(200);
    expect(asked).toBe(1);
  });
});

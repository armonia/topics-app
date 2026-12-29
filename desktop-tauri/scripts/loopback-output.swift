// The two things `loopback-output.sh` needs from CoreAudio: make a device the
// output, and say how loud what it plays is. A loopback device gives back as
// input whatever is played on it.
//   use <device>    make it the default output
//   level <device>  listen for 1.3 s, print the peak in dBFS (-200 = silence)
import CoreAudio
import Foundation

func address(_ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

func devices() -> [(AudioObjectID, String)] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var list = address(kAudioHardwarePropertyDevices)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(system, &list, 0, nil, &size) == noErr else { return [] }
    var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard AudioObjectGetPropertyData(system, &list, 0, nil, &size, &ids) == noErr else { return [] }
    return ids.map { id in
        var name = address(kAudioObjectPropertyName)
        var text: Unmanaged<CFString>?
        var bytes = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let read = AudioObjectGetPropertyData(id, &name, 0, nil, &bytes, &text)
        return (id, read == noErr ? (text?.takeRetainedValue() as String? ?? "") : "")
    }
}

guard CommandLine.arguments.count == 3 else { fail("usage: use|level <device>") }
let wanted = CommandLine.arguments[2]
guard var device = devices().first(where: { $0.1 == wanted })?.0 else {
    fail("no device \(wanted), only: \(devices().map(\.1))")
}

switch CommandLine.arguments[1] {
case "use":
    for selector in [kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDefaultSystemOutputDevice] {
        var target = address(selector)
        let set = AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &target, 0, nil, UInt32(MemoryLayout<AudioObjectID>.size), &device)
        guard set == noErr else { fail("the output did not change: \(set)") }
    }
case "level":
    var peak: Float = 0
    var frames = 0
    var proc: AudioDeviceIOProcID?
    let made = AudioDeviceCreateIOProcIDWithBlock(&proc, device, nil) { _, input, _, _, _ in
        for buffer in UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: input)) {
            guard let data = buffer.mData else { continue }
            let samples = UnsafeBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: Int(buffer.mDataByteSize) / 4)
            frames += samples.count
            for sample in samples { peak = max(peak, abs(sample)) }
        }
    }
    guard made == noErr, AudioDeviceStart(device, proc) == noErr else { fail("cannot listen: \(made)") }
    Thread.sleep(forTimeInterval: 1.3)
    AudioDeviceStop(device, proc)
    guard frames > 0 else { fail("nothing was recorded, not even silence") }
    print(peak > 0 ? 20 * log10(peak) : -200)
default:
    fail("usage: use|level <device>")
}

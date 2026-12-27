// What the administrator service does with one connection (CHAT-RUN-06): who is
// calling, what they ask for and what the window shows. No window and no root
// here: `topics-admin.swift` gives the flow those, the tests give it stand-ins.
//
// Wire, after the service has accepted the caller: it sends a frame C with 16
// random bytes; the caller answers with those bytes, the working directory and
// the command, each of the last two ended by a NUL. The service answers frames
// of one type byte, a 4 byte big endian length and the data: A approved, R
// refused, O output, X exit code.

#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif
import Foundation

let challengeLength = 16
let cwdLimit = 4096
/// Far past what the window holds: a long command is told why, not just dropped.
let commandLimit = 16384
/// The window of macOS is narrow: characters in a row, and as many rows as stay
/// on the screen of a laptop.
let windowRowLength = 30
let windowRows = 20
/// All of the window's text: longer than this and the run is refused.
let windowLimit = windowRowLength * windowRows
let refusalLine = "The confirmation window cannot show all of this command: open it in the terminal.\n"
/// How long a caller has to send the whole request.
let requestSeconds = 5.0

func readAll(_ fd: Int32, _ count: Int, until deadline: Date? = nil) -> [UInt8]? {
    var data = [UInt8](repeating: 0, count: count)
    var got = 0
    while got < count {
        if let deadline = deadline {
            let left = deadline.timeIntervalSinceNow
            var watched = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            // One deadline for the whole request: a byte now and then buys no time.
            if left <= 0 || poll(&watched, 1, Int32(left * 1000) + 1) <= 0 { return nil }
        }
        let n = data.withUnsafeMutableBytes { read(fd, $0.baseAddress! + got, count - got) }
        if n <= 0 { return nil }
        got += n
    }
    return data
}

func writeAll(_ fd: Int32, _ data: [UInt8]) -> Bool {
    var sent = 0
    while sent < data.count {
        let n = data.withUnsafeBytes { write(fd, $0.baseAddress! + sent, data.count - sent) }
        if n <= 0 { return false }
        sent += n
    }
    return true
}

@discardableResult
func send(_ fd: Int32, _ type: Character, _ data: [UInt8] = []) -> Bool {
    let n = UInt32(data.count)
    let header: [UInt8] = [type.asciiValue!, UInt8(n >> 24 & 255), UInt8(n >> 16 & 255), UInt8(n >> 8 & 255), UInt8(n & 255)]
    return writeAll(fd, header + data)
}

func readText(_ fd: Int32, limit: Int, until deadline: Date) -> String? {
    var bytes: [UInt8] = []
    while let next = readAll(fd, 1, until: deadline) {
        if next[0] == 0 { return String(bytes: bytes, encoding: .utf8) }
        bytes.append(next[0])
        if bytes.count > limit { return nil }
    }
    return nil
}

/// Printable ASCII and newlines only: anything else may be invisible, or wider
/// than it counts and push the end of the command off the window.
func isShowable(_ text: String) -> Bool {
    text.unicodeScalars.allSatisfy { $0 == "\n" || (0x20...0x7e).contains($0.value) }
}

/// The command comes first; the folder can never push it out of sight.
func windowText(command: String, cwd: String) -> String {
    "run as administrator:\n\(command)\n\nin folder \(cwd)"
}

/// Rows one line takes in the window: a word that fits a row moves down whole,
/// and the widest letters of the window's font take the room of two.
func rowsTaken(_ line: Substring) -> Int {
    var rows = 1
    var used = 0
    var word = 0
    for c in line {
        let width = "MWmw@%".contains(c) ? 2 : 1
        let breaks = c == " "
        word = breaks ? 0 : word + width
        used += width
        if used > windowRowLength {
            rows += 1
            used = breaks || word > windowRowLength ? width : word
        }
    }
    return rows
}

/// Would the window show all of it?
func fitsWindow(_ text: String) -> Bool {
    let rows = text.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { $0 + rowsTaken($1) }
    return text.count <= windowLimit && rows <= windowRows
}

/// What the command runs with: the system's folders only (nothing the user can
/// write is searched) and the home of the person at the Mac, read from their
/// uid, so that `~` is theirs as it is under `sudo`. `nil`: no such home, and
/// nothing runs rather than act on another folder.
func commandEnvironment(uid: uid_t) -> [String]? {
    guard let person = getpwuid(uid), let home = person.pointee.pw_dir else { return nil }
    return ["PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=\(String(cString: home))"]
}

/// Opens `window`, hands it the text and waits for the person. The pipe stays
/// open meanwhile: closing it takes the question off the screen, which happens
/// as soon as the server hangs up on `client` (a Stop, a restart).
func windowApproves(_ window: Process, shown: String, client: Int32) -> Bool {
    let input = Pipe()
    window.standardInput = input
    do { try window.run() } catch { return false }
    try? input.fileHandleForWriting.write(contentsOf: Data(shown.utf8) + [0])
    var withdrawn: Date?
    while window.isRunning {
        if let since = withdrawn {
            // A window that does not listen is ended.
            if since.timeIntervalSinceNow < -2 { window.terminate() }
            usleep(50_000)
            continue
        }
        // The server says nothing while it waits: readable means it is gone.
        var watched = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
        if poll(&watched, 1, 50) > 0 {
            withdrawn = Date()
            try? input.fileHandleForWriting.close()
        }
    }
    window.waitUntilExit()
    if withdrawn != nil { return false }
    try? input.fileHandleForWriting.close()
    return window.terminationReason == .exit && window.terminationStatus == 0
}

/// The window's side of that pipe: the text to show, then `withdrawn`, once, on
/// a thread of its own, when the service closes it.
func windowRequest(_ fd: Int32, withdrawn: @escaping () -> Void) -> String? {
    guard let shown = readText(fd, limit: commandLimit, until: Date(timeIntervalSinceNow: requestSeconds)) else { return nil }
    Thread.detachNewThread {
        _ = readAll(fd, 1)
        withdrawn()
    }
    return shown
}

struct Request {
    let command: String
    let cwd: String
}

/// Serves one connection up to the person's answer. `identify` names the process
/// at the other end when it is the Topics server, `nil` for anybody else, who
/// gets nothing: no byte and no window. `approve` shows the window.
/// Returns the request to run, or `nil`.
func approvedRequest(_ client: Int32, identify: (Int32) -> String?, approve: (String) -> Bool) -> Request? {
    guard let caller = identify(client) else { return nil }
    var random = SystemRandomNumberGenerator()
    let challenge = (0..<challengeLength).map { _ in UInt8.random(in: 0...255, using: &random) }
    guard send(client, "C", challenge) else { return nil }
    let deadline = Date(timeIntervalSinceNow: requestSeconds)
    // Asked again once the challenge came back: whoever wrote it in advance and
    // then became the server, or passed the socket on, is not the same caller.
    guard readAll(client, challengeLength, until: deadline) == challenge, identify(client) == caller,
          let cwd = readText(client, limit: cwdLimit, until: deadline),
          let command = readText(client, limit: commandLimit, until: deadline)
    else { return nil }
    guard !command.isEmpty else {
        send(client, "R")
        return nil
    }
    let shown = windowText(command: command, cwd: cwd)
    guard isShowable(command), isShowable(cwd), !cwd.contains("\n"), fitsWindow(shown) else {
        send(client, "O", Array(refusalLine.utf8))
        send(client, "R")
        return nil
    }
    guard approve(shown) else {
        send(client, "R")
        return nil
    }
    // The server that asked has gone: its confirmation is worth nothing.
    var gone = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
    if poll(&gone, 1, 0) != 0 || !send(client, "A") { return nil }
    return Request(command: command, cwd: cwd)
}

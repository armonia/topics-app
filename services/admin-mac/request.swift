// What the administrator service does with one connection (CHAT-RUN-06): who is
// calling, what they ask for and what the window shows. No window and no root
// here: `topics-admin.swift` gives the flow those, the tests give it stand-ins.
//
// Wire, after the service has accepted the caller: it sends a frame C with 16
// random bytes; the caller answers with those bytes, who is to be asked
// (`window` or `phone`), the working directory and the command, each of the last
// three ended by a NUL. The service answers frames of one type byte, a 4 byte
// big endian length and the data: A approved, R refused, O output, X exit code.
//
// For a phone there is no window: the service sends N with 16 random bytes and
// waits for the credential id, the authenticator data, the client data and the
// signature of a passkey, each ended by a NUL. It verifies them itself
// (`passkey.swift`), for this one request only.

#if canImport(Darwin)
import Darwin
/// `FIONREAD`, a macro Swift does not import here: `_IOR('f', 127, int)`.
private let bytesWaiting: UInt = 0x4004_667f
#else
import Glibc
private let bytesWaiting = UInt(FIONREAD)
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
/// Rows that are surely on screen: an estimate, not measured. A longer text is
/// opened by a notice to read the whole command in Topics first.
let windowSeenRows = 8
/// All of the window's text: longer than this and the run is refused.
let windowLimit = windowRowLength * windowRows
let refusalLine = "The confirmation window cannot show all of this command: open it in the terminal.\n"
/// How long a caller has to send the whole request.
let requestSeconds = 5.0
/// How long a phone has to sign.
let phoneSeconds = 60.0
let assertionFieldLimit = 4096
let lateLine = "Not confirmed within 60 seconds: nothing ran.\n"
let unsignedLine = "The signature does not confirm this command: nothing ran.\n"
let phoneOffLine = "Confirming from a phone is off on this Mac: nothing ran.\n"

/// A moment on the monotonic clock: setting the wall clock back buys no time.
/// On macOS it keeps counting while the Mac sleeps.
struct Deadline {
    private let end: Double
    init(in seconds: Double) { end = Deadline.now() + seconds }
    var left: Double { end - Deadline.now() }
    private static func now() -> Double {
        var time = timespec()
        clock_gettime(CLOCK_MONOTONIC, &time)
        return Double(time.tv_sec) + Double(time.tv_nsec) / 1e9
    }
}

func readAll(_ fd: Int32, _ count: Int, until deadline: Deadline? = nil) -> [UInt8]? {
    var data = [UInt8](repeating: 0, count: count)
    var got = 0
    while got < count {
        if let deadline = deadline {
            let left = deadline.left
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

func readText(_ fd: Int32, limit: Int, until deadline: Deadline) -> String? {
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

/// The command comes first; the folder can never push it out of sight. Past what
/// is surely seen the notice goes above it, where no cut can reach.
func windowText(command: String, cwd: String) -> String {
    let body = "\(command)\n\nin folder \(cwd)"
    let short = "run as administrator:\n\(body)"
    if windowRowsTaken(short) <= windowSeenRows { return short }
    return "run as administrator (long):\nread it all in Topics first.\n\(body)"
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

func windowRowsTaken(_ text: String) -> Int {
    text.split(separator: "\n", omittingEmptySubsequences: false).reduce(0) { $0 + rowsTaken($1) }
}

/// Would the window show all of it?
func fitsWindow(_ text: String) -> Bool {
    text.count <= windowLimit && windowRowsTaken(text) <= windowRows
}

/// What the command runs with: the system's folders only (nothing the user can
/// write is searched) and the home of the person at the Mac, read from their
/// uid, so that `~` is theirs as it is under `sudo`. `nil`: no such home, and
/// nothing runs rather than act on another folder.
func commandEnvironment(uid: uid_t) -> [String]? {
    guard let person = getpwuid(uid), let home = person.pointee.pw_dir else { return nil }
    return ["PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=\(String(cString: home))"]
}

/// Carries what the command prints to `client`, until the command itself has
/// `ended`: what it left running in the background still holds the pipe, so the
/// end of the pipe is not waited for, or nobody else would be served until that
/// program died. `stop` ends the command when the server hangs up, never once
/// `ended` said yes: its process group may be somebody else's by then.
func relayOutput(_ output: Int32, to client: Int32, ended: () -> Bool, stop: () -> Void) {
    var buffer = [UInt8](repeating: 0, count: 4096)
    var watched = [pollfd(fd: output, events: Int16(POLLIN), revents: 0), pollfd(fd: client, events: Int16(POLLIN), revents: 0)]
    var over = false
    @discardableResult
    func carry() -> Int {
        let n = read(output, &buffer, buffer.count)
        // A closed pipe is no longer watched: the command may still be running.
        if n <= 0 {
            watched[0].fd = -1
        } else if watched[1].fd >= 0, !send(client, "O", Array(buffer[0..<n])) {
            if !over { stop() }
            watched[1].fd = -1
        }
        return n
    }
    while !over {
        let ready = poll(&watched, 2, 50)
        if ready > 0, watched[1].revents != 0 {
            stop()
            watched[1].fd = -1
        }
        if ready > 0, watched[0].revents != 0 { carry() }
        over = ended()
    }
    // What was printed before the end and is still in the pipe: all of it,
    // however slowly the caller reads.
    var printed: Int32 = 0
    _ = ioctl(output, bytesWaiting, &printed)
    while printed > 0, watched[0].fd >= 0 { printed -= Int32(carry()) }
    // What comes after is of a program left behind, which may never stop.
    let last = Deadline(in: 0.2)
    while watched[0].fd >= 0, last.left > 0, poll(&watched, 1, 0) > 0 { carry() }
}

/// Opens `window`, hands it the text and waits for the person. The pipe stays
/// open meanwhile: closing it takes the question off the screen, which happens
/// as soon as the server hangs up on `client` (a Stop, a restart).
func windowApproves(_ window: Process, shown: String, client: Int32) -> Bool {
    let input = Pipe()
    window.standardInput = input
    do { try window.run() } catch { return false }
    try? input.fileHandleForWriting.write(contentsOf: Data(shown.utf8) + [0])
    var withdrawn: Deadline?
    while window.isRunning {
        if let grace = withdrawn {
            // A window that does not listen is ended.
            if grace.left < 0 { window.terminate() }
            usleep(50_000)
            continue
        }
        // The server says nothing while it waits: readable means it is gone.
        var watched = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
        if poll(&watched, 1, 50) > 0 {
            withdrawn = Deadline(in: 2)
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
    guard let shown = readText(fd, limit: commandLimit, until: Deadline(in: requestSeconds)) else { return nil }
    Thread.detachNewThread {
        _ = readAll(fd, 1)
        withdrawn()
    }
    return shown
}

/// Whether a phone may confirm at all, the passkeys that may, and how long one
/// is waited for. Off unless said.
struct PhoneRules {
    var on: () -> Bool = { false }
    var passkeys: () -> [Passkey] = { [] }
    var seconds = phoneSeconds
}

/// Asks the caller for a signature of this command and verifies it. The nonce
/// lives in this call alone, so a signature counts once and for nothing else.
private func phoneApproves(_ client: Int32, cwd: String, command: String, rules: PhoneRules) -> Bool {
    guard rules.on() else {
        send(client, "O", Array(phoneOffLine.utf8))
        return false
    }
    var random = SystemRandomNumberGenerator()
    let nonce = (0..<challengeLength).map { _ in UInt8.random(in: 0...255, using: &random) }
    let deadline = Deadline(in: rules.seconds)
    guard send(client, "N", nonce) else { return false }
    var fields: [String] = []
    while fields.count < 4 {
        guard let field = readText(client, limit: assertionFieldLimit, until: deadline) else {
            // Late, or the server hung up: then nobody reads this.
            send(client, "O", Array(lateLine.utf8))
            return false
        }
        fields.append(field)
    }
    let assertion = Assertion(credentialId: fields[0], authenticatorData: fields[1], clientData: fields[2], signature: fields[3])
    guard deadline.left > 0,
          assertionIsSigned(assertion, by: rules.passkeys(), challenge: adminChallenge(nonce: nonce, cwd: cwd, command: command))
    else {
        send(client, "O", Array(unsignedLine.utf8))
        return false
    }
    return true
}

struct Request {
    let command: String
    let cwd: String
}

/// Serves one connection up to the person's answer. `identify` names the process
/// at the other end when it is the Topics server, `nil` for anybody else, who
/// gets nothing: no byte and no window. `approve` shows the window, `rules` say
/// which passkeys may confirm from a phone instead.
/// Returns the request to run, or `nil`.
func approvedRequest(_ client: Int32, identify: (Int32) -> String?, approve: (String) -> Bool, rules: PhoneRules = PhoneRules()) -> Request? {
    guard let caller = identify(client) else { return nil }
    var random = SystemRandomNumberGenerator()
    let challenge = (0..<challengeLength).map { _ in UInt8.random(in: 0...255, using: &random) }
    guard send(client, "C", challenge) else { return nil }
    let deadline = Deadline(in: requestSeconds)
    // Asked again once the challenge came back: whoever wrote it in advance and
    // then became the server, or passed the socket on, is not the same caller.
    guard readAll(client, challengeLength, until: deadline) == challenge, identify(client) == caller,
          let asked = readText(client, limit: 16, until: deadline), asked == "window" || asked == "phone",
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
    guard asked == "phone" ? phoneApproves(client, cwd: cwd, command: command, rules: rules) : approve(shown) else {
        send(client, "R")
        return nil
    }
    // The server that asked has gone: its confirmation is worth nothing.
    var gone = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
    if poll(&gone, 1, 0) != 0 || !send(client, "A") { return nil }
    return Request(command: command, cwd: cwd)
}

// The Mac side of "Run with administrator rights" (CHAT-RUN-06).
//
//   topics-admin serve     root LaunchDaemon: shows the command, asks Touch ID,
//                          runs that command as root
//   topics-admin confirm   the window, started by the daemon in the person's session
//   topics-admin run --approved-mark <file> -- <command>
//                          what the Topics server starts in place of the command
//
// The daemon decides and runs, both as root: nothing the user (or an agent that
// runs as the user) can rewrite stands between the window and the command. What
// is shown is what runs, one confirmation per run. Any process of the logged in
// user can ASK for a window; only the person can confirm it.
//
// Wire: the client sends the working directory and the command, each ended by a
// NUL byte. The daemon answers frames of one type byte, a 4 byte big endian
// length and the data: A approved, R refused, O output, X exit code.

import Foundation
import LocalAuthentication

let socketPath = "/var/run/topics-admin.sock"
let refusedExit: Int32 = 77
/// Longer than this is refused: the window has to show all of it.
let commandLimit = 1000
let confirmSeconds = 60.0

func readAll(_ fd: Int32, _ count: Int) -> [UInt8]? {
    var data = [UInt8](repeating: 0, count: count)
    var got = 0
    while got < count {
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

func readText(_ fd: Int32, limit: Int) -> String? {
    var bytes: [UInt8] = []
    while let next = readAll(fd, 1) {
        if next[0] == 0 { return String(bytes: bytes, encoding: .utf8) }
        bytes.append(next[0])
        if bytes.count > limit { return nil }
    }
    return nil
}

/// Nothing invisible: what the window shows has to be what the shell reads.
func isPlain(_ text: String) -> Bool {
    text.unicodeScalars.allSatisfy { s in
        if s == "\n" || s == "\t" { return true }
        switch s.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator, .privateUse, .unassigned, .surrogate: return false
        default: return true
        }
    }
}

func address() -> sockaddr_un {
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: socketPath.utf8) }
    return addr
}

func withAddress<T>(_ body: (UnsafePointer<sockaddr>, socklen_t) -> T) -> T {
    var addr = address()
    return withUnsafePointer(to: &addr) { p in
        p.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
}

// MARK: - confirm

/// The text on standard input is shown; exit 0 only when the person confirms.
/// `.deviceOwnerAuthentication` is Touch ID, or macOS's own password window.
func confirm() -> Never {
    let shown = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    let done = DispatchSemaphore(value: 0)
    var approved = false
    let context = LAContext()
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: shown) { ok, _ in
        approved = ok
        done.signal()
    }
    if done.wait(timeout: .now() + confirmSeconds) == .timedOut { context.invalidate() }
    exit(approved ? 0 : 1)
}

// MARK: - serve

func personApproves(command: String, cwd: String, uid: uid_t) -> Bool {
    let window = Process()
    window.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    window.arguments = ["asuser", String(uid), CommandLine.arguments[0], "confirm"]
    let input = Pipe()
    window.standardInput = input
    do { try window.run() } catch { return false }
    input.fileHandleForWriting.write(Data("run as administrator, in \(cwd):\n\(command)".utf8))
    try? input.fileHandleForWriting.close()
    window.waitUntilExit()
    return window.terminationReason == .exit && window.terminationStatus == 0
}

func handle(_ client: Int32) {
    var uid: uid_t = 0
    var gid: gid_t = 0
    var console = stat()
    // Only the person sitting at the Mac, never another account.
    guard getpeereid(client, &uid, &gid) == 0, stat("/dev/console", &console) == 0, uid == console.st_uid, uid != 0,
          let cwd = readText(client, limit: 4096), let command = readText(client, limit: commandLimit * 4),
          !command.isEmpty, command.count <= commandLimit, isPlain(command), isPlain(cwd), !cwd.contains("\n"),
          personApproves(command: command, cwd: cwd, uid: uid)
    else {
        send(client, "R")
        return
    }
    // The client that asked has gone: its confirmation is worth nothing.
    var gone = pollfd(fd: client, events: Int16(POLLIN), revents: 0)
    if poll(&gone, 1, 0) != 0 || !send(client, "A") { return }

    var pipeEnds: [Int32] = [0, 0]
    guard pipe(&pipeEnds) == 0 else { return }
    var actions: posix_spawn_file_actions_t?
    posix_spawn_file_actions_init(&actions)
    posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0)
    posix_spawn_file_actions_adddup2(&actions, pipeEnds[1], 1)
    posix_spawn_file_actions_adddup2(&actions, pipeEnds[1], 2)
    posix_spawn_file_actions_addclose(&actions, pipeEnds[0])
    posix_spawn_file_actions_addclose(&actions, client)
    posix_spawn_file_actions_addchdir_np(&actions, cwd)
    var attributes: posix_spawnattr_t?
    posix_spawnattr_init(&attributes)
    // A group of its own, so a Stop ends everything it started.
    posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP))
    posix_spawnattr_setpgroup(&attributes, 0)
    // The system's folders only: nothing the user can write is searched.
    let environment = ["PATH=/usr/bin:/bin:/usr/sbin:/sbin", "HOME=/var/root"]
    let argv = ["/bin/sh", "-c", command].map { strdup($0) } + [nil]
    let envp = environment.map { strdup($0) } + [nil]
    var child: pid_t = 0
    let started = posix_spawn(&child, "/bin/sh", &actions, &attributes, argv, envp) == 0
    close(pipeEnds[1])
    var buffer = [UInt8](repeating: 0, count: 4096)
    var status: Int32 = 0
    if started {
        var watched = [pollfd(fd: pipeEnds[0], events: Int16(POLLIN), revents: 0), pollfd(fd: client, events: Int16(POLLIN), revents: 0)]
        while poll(&watched, 2, -1) > 0 {
            if watched[1].revents != 0 {
                kill(-child, SIGKILL)
                break
            }
            let n = read(pipeEnds[0], &buffer, buffer.count)
            if n <= 0 || !send(client, "O", Array(buffer[0..<n])) { break }
        }
        waitpid(child, &status, 0)
    }
    close(pipeEnds[0])
    let code = !started ? 126 : (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
    send(client, "X", Array(String(code).utf8))
}

func serve() -> Never {
    signal(SIGPIPE, SIG_IGN)
    unlink(socketPath)
    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    guard listener >= 0, withAddress({ bind(listener, $0, $1) }) == 0, chmod(socketPath, 0o666) == 0, listen(listener, 4) == 0 else {
        exit(1)
    }
    // One at a time: a second request waits, and never shares a confirmation.
    while true {
        let client = accept(listener, nil, nil)
        if client < 0 { continue }
        handle(client)
        close(client)
    }
}

// MARK: - run

func run(mark: String, command: String) -> Never {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0, withAddress({ connect(fd, $0, $1) }) == 0,
          writeAll(fd, Array(FileManager.default.currentDirectoryPath.utf8) + [0] + Array(command.utf8) + [0])
    else {
        fputs("the administrator service does not answer\n", stderr)
        exit(refusedExit)
    }
    while let header = readAll(fd, 5) {
        let length = header[1...4].reduce(0) { $0 << 8 | Int($1) }
        guard length <= 1 << 16, let data = length == 0 ? [] : readAll(fd, length) else { break }
        switch Character(UnicodeScalar(header[0])) {
        case "A": FileManager.default.createFile(atPath: mark, contents: nil)
        case "R": exit(refusedExit)
        case "O": _ = writeAll(1, data)
        case "X": exit(Int32(String(decoding: data, as: UTF8.self)) ?? 1)
        default: break
        }
    }
    exit(1)
}

let arguments = CommandLine.arguments
switch arguments.dropFirst().first {
case "serve": serve()
case "confirm": confirm()
case "run" where arguments.count == 6 && arguments[2] == "--approved-mark" && arguments[4] == "--":
    run(mark: arguments[3], command: arguments[5])
default:
    fputs("usage: topics-admin serve | confirm | run --approved-mark <file> -- <command>\n", stderr)
    exit(2)
}

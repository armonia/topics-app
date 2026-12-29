// The Mac side of "Run with administrator rights" (CHAT-RUN-06).
//
//   topics-admin serve     root LaunchDaemon: shows the command, asks Touch ID,
//                          runs that command as root
//   topics-admin confirm   the window, started by the daemon in the person's session
//
// The daemon decides and runs, both as root: nothing the user (or an agent that
// runs as the user) can rewrite stands between the window and the command. What
// is shown is what runs, one confirmation per run. Only the Topics server can
// ask for a window: its code signature is the one `install.sh` wrote down.
// From a phone there is no window: the signature of a registered passkey over
// that command takes its place, and it is verified here.
//
// The connection and its wire are in `request.swift`, the check of who calls in
// `caller.swift`, the passkeys in `passkey.swift`.

import Foundation
import LocalAuthentication

let socketPath = "/var/run/topics-admin.sock"
let confirmSeconds = 60.0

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
/// Only the daemon, which is root, opens it: the person's processes cannot.
func confirm() -> Never {
    if getuid() != 0 { exit(1) }
    let context = LAContext()
    guard let shown = windowRequest(STDIN_FILENO, withdrawn: {
        context.invalidate()
        exit(1)
    }) else { exit(1) }
    let done = DispatchSemaphore(value: 0)
    var approved = false
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: shown) { ok, _ in
        approved = ok
        done.signal()
    }
    if done.wait(timeout: .now() + confirmSeconds) == .timedOut { context.invalidate() }
    exit(approved ? 0 : 1)
}

// MARK: - serve

func personApproves(shown: String, uid: uid_t, client: Int32) -> Bool {
    let window = Process()
    window.executableURL = URL(fileURLWithPath: "/bin/launchctl")
    window.arguments = ["asuser", String(uid), CommandLine.arguments[0], "confirm"]
    return windowApproves(window, shown: shown, client: client)
}

func handle(_ client: Int32, requirement: String) {
    var uid: uid_t = 0
    var gid: gid_t = 0
    var console = stat()
    // Only the person sitting at the Mac, never another account.
    guard getpeereid(client, &uid, &gid) == 0, stat("/dev/console", &console) == 0, uid == console.st_uid, uid != 0,
          let request = approvedRequest(
              client,
              identify: { callerIdentity($0, requirement: requirement) },
              approve: { personApproves(shown: $0, uid: uid, client: client) },
              rules: PhoneRules(
                  on: { phoneIsOn(phoneSwitchFile, owner: 0) },
                  passkeys: { readPasskeys(passkeysFile, owner: 0) }))
    else { return }
    let (command, cwd) = (request.command, request.cwd)

    guard let environment = commandEnvironment(uid: uid) else {
        send(client, "X", Array("126".utf8))
        return
    }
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
    // The words typed first: in one expression with `+ [nil]` Swift cannot type them.
    let words: [String] = ["/bin/sh", "-c", command]
    let argv = words.map { strdup($0) } + [nil]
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
    // Written by `install.sh` beside the program, root's like it. Without it
    // nobody can be told from the server, so nobody is served.
    guard let file = Bundle.main.url(forResource: "server", withExtension: "requirement"),
          let requirement = try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
          !requirement.isEmpty
    else {
        fputs("no server.requirement: run install.sh again\n", stderr)
        exit(1)
    }
    unlink(socketPath)
    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    guard listener >= 0, withAddress({ bind(listener, $0, $1) }) == 0, chmod(socketPath, 0o666) == 0, listen(listener, 4) == 0 else {
        exit(1)
    }
    // One at a time: a second request waits, and never shares a confirmation.
    while true {
        let client = accept(listener, nil, nil)
        if client < 0 { continue }
        handle(client, requirement: requirement)
        close(client)
    }
}

@main
enum TopicsAdmin {
    static func main() {
        switch CommandLine.arguments.dropFirst().first {
        case "serve": serve()
        case "confirm": confirm()
        default:
            fputs("usage: topics-admin serve | confirm\n", stderr)
            exit(2)
        }
    }
}

// The test bench of the administrator service (`server-rs/tests/admin_mac_service.rs`):
// the real flow of `request.swift` and the real check of `caller.swift`, with a
// stand-in for the window and nothing run as root. Never installed. A command
// that starts with `sh:` is really run, by the test's own user.
//
//   bench serve <socket> <requirement | any> <window log> <passkeys file> <seconds>
//   bench call  <socket> <cwd> <command>     speaks as the server would
//   bench window <window log>                the stand-in window of `serve`
//   bench environment <uid>                  what a command of that person runs with

#if canImport(Darwin)
import Darwin
private let streamSocket = SOCK_STREAM
#else
import Glibc
private let streamSocket = Int32(SOCK_STREAM.rawValue)
#endif
import Foundation

private func open(_ path: String, serving: Bool) -> Int32 {
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutableBytes(of: &addr.sun_path) { $0.copyBytes(from: path.utf8) }
    let fd = socket(AF_UNIX, streamSocket, 0)
    let done = withUnsafePointer(to: &addr) { p in
        p.withMemoryRebound(to: sockaddr.self, capacity: 1) { address -> Int32 in
            let length = socklen_t(MemoryLayout<sockaddr_un>.size)
            return serving ? bind(fd, address, length) : connect(fd, address, length)
        }
    }
    if done != 0 || (serving && listen(fd, 16) != 0) { exit(1) }
    return fd
}

private func serve(socket path: String, requirement: String, log: String, rules: PhoneRules) -> Never {
    signal(SIGPIPE, SIG_IGN)
    let listener = open(path, serving: true)
    while true {
        let client = accept(listener, nil, nil)
        if client < 0 { continue }
        let request = approvedRequest(
            client,
            identify: { requirement == "any" ? "any" : callerIdentity($0, requirement: requirement) },
            approve: { shown in
                let window = Process()
                window.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
                window.arguments = ["window", log]
                return windowApproves(window, shown: shown, client: client)
            },
            rules: rules)
        if let request = request {
            if request.command.hasPrefix("sh:") {
                run(String(request.command.dropFirst(3)), for: client)
            } else {
                send(client, "O", Array("ran:\(request.command)".utf8))
                send(client, "X", Array("0".utf8))
            }
        }
        close(client)
    }
}

/// The service's own relay, on a command of the test's user. Started and waited
/// for as `topics-admin.swift` does, not with `Process`: on Linux that takes a
/// command for alive until every program it left behind has died, because each
/// of them inherits the socket whose end it waits for.
private func run(_ command: String, for client: Int32) {
    var pipeEnds: [Int32] = [0, 0]
    guard pipe(&pipeEnds) == 0 else { exit(1) }
    // What the command leaves running holds neither the listener, nor the
    // caller, nor a second end of the pipe.
    for fd in Int32(3)..<256 { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }
    #if canImport(Darwin)
    var actions: posix_spawn_file_actions_t?
    #else
    var actions = posix_spawn_file_actions_t()
    #endif
    posix_spawn_file_actions_init(&actions)
    posix_spawn_file_actions_adddup2(&actions, pipeEnds[1], 1)
    posix_spawn_file_actions_adddup2(&actions, pipeEnds[1], 2)
    let words: [String] = ["/bin/sh", "-c", command]
    let argv: [UnsafeMutablePointer<CChar>?] = words.map { strdup($0) } + [nil]
    var child: pid_t = 0
    guard posix_spawn(&child, "/bin/sh", &actions, nil, argv, environ) == 0 else { exit(1) }
    close(pipeEnds[1])
    var status: Int32 = 0
    relayOutput(
        pipeEnds[0], to: client,
        ended: { waitpid(child, &status, WNOHANG) != 0 },
        stop: { kill(child, SIGTERM) })
    close(pipeEnds[0])
    let code = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
    send(client, "X", Array(String(code).utf8))
}

private func append(_ text: String, to path: String) {
    guard let file = fopen(path, "a") else { exit(1) }
    fputs(text, file)
    fclose(file)
}

/// Writes down what it shows and confirms. A command that says `left open`
/// stands for a person who does not answer: it stays until the service takes the
/// question back, writes that down too, or gives up after 20 seconds.
private func window(log: String) -> Never {
    let gone = DispatchSemaphore(value: 0)
    guard let shown = windowRequest(0, withdrawn: { gone.signal() }) else { exit(1) }
    append(shown + "\u{1e}", to: log)
    if !shown.contains("left open") { exit(0) }
    if gone.wait(timeout: .now() + 20) == .success { append("withdrawn", to: log + ".withdrawn") }
    exit(1)
}

private func call(socket path: String, cwd: String, command: String) -> Never {
    let fd = open(path, serving: false)
    while let header = readAll(fd, 5) {
        let length = header[1...4].reduce(0) { $0 << 8 | Int($1) }
        guard let data = length == 0 ? [] : readAll(fd, length) else { break }
        let type = Character(UnicodeScalar(header[0]))
        if type == "C" {
            _ = writeAll(fd, data + Array("window\0\(cwd)\0\(command)\0".utf8))
        } else {
            print("\(type) \(String(decoding: data, as: UTF8.self))")
        }
    }
    exit(0)
}

@main
enum Bench {
    static func main() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        switch (arguments.first, arguments.count) {
        case ("serve", 6):
            // The files of the tests are the test's own, not root's; the switch
            // sits beside the passkeys, as on a Mac.
            let switchFile = ((arguments[4] as NSString).deletingLastPathComponent as NSString).appendingPathComponent("person-phone-run")
            let rules = PhoneRules(
                on: { phoneIsOn(switchFile, owner: getuid()) },
                passkeys: { readPasskeys(arguments[4], owner: getuid()) },
                seconds: Double(arguments[5]) ?? phoneSeconds)
            serve(socket: arguments[1], requirement: arguments[2], log: arguments[3], rules: rules)
        case ("window", 2): window(log: arguments[1])
        case ("environment", 2):
            for line in commandEnvironment(uid: uid_t(arguments[1]) ?? 0) ?? [] { print(line) }
        case ("call", 4): call(socket: arguments[1], cwd: arguments[2], command: arguments[3])
        default: exit(2)
        }
    }
}

// Is the process on this socket the Topics server? Asked to the kernel and to
// the code signature, never to the caller. The answer names the process, so two
// answers can be compared: `nil` is anybody else.

import Foundation
#if canImport(Darwin)
import Darwin
import Security

/// `CS_RUNTIME` of `<sys/codesign.h>`: without it the user's own processes can
/// load code into the server and speak with its voice.
private let hardenedRuntime: UInt32 = 0x10000

/// `requirement` is the designated requirement of the server `install.sh` was given.
func callerIdentity(_ fd: Int32, requirement: String) -> String? {
    var token = audit_token_t()
    var length = socklen_t(MemoryLayout<audit_token_t>.size)
    guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &length) == 0 else { return nil }
    let audit = withUnsafeBytes(of: &token) { Data($0) }
    var code: SecCode?
    var wanted: SecRequirement?
    var information: CFDictionary?
    guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributeAudit: audit] as CFDictionary, [], &code) == errSecSuccess, let peer = code,
          SecRequirementCreateWithString(requirement as CFString, [], &wanted) == errSecSuccess,
          SecCodeCheckValidity(peer, [], wanted) == errSecSuccess,
          // The dynamic information is asked of the running code itself, which
          // this call takes under the type of the file on disk.
          SecCodeCopySigningInformation(unsafeBitCast(peer, to: SecStaticCode.self), SecCSFlags(rawValue: numericCast(kSecCSDynamicInformation)), &information) == errSecSuccess,
          let status = (information as? [String: Any])?[kSecCodeInfoStatus as String] as? UInt32,
          status & hardenedRuntime != 0
    else { return nil }
    // The token holds the process id and its version: an `exec` changes it.
    return audit.map { String(format: "%02x", $0) }.joined()
}
#else
import Glibc

/// Linux has no service of this kind: this stand-in only lets the tests run the
/// same flow there, with the path of the server's program as the requirement.
private struct Credentials {
    var pid: pid_t = 0
    var uid: uid_t = 0
    var gid: gid_t = 0
}

func callerIdentity(_ fd: Int32, requirement: String) -> String? {
    var credentials = Credentials()
    var length = socklen_t(MemoryLayout<Credentials>.size)
    guard getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &credentials, &length) == 0,
          (try? FileManager.default.destinationOfSymbolicLink(atPath: "/proc/\(credentials.pid)/exe")) == requirement
    else { return nil }
    return String(credentials.pid)
}
#endif

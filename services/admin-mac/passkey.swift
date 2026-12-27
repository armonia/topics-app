// The passkeys of the person's phone and what one confirmation must sign
// (CHAT-RUN-06). The service checks the signature itself, against the root owned
// file of the registered passkeys: a server that was deceived has no way to say
// "the person confirmed".

#if canImport(Darwin)
import CryptoKit
import Darwin
#else
import Glibc
#endif
import Foundation

/// Written behind the administrator prompt when a phone is registered
/// (`native/server-system-around/src/security/passkey.rs`), one
/// `credentialId:publicKey:rpId:origin` per passkey, commas between them; the
/// origin is base64url.
let passkeysFile = "/Library/Application Support/Topics/person-passkeys"
let passkeysLimit = 1 << 16
/// Confirming from a phone is off until root writes `on` here: the page that
/// shows the command can be rewritten by the user's processes.
let phoneSwitchFile = "/Library/Application Support/Topics/person-phone-run"

struct Passkey {
    let credentialId: String
    /// DER (`SubjectPublicKeyInfo`) of a P-256 key.
    let publicKey: [UInt8]
    let rpId: String
    /// Scheme, host and port it was registered on.
    let origin: String
}

/// The four fields of a WebAuthn assertion, base64url as they travel.
struct Assertion {
    let credentialId: String
    let authenticatorData: String
    let clientData: String
    let signature: String
}

func fromBase64url(_ text: String) -> [UInt8]? {
    var standard = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    standard += String(repeating: "=", count: (4 - standard.count % 4) % 4)
    return Data(base64Encoded: standard).map { [UInt8]($0) }
}

func toBase64url(_ data: [UInt8]) -> String {
    Data(data).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}

/// A plain entry of `owner` that nobody else can write.
private func ownedAndClosed(_ path: String, directory: Bool, owner: uid_t) -> Bool {
    var found = stat()
    guard lstat(path, &found) == 0 else { return false }
    let kind = mode_t(found.st_mode) & mode_t(S_IFMT)
    return kind == mode_t(directory ? S_IFDIR : S_IFREG) && found.st_uid == owner && mode_t(found.st_mode) & 0o022 == 0
}

/// The text of a file of `owner` (root) in a folder of theirs, neither written
/// by any other user; `nil` when it cannot be trusted.
private func readClosed(_ path: String, owner: uid_t) -> String? {
    let folder = (path as NSString).deletingLastPathComponent
    guard ownedAndClosed(folder, directory: true, owner: owner), ownedAndClosed(path, directory: false, owner: owner),
          let data = FileManager.default.contents(atPath: path), data.count <= passkeysLimit,
          let text = String(data: data, encoding: .utf8)
    else { return nil }
    return text.trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Did root switch confirming from a phone on?
func phoneIsOn(_ path: String, owner: uid_t) -> Bool {
    readClosed(path, owner: owner) == "on"
}

/// The registered passkeys, or none when the file cannot be trusted. An entry
/// with no origin confirms nothing: register that phone again.
func readPasskeys(_ path: String, owner: uid_t) -> [Passkey] {
    guard let text = readClosed(path, owner: owner) else { return [] }
    return text.split(separator: ",").compactMap { entry in
        let parts = entry.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 4, let key = fromBase64url(parts[1]), !parts[2].isEmpty,
              let origin = fromBase64url(parts[3]).flatMap({ String(bytes: $0, encoding: .utf8) }), !origin.isEmpty
        else { return nil }
        return Passkey(credentialId: parts[0], publicKey: key, rpId: parts[2], origin: origin)
    }
}

/// What the phone signs: the command to the character, its folder (which holds
/// no newline) and the nonce of this one request. The server and the app build
/// the same text.
func adminChallenge(nonce: [UInt8], cwd: String, command: String) -> [UInt8] {
    let hex = nonce.map { String(format: "%02x", $0) }.joined()
    return sha256(Array("topics-admin-run\nv1\n\(hex)\n\(cwd)\n\(command)".utf8))
}

/// Did one of `passkeys` sign `challenge`, with the person present and verified,
/// on the very origin it was registered on and not inside another site's frame?
func assertionIsSigned(_ assertion: Assertion, by passkeys: [Passkey], challenge: [UInt8]) -> Bool {
    guard let entry = passkeys.first(where: { $0.credentialId == assertion.credentialId }),
          let auth = fromBase64url(assertion.authenticatorData),
          let client = fromBase64url(assertion.clientData),
          let signature = fromBase64url(assertion.signature),
          // rpIdHash (32), flags (1), signCount (4): user present and verified.
          auth.count >= 37, Array(auth[..<32]) == sha256(Array(entry.rpId.utf8)), auth[32] & 0x05 == 0x05,
          let data = (try? JSONSerialization.jsonObject(with: Data(client))) as? [String: Any],
          data["type"] as? String == "webauthn.get",
          data["challenge"] as? String == toBase64url(challenge),
          data["origin"] as? String == entry.origin,
          data["crossOrigin"] == nil || data["crossOrigin"] as? Bool == false
    else { return false }
    return es256Verifies(publicKey: entry.publicKey, message: auth + sha256(client), signature: signature)
}

#if canImport(CryptoKit)
func sha256(_ data: [UInt8]) -> [UInt8] {
    Array(SHA256.hash(data: data))
}

func es256Verifies(publicKey: [UInt8], message: [UInt8], signature: [UInt8]) -> Bool {
    guard let key = try? P256.Signing.PublicKey(derRepresentation: Data(publicKey)),
          let signed = try? P256.Signing.ECDSASignature(derRepresentation: Data(signature))
    else { return false }
    return key.isValidSignature(signed, for: Data(message))
}
#else
/// Linux has no service of this kind: these stand-ins ask `openssl`, only to let
/// the tests run the same flow there.
private func openssl(_ arguments: [String], input: [UInt8]) -> (Int32, [UInt8]) {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
    process.arguments = arguments
    let (to, from) = (Pipe(), Pipe())
    process.standardInput = to
    process.standardOutput = from
    process.standardError = FileHandle.nullDevice
    guard (try? process.run()) != nil else { return (-1, []) }
    try? to.fileHandleForWriting.write(contentsOf: Data(input))
    try? to.fileHandleForWriting.close()
    let out = from.fileHandleForReading.readDataToEndOfFile()
    process.waitUntilExit()
    return (process.terminationStatus, [UInt8](out))
}

func sha256(_ data: [UInt8]) -> [UInt8] {
    openssl(["dgst", "-sha256", "-binary"], input: data).1
}

func es256Verifies(publicKey: [UInt8], message: [UInt8], signature: [UInt8]) -> Bool {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("es256-\(UUID().uuidString)")
    guard (try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: false)) != nil else { return false }
    defer { try? FileManager.default.removeItem(at: folder) }
    let (key, signed) = (folder.appendingPathComponent("key"), folder.appendingPathComponent("signature"))
    guard (try? Data(publicKey).write(to: key)) != nil, (try? Data(signature).write(to: signed)) != nil else { return false }
    return openssl(["dgst", "-sha256", "-verify", key.path, "-keyform", "DER", "-signature", signed.path], input: message).0 == 0
}
#endif

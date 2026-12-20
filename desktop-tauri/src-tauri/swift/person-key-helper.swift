// The person's signing key in the Secure Enclave (card b08e24b5).
//
// Usage: person-key-helper <keyfile> create|public|sign
//   create  makes a P-256 key whose every signature needs Touch ID or the Mac password;
//           the key blob (useless without this Mac's Secure Enclave and the gesture) goes in <keyfile>
//   public  prints the raw public key (x then y, 64 bytes) in base64; asks for nothing
//   sign    reads the payload on stdin and prints the DER ECDSA SHA-256 signature in base64
//
// Errors go to stderr with a non-zero exit code.
import CryptoKit
import Foundation
import LocalAuthentication

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

let args = CommandLine.arguments
guard args.count == 3 else { fail("usage: person-key-helper <keyfile> create|public|sign") }
let keyURL = URL(fileURLWithPath: args[1])

func loadKey(context: LAContext? = nil) -> SecureEnclave.P256.Signing.PrivateKey {
    guard let blob = try? Data(contentsOf: keyURL) else { fail("no key file") }
    do {
        if let context = context {
            return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context)
        }
        return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob)
    } catch { fail("cannot load the key: \(error)") }
}

switch args[2] {
case "create":
    guard SecureEnclave.isAvailable else { fail("no Secure Enclave on this Mac") }
    if FileManager.default.fileExists(atPath: keyURL.path) { fail("a key already exists") }
    var error: Unmanaged<CFError>?
    guard let access = SecAccessControlCreateWithFlags(
        nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence], &error
    ) else { fail("access control: \(String(describing: error))") }
    do {
        let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        let created = FileManager.default.createFile(atPath: keyURL.path, contents: key.dataRepresentation, attributes: [.posixPermissions: 0o600])
        if !created { fail("cannot write the key file") }
        print(key.publicKey.rawRepresentation.base64EncodedString())
    } catch { fail("cannot create the key: \(error)") }
case "public":
    print(loadKey().publicKey.rawRepresentation.base64EncodedString())
case "sign":
    let context = LAContext()
    context.localizedReason = "Confirm the action in Topics"
    let payload = FileHandle.standardInput.readDataToEndOfFile()
    do {
        let signature = try loadKey(context: context).signature(for: payload)
        print(signature.derRepresentation.base64EncodedString())
    } catch { fail("signing refused: \(error)") }
default:
    fail("unknown command")
}

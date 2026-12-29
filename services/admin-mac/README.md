# Administrator rights on a Mac (CHAT-RUN-06)

A command run from the chat that names `sudo` is confirmed on the Mac: a root
service shows the exact command, asks Touch ID (or macOS's own password
window) and runs that command as root, with the `HOME` of the person at the
Mac. Topics never sees a password. With a key of the person's registered, the
Run itself takes their signature before the server calls the service.

Only the Topics server is heard: it connects itself, and the service checks its
code signature against the designated requirement `install.sh` wrote into the
root owned bundle. Anybody else gets no answer and no window. The server must be
signed with the hardened runtime, and install once:

    codesign --force --sign - --options runtime path/to/topics-server-rs
    sudo sh services/admin-mac/install.sh path/to/topics-server-rs path/to/icon.icns

An ad hoc signature names one build: after building the server anew, sign and
install again. A Developer ID signature lasts across builds.

| file | what |
| --- | --- |
| `request.swift` | one connection: caller, challenge, 5 second deadline, window text, the window's pipe, the command's environment |
| `passkey.swift` | the registered passkeys of the phone and the check of a signature |
| `caller.swift` | is the caller the server? |
| `topics-admin.swift` | the service and the window |
| `bench.swift` | the first three with a stand-in window, for `server-rs/tests/admin_mac_service.rs` |

**Not yet tried on a Mac.** `request.swift`, `passkey.swift`, `caller.swift` and the bench are compiled and
tested on Linux; the Mac branches of `caller.swift` and `passkey.swift`, and `topics-admin.swift`, have
only been parsed (the macOS job of CI compiles them). To check on a Mac:

1. it compiles, and `launchctl print system/app.topics.admin` shows it running;
2. a window started by `launchctl asuser` from a root daemon offers Touch ID;
3. the window says "Topics" with its icon;
4. a text at the limit (`windowRows`, `windowRowLength` in `request.swift`:
   estimates, not measured; try rows of wide letters too) is shown whole, and
   past `windowSeenRows` the notice to read it in Topics is on screen;
5. Cancel records the run as cancelled, Stop kills the command;
6. Stop with the window open takes it off the screen at once;
7. after `sudo sh -c 'sleep 60 & echo left'` the next `sudo id` is answered.

A run ends with the command's shell, and its output closes then. A program left
in the background is not killed, but its next write to that output fails, which
usually ends it: send its output elsewhere, `program >file 2>&1 &`.

## From a phone

Off by default. The page that shows the command can be rewritten by any program
of the user, which could then show one command and have another signed; turn it
on only if you accept that. Root alone writes the switch, and no route does:

    sudo sh -c 'd="/Library/Application Support/Topics"; mkdir -p "$d" && chown root:wheel "$d" && chmod 755 "$d" && echo on > "$d/person-phone-run" && chmod 644 "$d/person-phone-run"'
    sudo rm "/Library/Application Support/Topics/person-phone-run"   # off again

Switched on, a Run pressed away from the Mac, on an app that can sign with a
passkey registered on that very origin, opens no window. The Run itself is signed with the passkey (the
tunnel's door also listens on this computer), then the phone shows the whole command and Face ID signs
it with a number the service chose for that one request. The service verifies
the signature itself, against `/Library/Application Support/Topics/person-passkeys`
(root owned, written behind the administrator prompt when a phone is
registered, with the origin of the registration, compared whole), and takes it
once, within 60 seconds. The server only carries it. A passkey registered before
the origin was recorded confirms nothing: register the phone again.

A service installed before this does not speak this wire: run `install.sh`
again with the new server.

Still to check on a Mac and a phone: the CryptoKit branch of `passkey.swift`
(only parsed here; CI compiles it) and one real Face ID with a harmless
command, such as `sudo id`.

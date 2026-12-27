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
| `caller.swift` | is the caller the server? |
| `topics-admin.swift` | the service and the window |
| `bench.swift` | the first two with a stand-in window, for `server-rs/tests/admin_mac_service.rs` |

**Not yet tried on a Mac.** The first two files and the bench are compiled and
tested on Linux; the Mac branch of `caller.swift` and `topics-admin.swift` have
only been parsed (the macOS job of CI compiles them). To check on a Mac:

1. it compiles, and `launchctl print system/app.topics.admin` shows it running;
2. a window started by `launchctl asuser` from a root daemon offers Touch ID;
3. the window says "Topics" with its icon;
4. a text at the limit (`windowRows`, `windowRowLength` in `request.swift`:
   estimates, not measured; try rows of wide letters too) is shown whole;
5. Cancel records the run as cancelled, Stop kills the command;
6. Stop with the window open takes it off the screen at once.

Confirming from a phone with Face ID (a passkey signing the command, verified by
this service) is the second step and is not written.

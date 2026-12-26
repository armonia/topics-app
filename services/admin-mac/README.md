# Administrator rights on a Mac (CHAT-RUN-06)

A command run from the chat that names `sudo` is confirmed on the Mac: a root
service shows the exact command, asks Touch ID (or macOS's own password
window) and runs that command as root. Topics never sees a password.

Install once: `sudo sh services/admin-mac/install.sh path/to/icon.icns`.

**Not yet tried on a Mac.** The Swift file has not been compiled. To check there:

1. it compiles, and `launchctl print system/app.topics.admin` shows it running;
2. a window started by `launchctl asuser` from a root daemon offers Touch ID;
3. the window says "Topics" with its icon;
4. a command of several hundred characters is shown whole (tried only up to
   about 110; the limit is `commandLimit`);
5. Cancel records the run as cancelled, Stop kills the command.

Confirming from a phone with Face ID (a passkey signing the command, verified by
this service) is the second step and is not written.

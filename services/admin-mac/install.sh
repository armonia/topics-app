#!/bin/sh
# Builds and installs the administrator service of Topics on a Mac, once:
#
#   sudo sh services/admin-mac/install.sh path/to/topics-server-rs [path/to/topics.icns]
#
# The program lives in an app bundle owned by root, so that the window of macOS
# says "Topics" with its icon and nobody but root can replace it. It serves only
# the server given here: its designated requirement is written into the bundle.
# An ad hoc signature names one build, so install again after building anew.
set -eu
[ "$(id -u)" = 0 ] || { echo "run it with sudo" >&2; exit 1; }
server=${1:?usage: sudo sh services/admin-mac/install.sh path/to/topics-server-rs [path/to/topics.icns]}
[ -f "$server" ] || { echo "no server at $server" >&2; exit 1; }
# Without the hardened runtime any process of the user could load code into the server.
codesign -dv "$server" 2>&1 | grep -q 'flags=.*runtime' || {
  echo "sign the server with the hardened runtime first: codesign --force --sign - --options runtime $server" >&2
  exit 1
}
requirement=$(codesign -d -r- "$server" 2>/dev/null | sed -n 's/^#* *designated => //p')
[ -n "$requirement" ] || { echo "no designated requirement for $server" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
app=/Library/PrivilegedHelperTools/Topics.app
binary=$app/Contents/MacOS/topics-admin
plist=/Library/LaunchDaemons/app.topics.admin.plist

install -d -o root -g wheel -m 0755 "$app/Contents/MacOS" "$app/Contents/Resources" /usr/local/libexec
xcrun swiftc -O -parse-as-library "$here/request.swift" "$here/passkey.swift" "$here/caller.swift" "$here/topics-admin.swift" -o "$binary"
printf '%s\n' "$requirement" > "$app/Contents/Resources/server.requirement"
[ $# -gt 1 ] && install -o root -g wheel -m 0644 "$2" "$app/Contents/Resources/Topics.icns"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>app.topics.admin</string>
  <key>CFBundleName</key><string>Topics</string>
  <key>CFBundleDisplayName</key><string>Topics</string>
  <key>CFBundleExecutable</key><string>topics-admin</string>
  <key>CFBundleIconFile</key><string>Topics</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSUIElement</key><true/>
</dict></plist>
PLIST
codesign --force --sign - "$app"
chown -R root:wheel "$app"
ln -sf "$binary" /usr/local/libexec/topics-admin

cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>app.topics.admin</string>
  <key>ProgramArguments</key><array><string>$binary</string><string>serve</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
PLIST
chown root:wheel "$plist"
chmod 0644 "$plist"
launchctl bootout system "$plist" 2>/dev/null || true
launchctl bootstrap system "$plist"
echo "installed: remove it with: sudo launchctl bootout system $plist && sudo rm -rf $plist $app /usr/local/libexec/topics-admin"

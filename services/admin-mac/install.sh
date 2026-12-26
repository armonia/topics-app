#!/bin/sh
# Builds and installs the administrator service of Topics on a Mac, once:
#
#   sudo sh services/admin-mac/install.sh [path/to/topics.icns]
#
# The program lives in an app bundle owned by root, so that the window of macOS
# says "Topics" with its icon and nobody but root can replace it.
set -eu
[ "$(id -u)" = 0 ] || { echo "run it with sudo" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
app=/Library/PrivilegedHelperTools/Topics.app
binary=$app/Contents/MacOS/topics-admin
plist=/Library/LaunchDaemons/app.topics.admin.plist

install -d -o root -g wheel -m 0755 "$app/Contents/MacOS" "$app/Contents/Resources" /usr/local/libexec
xcrun swiftc -O "$here/topics-admin.swift" -o "$binary"
[ $# -gt 0 ] && install -o root -g wheel -m 0644 "$1" "$app/Contents/Resources/Topics.icns"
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

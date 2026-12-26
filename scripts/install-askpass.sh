#!/bin/sh
# Installs topics-askpass, the helper `sudo` starts when a command run from the
# chat needs the administrator password (CHAT-RUN-06, Linux). Once per machine:
#
#   sudo sh scripts/install-askpass.sh path/to/topics-askpass
#
# Owned by root and setgid to a group of its own: the kernel then keeps the
# user's other processes from replacing it, tracing it or preloading into it.
set -eu
source_file=${1:?usage: sudo sh scripts/install-askpass.sh path/to/topics-askpass}
[ "$(id -u)" = 0 ] || { echo "run it with sudo" >&2; exit 1; }
getent group topics-askpass >/dev/null || groupadd --system topics-askpass
install -d -o root -g root -m 0755 /usr/local/libexec
install -o root -g topics-askpass -m 2755 "$source_file" /usr/local/libexec/topics-askpass
echo "installed /usr/local/libexec/topics-askpass"

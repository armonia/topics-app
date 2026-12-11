#!/bin/bash
# Docker rootless per l'utente offload sul nodo (idempotente). Dal Mac:
#   scp deploy/permanent-node/install-offload-docker.sh root@<node>:/root/ && ssh root@<node> 'bash /root/install-offload-docker.sh'
# Perche' (06/12): senza Docker sul nodo la «ricaduta» sul Mac era sempre vera, e colima si riaccendeva per
# uno staging WordPress (17 GB in un'ora sul Mac). Ora il demone vive qui, raggiunto con DOCKER_HOST=ssh://devremote-node.
# - rootless: il demone gira come offload, niente root ne' gruppo docker; il docker di sistema resta spento.
# - offload.slice: il gestore utente di offload (dove gira dockerd) sta sotto la slice dei giri offload (CPU e RAM con tetto).
# - tetto disco: data-root su un file loop ext4 di OFFLOAD_DOCKER_GB (20); pieno = errore di Docker, mai disco del nodo pieno.
#   La pulizia la fa node-disk-guard (bacino docker). Gli staging piu' grossi aspettano un volume (decisione di Attilio).
set -eu
U=offload
USER_ID=$(id -u "$U")
H=$(getent passwd "$U" | cut -d: -f6)
GB=${OFFLOAD_DOCKER_GB:-20}
IMG=/srv/offload-docker.img
MOUNT_DIR=/srv/offload-docker

DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io rootlesskit uidmap slirp4netns dbus-user-session >/dev/null
VER=$(dpkg-query -W -f '${Version}' docker.io | sed 's/-.*//')
systemctl disable --now docker.service docker.socket containerd.service >/dev/null 2>&1 || true
[ -x /usr/local/bin/dockerd-rootless.sh ] || {
  curl -fsSL "https://raw.githubusercontent.com/moby/moby/docker-v$VER/contrib/dockerd-rootless.sh" -o /usr/local/bin/dockerd-rootless.sh
  chmod 755 /usr/local/bin/dockerd-rootless.sh; }

grep -q "^$U:" /etc/subuid || usermod --add-subuids 300000-365535 "$U"
grep -q "^$U:" /etc/subgid || usermod --add-subgids 300000-365535 "$U"

# tetto disco
[ -f "$IMG" ] || { fallocate -l "${GB}G" "$IMG"; mkfs.ext4 -q -m 0 "$IMG"; }
mkdir -p "$MOUNT_DIR"
grep -q " $MOUNT_DIR " /etc/fstab || echo "$IMG $MOUNT_DIR ext4 loop,nofail 0 2" >> /etc/fstab
mountpoint -q "$MOUNT_DIR" || mount "$MOUNT_DIR"
install -d -o "$U" -g "$U" "$MOUNT_DIR/data"

# gestore utente di offload sotto offload.slice (le sessioni ssh restano nei loro scope, non vengono toccate)
mkdir -p "/etc/systemd/system/user@$USER_ID.service.d"
printf '[Service]\nSlice=offload.slice\n' > "/etc/systemd/system/user@$USER_ID.service.d/slice.conf"
systemctl daemon-reload
loginctl enable-linger "$U"

# Any OTHER dockerd started as root on the node (a test stack, an agent's ad-hoc daemon) uses the systemd cgroup
# driver: its containers become docker-<id>.scope in system.slice, weight 100, and a CPUWeight on its own unit never
# reaches them (11/12: a pf-l2 test stack, ollama at 4+ cores, load 43, the governor paused the Topics runners).
# A prefix drop-in gives every such scope, present and future, the weight of offload.slice: below the CI.
mkdir -p /etc/systemd/system/docker-.scope.d
printf '[Scope]\nCPUWeight=20\n' > /etc/systemd/system/docker-.scope.d/50-below-ci.conf
systemctl daemon-reload
# `systemctl show -p Slice` dice gia' offload.slice dopo il daemon-reload: conta dove sta davvero il processo
pm=$(systemctl show "user@$USER_ID.service" -p MainPID --value)
[ "${pm:-0}" != 0 ] && grep -q '^0::/offload.slice/' "/proc/$pm/cgroup" || systemctl restart "user@$USER_ID.service"

install -d -o "$U" -g "$U" "$H/.config" "$H/.config/docker" "$H/.config/systemd" "$H/.config/systemd/user"
# cgroupfs, non systemd: col gestore utente spostato in offload.slice il driver systemd chiede a runc unita' in
# user.slice e systemd risponde «Interactive authentication required» (06/12). I container restano nel cgroup delegato
# di docker.service, quindi dentro offload.slice, e --memory/--cpus funzionano lo stesso.
printf '{"data-root":"%s/data","exec-opts":["native.cgroupdriver=cgroupfs"]}\n' "$MOUNT_DIR" > "$H/.config/docker/daemon.json"
cat > "$H/.config/systemd/user/docker.service" <<'U'
[Unit]
Description=Docker rootless di offload (data-root nel tetto /srv/offload-docker)
[Service]
Environment=PATH=/usr/local/bin:/usr/bin:/usr/sbin:/bin
ExecStart=/usr/local/bin/dockerd-rootless.sh
Restart=on-failure
TimeoutSec=60
Delegate=yes
Type=notify
NotifyAccess=all
KillMode=mixed
[Install]
WantedBy=default.target
U
chown -R "$U:$U" "$H/.config"
R="XDG_RUNTIME_DIR=/run/user/$USER_ID DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$USER_ID/bus"
runuser -u "$U" -- env $R systemctl --user daemon-reload
runuser -u "$U" -- env $R systemctl --user enable --now docker.service
# `docker -H ssh://` dal Mac chiama `docker system dial-stdio` qui, che segue il contesto corrente
runuser -u "$U" -- env $R HOME="$H" sh -c "docker context inspect rootless >/dev/null 2>&1 || docker context create rootless --docker host=unix:///run/user/$USER_ID/docker.sock >/dev/null; docker context use rootless >/dev/null"
for i in $(seq 30); do runuser -u "$U" -- env $R HOME="$H" docker info --format '{{.DockerRootDir}}' 2>/dev/null && break; sleep 1; done
echo installato

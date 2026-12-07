#!/usr/bin/env bash
# Turn a machine into a studiobox station (see station/README.md).
#
#   sudo station/install.sh --env station/local/<host>.env all
#   sudo station/install.sh --env … wifi service        # single steps
#
# Steps (all = in this order): packages node repo build icecast publish config
# service power usb journal wifi lan tether mdns desktop nextcloud health kiosk
# card.
# Not in `all`: relay (the receiving box at the desk). ROLE in the env file
# (studio | playout | recorder) picks the config template and what the
# stream, Icecast and publish steps do.
# Every step can be run again; it converges instead of piling up.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ALL_STEPS=(packages node repo build icecast publish config service power usb journal wifi lan tether mdns desktop nextcloud health kiosk card)

say() { printf '\033[1;32m[station]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[station]\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[1;31m[station]\033[0m %s\n' "$*" >&2
  exit 1
}

ENV_SRC=""
STEPS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --env)
      ENV_SRC="$2"
      shift 2
      ;;
    -h | --help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    all)
      STEPS+=("${ALL_STEPS[@]}")
      shift
      ;;
    *)
      STEPS+=("$1")
      shift
      ;;
  esac
done
[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
[ -n "$ENV_SRC" ] || die "--env <station.env> is required (copy station/station.env.example)"
[ -f "$ENV_SRC" ] || die "no such file: $ENV_SRC"
[ ${#STEPS[@]} -gt 0 ] || die "name the steps, or 'all'"
ENV_SRC="$(realpath "$ENV_SRC")"

load_env() {
  set -a
  # shellcheck disable=SC1090
  . "$ENV_SRC"
  set +a
  : "${RUN_USER:=studiobox}" "${APP_DIR:=/opt/radiobox}" "${STATE_DIR:=/var/lib/studiobox}"
  : "${REPO_URL:=https://github.com/FreieRadios/radiobox.git}" "${REPO_REF:=main}"
  : "${NODE_BIN:=/usr/bin/node}" "${TIMEZONE:=Europe/Berlin}"
  : "${STREAM_ENABLED:=yes}" "${STREAM_SERVER:=local}" "${STREAM_MOUNT:=/studiobox}" "${STREAM_FORMAT:=mp3}"
  : "${AP_ENABLED:=yes}" "${AP_SSID:=studiobox}" "${AP_BAND:=bg}" "${AP_CHANNEL:=6}" "${AP_ADDRESS:=10.42.0.1/24}"
  : "${TETHER_ENABLED:=yes}" "${TETHER_METRIC:=2000}" "${TETHER_FIREWALL:=yes}" "${TETHER_ALLOW_PORTS:=8000}"
  : "${AP_FALLBACK_IFACE:=}" "${AP_FALLBACK_BAND:=bg}" "${AP_FALLBACK_CHANNEL:=6}" "${AP_COUNTRY:=}"
  : "${HEALTH_ENABLED:=yes}" "${HEALTH_PORT:=4446}" "${KIOSK_ENABLED:=no}"
  : "${LAN_SHARE_ENABLED:=no}" "${LAN_ADDRESS:=10.43.0.1/24}"
  : "${NEXTCLOUD_ENABLED:=no}" "${NEXTCLOUD_PATH:=/}" "${NEXTCLOUD_DIR:=$STATE_DIR/nextcloud}" "${NEXTCLOUD_LABEL:=Nextcloud}"
  : "${ROLE:=studio}" "${RECORDER_INPUT:=}" "${REPEATS_ENABLED:=no}"
  : "${PUBLISH_NEXTCLOUD:=no}" "${PUBLISH_NEXTCLOUD_DIR:=Aufnahmen}" "${PUBLISH_NEXTCLOUD_FORMAT:=flac}"
  : "${PUBLISH_WELOCAL:=no}" "${WELOCAL_URL:=}" "${PUBLISH_WELOCAL_STATUS:=publish}"
  case "$ROLE" in studio | playout | recorder) ;; *) die "ROLE must be studio, playout or recorder (is: $ROLE)" ;; esac
  # Only the studio box streams to a playout box and carries the tablets' WLAN by default.
  if [ "$ROLE" != studio ]; then STREAM_ENABLED=no; fi
  NODE_DIR="$(dirname "$NODE_BIN")"
}

# Write KEY='value' back into the env file (and the installed copy).
set_env() {
  local key="$1" val="$2" f content
  for f in "$ENV_SRC" /etc/studiobox/station.env; do
    [ -f "$f" ] || continue
    content="$(K="$key" V="$val" awk 'BEGIN { k = ENVIRON["K"]; line = k "=\047" ENVIRON["V"] "\047" }
      index($0, k "=") == 1 { print line; done = 1; next } { print } END { if (!done) print line }' "$f")"
    printf '%s\n' "$content" >"$f"
  done
  export "$key=$val"
}

as_user() { runuser -u "$RUN_USER" -- env PATH="$NODE_DIR:/usr/local/bin:/usr/bin:/bin" HOME="$(getent passwd "$RUN_USER" | cut -d: -f6)" "$@"; }
rand() { tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$1" || true; }

install_env() {
  install -d -m 0755 /etc/studiobox
  local grp
  grp="$(id -gn "$RUN_USER" 2>/dev/null || echo root)"
  if [ "$ENV_SRC" != /etc/studiobox/station.env ]; then
    install -m 0640 -o root -g "$grp" "$ENV_SRC" /etc/studiobox/station.env
  fi
}

step_packages() {
  say "packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ffmpeg alsa-utils git curl ca-certificates network-manager dnsmasq-base iw rfkill avahi-daemon
  timedatectl set-timezone "$TIMEZONE" || true
  timedatectl set-ntp true || true
}

step_node() {
  if [ -x "$NODE_BIN" ] && [ "$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')" -ge 20 ]; then
    say "node: $("$NODE_BIN" -v) at $NODE_BIN"
  else
    say "node: installing nodejs from apt"
    apt-get install -y -qq nodejs npm
    NODE_BIN=/usr/bin/node
    NODE_DIR=/usr/bin
    [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] ||
      die "this distribution ships Node $(node -v); studiobox needs 20+ (use Debian 13, or set NODE_BIN)"
    set_env NODE_BIN /usr/bin/node
  fi
  if ! [ -x "$NODE_DIR/yarn" ] && ! command -v yarn >/dev/null; then
    say "yarn 1.22.22"
    npm install -g yarn@1.22.22
  fi
}

step_repo() {
  if ! id "$RUN_USER" >/dev/null 2>&1; then
    say "user $RUN_USER"
    useradd --system --create-home --home-dir "$STATE_DIR" --shell /usr/sbin/nologin "$RUN_USER"
  fi
  usermod -aG audio "$RUN_USER"
  if [ -d "$APP_DIR/.git" ]; then
    say "repo: $APP_DIR exists, left as it is (update it with git yourself)"
  else
    say "repo: clone $REPO_URL ($REPO_REF) to $APP_DIR"
    install -d -o "$RUN_USER" "$APP_DIR"
    as_user git clone --branch "$REPO_REF" "$REPO_URL" "$APP_DIR"
  fi
}

step_build() {
  if [ -n "$(as_user git -C "$APP_DIR" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
    warn "build: $APP_DIR has uncommitted changes - not building over someone's work."
    warn "       build yourself when it is in a good state: yarn workspace @freieradios/studiobox build"
    return
  fi
  say "build"
  (cd "$APP_DIR" && as_user yarn install --frozen-lockfile && as_user yarn workspace @freieradios/studiobox build)
}

# The config template: created once, then the station's settings (stream,
# roles, recordings) are patched in. Everything else in it is yours to edit.
step_config() {
  install -d -o "$RUN_USER" -m 0750 "$STATE_DIR"
  local tpl="$STATE_DIR/studiobox.template.yaml"
  if [ ! -f "$tpl" ]; then
    local preset="$APP_DIR/packages/studiobox/config/studiobox.flow8-session.example.yaml"
    [ "$ROLE" = studio ] || preset="$APP_DIR/packages/studiobox/config/studiobox.$ROLE.example.yaml"
    local from="${TEMPLATE_FROM:-$preset}"
    say "config: template from $from"
    install -o "$RUN_USER" -m 0600 "$from" "$tpl"
    warn "config: check the lines marked ADAPT in $tpl (devices, folders)"
  fi
  # config/studiobox.yaml in the package is where everybody looks first: make
  # it the template, so an edit there is the edit that counts.
  local own="$APP_DIR/packages/studiobox/config/studiobox.yaml"
  if [ ! -L "$own" ]; then
    if [ -e "$own" ]; then
      mv "$own" "$own.bak-$(date +%Y%m%d)"
      warn "config: $own moved aside (.bak-$(date +%Y%m%d)), it is a link to $tpl now"
    fi
    as_user ln -s "$tpl" "$own"
  fi
  local url=""
  if [ "$STREAM_ENABLED" = yes ]; then
    if [ "$STREAM_SERVER" = local ]; then
      [ -n "${ICECAST_SOURCE_PASSWORD:-}" ] || die "config: no ICECAST_SOURCE_PASSWORD yet - run the icecast step first"
      url="icecast://source:$(node_enc "$ICECAST_SOURCE_PASSWORD")@127.0.0.1:8000${STREAM_MOUNT}"
    else
      url="$STREAM_SERVER"
    fi
  fi
  local nc=""
  [ "$NEXTCLOUD_ENABLED" = yes ] && nc="$NEXTCLOUD_DIR"
  say "config: role $ROLE, stream ${url:+on (${STREAM_FORMAT}, mount ${STREAM_MOUNT})}${url:-off}, role tokens, recordings${nc:+, Nextcloud folder}"
  as_user env TPL="$tpl" URL="$url" FMT="$STREAM_FORMAT" REC="${RECORDINGS_DIR:-$STATE_DIR/recordings}" \
    NC_DIR="$nc" NC_LABEL="$NEXTCLOUD_LABEL" ROLE="$ROLE" REC_INPUT="$RECORDER_INPUT" REPEATS="$REPEATS_ENABLED" \
    PUB_NC="$PUBLISH_NEXTCLOUD" PUB_NC_DIR="$PUBLISH_NEXTCLOUD_DIR" PUB_NC_FORMAT="$PUBLISH_NEXTCLOUD_FORMAT" \
    NC_URL="${NEXTCLOUD_URL:-}" NC_USER="${NEXTCLOUD_USER:-}" \
    PUB_WL="$PUBLISH_WELOCAL" PUB_WL_URL="$WELOCAL_URL" PUB_WL_STATUS="$PUBLISH_WELOCAL_STATUS" \
    "$NODE_BIN" -e '
const fs = require("fs"), crypto = require("crypto"), path = require("path");
const yaml = require(require.resolve("js-yaml", { paths: [process.argv[1]] }));
const { TPL, URL, FMT, REC, NC_DIR, NC_LABEL, ROLE, REC_INPUT, REPEATS } = process.env;
const { PUB_NC, PUB_NC_DIR, PUB_NC_FORMAT, NC_URL, NC_USER, PUB_WL, PUB_WL_URL, PUB_WL_STATUS } = process.env;
const c = yaml.load(fs.readFileSync(TPL, "utf8"));
c.output = c.output || {};
c.output.harbor = URL
  ? { enabled: true, url: URL, format: FMT, contentType: FMT === "mp3" ? "audio/mpeg" : "application/ogg" }
  : { ...(c.output.harbor || {}), enabled: false };
c.output.backup = c.output.backup || { enabled: true };
if (!c.output.backup.dir || !c.output.backup.dir.startsWith("/")) c.output.backup.dir = REC;
fs.mkdirSync(c.output.backup.dir, { recursive: true });
c.meters = c.meters || { enabled: true, port: 4445 };
const r = (c.meters.roles = c.meters.roles || {});
r.enabled = true;
r.tokens = r.tokens || {};
// The programme for a box at the desk (/stream), with a pinned token so the
// URL in the config of that box survives a restart here. Only the studio
// box streams; a playout or recorder box has no programme to serve.
c.output.serve = { ...(c.output.serve || {}), enabled: ROLE === "studio" };
if (ROLE === "recorder") {
  // A line input or the stream into one file per airing: no outputs, no player.
  c.mode = "recorder";
  c.output.monitor = { ...(c.output.monitor || {}), enabled: false };
  delete c.filePlayer;
  if (REC_INPUT) {
    c.capture = { sampleRate: 48000, channels: 2, blockSize: 1024, ...(c.capture || {}), device: REC_INPUT };
    c.capture.backend = /^https?:\/\//.test(REC_INPUT) ? "stream" : c.capture.backend === "stream" ? "alsa" : c.capture.backend || "alsa";
  }
} else if (ROLE === "playout") {
  // Files, jingles and the programme repeats into the card prestart picks.
  c.mode = "playout";
  c.output.monitor = { backend: "alsa", device: "", ...(c.output.monitor || {}), enabled: true };
}
// Where closed recordings go (the secrets come from /etc/studiobox/publish.env).
if (PUB_NC === "yes" || PUB_WL === "yes") {
  const pub = (c.publish = c.publish || {});
  pub.enabled = true;
  pub.nextcloud = { ...(pub.nextcloud || {}), enabled: PUB_NC === "yes", url: NC_URL, username: NC_USER, dir: PUB_NC_DIR, format: PUB_NC_FORMAT };
  pub.welocal = { ...(pub.welocal || {}), enabled: PUB_WL === "yes", url: PUB_WL_URL, status: PUB_WL_STATUS };
}
// Guests share the WLAN: a token they can guess is a technician they become.
for (const k of ["tech", "host", "guest", "stream"])
  if (!r.tokens[k] || String(r.tokens[k]).length < 12) r.tokens[k] = crypto.randomBytes(12).toString("base64url");
// The Nextcloud folder in the file browser, unless a folder there already
// holds it. Relative paths resolve where the service starts studiobox.
if (NC_DIR) {
  const fp = (c.filePlayer = c.filePlayer || { enabled: true });
  if (!Array.isArray(fp.dirs) || !fp.dirs.length) fp.dirs = fp.dir ? [fp.dir] : [];
  delete fp.dir;
  const cwd = path.join(process.argv[1], "packages/studiobox");
  const holds = (e) => {
    const p = typeof e === "string" ? e : e && e.path;
    if (typeof p !== "string" || !p.trim()) return false;
    const rel = path.relative(path.resolve(cwd, p.trim()), NC_DIR);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  if (!fp.dirs.some(holds)) fp.dirs.push({ path: NC_DIR, label: NC_LABEL });
  fs.mkdirSync(NC_DIR, { recursive: true });
}
// The programme repeats from the recordings in the Nextcloud folder (playout box).
if (REPEATS === "yes" && c.filePlayer) {
  const fp = c.filePlayer;
  fp.repeats = { horizonHours: 36, ...(fp.repeats || {}), enabled: true, dirs: NC_DIR ? [NC_LABEL] : [] };
}
fs.writeFileSync(TPL, yaml.dump(c, { lineWidth: 120 }), { mode: 0o600 });
' "$APP_DIR"
}

node_enc() { "$NODE_BIN" -p 'encodeURIComponent(process.argv[1])' "$1"; }

step_icecast() {
  if [ "$ROLE" != studio ]; then
    say "icecast: not needed for role $ROLE"
    return
  fi
  [ "$STREAM_ENABLED" = yes ] && [ "$STREAM_SERVER" = local ] || {
    say "icecast: not needed"
    return
  }
  if command -v docker >/dev/null && [ "$(docker inspect -f '{{.State.Running}}' icecast2 2>/dev/null)" = true ]; then
    local restart
    restart="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' icecast2)"
    [ "$restart" = always ] || [ "$restart" = unless-stopped ] || docker update --restart unless-stopped icecast2 >/dev/null
    systemctl enable docker >/dev/null 2>&1 || true
    if [ -z "${ICECAST_SOURCE_PASSWORD:-}" ]; then
      local pw
      pw="$(docker exec icecast2 sh -c 'sed -n "s:.*<source-password>\(.*\)</source-password>.*:\1:p" /tmp/icecast.xml /etc/icecast.xml 2>/dev/null | head -1')"
      [ -n "$pw" ] || die "icecast: running container icecast2, but its source password could not be read"
      set_env ICECAST_SOURCE_PASSWORD "$pw"
    fi
    say "icecast: reusing the running container icecast2 (restarts with docker)"
    return
  fi
  say "icecast: apt icecast2"
  [ -n "${ICECAST_SOURCE_PASSWORD:-}" ] || set_env ICECAST_SOURCE_PASSWORD "$(rand 20)"
  local admin
  admin="$(rand 20)"
  echo "icecast2 icecast2/icecast-setup boolean false" | debconf-set-selections
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq icecast2
  local x=/etc/icecast2/icecast.xml
  sed -i -e "s:<source-password>[^<]*</source-password>:<source-password>${ICECAST_SOURCE_PASSWORD}</source-password>:" \
    -e "s:<relay-password>[^<]*</relay-password>:<relay-password>$(rand 20)</relay-password>:" \
    -e "s:<admin-password>[^<]*</admin-password>:<admin-password>${admin}</admin-password>:" "$x"
  [ -f /etc/default/icecast2 ] && sed -i 's/^ENABLE=.*/ENABLE=true/' /etc/default/icecast2
  systemctl enable icecast2 >/dev/null 2>&1 || true
  systemctl restart icecast2
  say "icecast: admin password (http://<box>:8000/admin/): $admin"
}

step_service() {
  install_env
  say "service: /etc/systemd/system/studiobox.service"
  sed -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@STATE_DIR@|$STATE_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" -e "s|@NODE_DIR@|$NODE_DIR|g" \
    "$HERE/systemd/studiobox.service.in" >/etc/systemd/system/studiobox.service
  systemctl daemon-reload
  systemctl enable studiobox.service >/dev/null
  if pgrep -u "$RUN_USER" -f 'node .*dist/index.js' >/dev/null && ! systemctl is-active -q studiobox; then
    warn "service: a studiobox started by hand is running - stop it, then: sudo systemctl start studiobox"
  elif [ ! -f "$APP_DIR/packages/studiobox/dist/index.js" ]; then
    warn "service: no build yet ($APP_DIR/packages/studiobox/dist) - build, then: sudo systemctl start studiobox"
  else
    systemctl restart studiobox
    say "service: started (journalctl -u studiobox -f)"
  fi
}

step_power() {
  say "power: never suspend, lid closed is fine"
  install -d /etc/systemd/logind.conf.d
  cat >/etc/systemd/logind.conf.d/50-studiobox.conf <<'EOF'
# studiobox station: a closed lid or an idle desktop must not stop a show.
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
HandleSuspendKey=ignore
HandleHibernateKey=ignore
IdleAction=ignore
EOF
  systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target suspend-then-hibernate.target >/dev/null
  # logind reads the file at the next boot; restarting it now can end a desktop session.
}

step_usb() {
  say "usb: no autosuspend (a sleeping USB audio interface drops out)"
  cat >/etc/udev/rules.d/90-studiobox-usb-power.rules <<'EOF'
# studiobox station: keep every USB device awake.
ACTION=="add|change", SUBSYSTEM=="usb", TEST=="power/control", ATTR{power/control}="on"
EOF
  udevadm control --reload
  udevadm trigger --subsystem-match=usb --action=change
}

step_journal() {
  say "journal: persistent, at most 1 GB"
  install -d /etc/systemd/journald.conf.d
  cat >/etc/systemd/journald.conf.d/50-studiobox.conf <<'EOF'
[Journal]
Storage=persistent
SystemMaxUse=1G
EOF
  systemctl restart systemd-journald
}

step_wifi() {
  [ "$AP_ENABLED" = yes ] || {
    say "wifi: AP off"
    return
  }
  local ifc="${AP_IFACE:-}"
  [ -n "$ifc" ] || ifc="$(nmcli -t -f DEVICE,TYPE dev | awk -F: '$2=="wifi"{print $1; exit}')"
  [ -n "$ifc" ] || die "wifi: no Wi-Fi card found"
  iw list 2>/dev/null | grep -q '^\s*\* AP$' || warn "wifi: the card does not list AP mode - this may fail"
  if [ -z "${AP_PASSPHRASE:-}" ]; then
    set_env AP_PASSPHRASE "$(rand 12)"
  fi
  install_env
  say "wifi: access point '$AP_SSID' on $ifc ($AP_BAND ch $AP_CHANNEL), box at ${AP_ADDRESS%/*}"
  rfkill unblock wifi || true
  # Without a country the kernel's world domain forbids starting an AP on 5 GHz.
  if [ -n "$AP_COUNTRY" ]; then
    say "wifi: country $AP_COUNTRY"
    echo "options cfg80211 ieee80211_regdom=$AP_COUNTRY" >/etc/modprobe.d/studiobox-wifi.conf
    iw reg set "$AP_COUNTRY" || true
  fi
  # With a fallback card neither profile joins by itself: ap-watch decides,
  # so the two never hold the same address at once.
  local auto=yes
  [ -n "$AP_FALLBACK_IFACE" ] && auto=no
  ap_profile studiobox-ap "$ifc" "$AP_BAND" "$AP_CHANNEL" "$auto"
  if [ -n "$AP_FALLBACK_IFACE" ]; then
    say "wifi: fallback on $AP_FALLBACK_IFACE ($AP_FALLBACK_BAND ch $AP_FALLBACK_CHANNEL) while $ifc is missing or fails"
    ap_profile studiobox-ap-fallback "$AP_FALLBACK_IFACE" "$AP_FALLBACK_BAND" "$AP_FALLBACK_CHANNEL" no
  else
    nmcli -t -f NAME con show | grep -qx studiobox-ap-fallback && nmcli con delete studiobox-ap-fallback >/dev/null
  fi
  # The card can only be one thing: other Wi-Fi profiles stay, but only by hand.
  local name
  while IFS=: read -r name type; do
    [ "$type" = 802-11-wireless ] && [[ "$name" != studiobox-ap* ]] || continue
    nmcli con modify "$name" connection.autoconnect no && say "wifi: '$name' no longer joins by itself"
  done < <(nmcli -t -f NAME,TYPE con show)
  if [ -n "$AP_FALLBACK_IFACE" ]; then
    sed -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@AP_IFACE@|$ifc|g" -e "s|@AP_FALLBACK_IFACE@|$AP_FALLBACK_IFACE|g" -e "s|@AP_COUNTRY@|$AP_COUNTRY|g" \
      "$HERE/systemd/studiobox-ap-watch.service.in" >/etc/systemd/system/studiobox-ap-watch.service
    systemctl daemon-reload
    systemctl enable studiobox-ap-watch.service >/dev/null
    systemctl restart studiobox-ap-watch.service
    say "wifi: studiobox-ap-watch picks the card (journalctl -u studiobox-ap-watch)"
  else
    if systemctl is-enabled studiobox-ap-watch.service >/dev/null 2>&1; then
      systemctl disable --now studiobox-ap-watch.service >/dev/null
    fi
    rm -f /etc/systemd/system/studiobox-ap-watch.service
    nmcli con up studiobox-ap >/dev/null && say "wifi: up"
  fi
}

# ap_profile <name> <iface> <band> <channel> <autoconnect>: one AP profile,
# recreated from the env file every time.
ap_profile() {
  nmcli -t -f NAME con show | grep -qx "$1" && nmcli con delete "$1" >/dev/null
  nmcli con add type wifi ifname "$2" con-name "$1" autoconnect "$5" ssid "$AP_SSID" \
    connection.autoconnect-priority 100 \
    802-11-wireless.mode ap 802-11-wireless.band "$3" 802-11-wireless.channel "$4" \
    802-11-wireless.powersave 2 \
    wifi-sec.key-mgmt wpa-psk wifi-sec.proto rsn wifi-sec.pairwise ccmp wifi-sec.group ccmp \
    wifi-sec.psk "$AP_PASSPHRASE" \
    ipv4.method shared ipv4.addresses "$AP_ADDRESS" ipv6.method disabled >/dev/null
}

step_lan() {
  [ "$LAN_SHARE_ENABLED" = yes ] || {
    say "lan: off"
    return
  }
  [ -n "${LAN_IFACE:-}" ] || die "lan: set LAN_IFACE (the port the playout box is cabled to)"
  say "lan: $LAN_IFACE hands out addresses, box at ${LAN_ADDRESS%/*}"
  nmcli -t -f NAME con show | grep -qx studiobox-lan && nmcli con delete studiobox-lan >/dev/null
  nmcli con add type ethernet ifname "$LAN_IFACE" con-name studiobox-lan autoconnect yes \
    connection.autoconnect-priority 100 \
    ipv4.method shared ipv4.addresses "$LAN_ADDRESS" ipv6.method disabled >/dev/null
  nmcli con up studiobox-lan >/dev/null 2>&1 && say "lan: up" || say "lan: waits for a cable"
}

# A phone plugged in by USB with tethering on (Android: RNDIS/NCM, iPhone:
# ipheth) is the box's way out to the internet wherever there is no cable: one
# profile for whichever phone, whatever address it shows up with. Its routes
# rank below any cable (TETHER_METRIC, a DHCP cable gets 100), so a plugged-in
# phone never takes over a LAN that is there.
TETHER_DRIVERS="rndis_host cdc_ether cdc_ncm ipheth"
TETHER_HOOK=/etc/NetworkManager/dispatcher.d/50-studiobox-tether
TETHER_NFT=/etc/studiobox/tether.nft

# Mobile data is for the stream: over the phone's port only DHCP, DNS, NTP,
# ICMP, the health page's internet check and TETHER_ALLOW_PORTS (the Icecast
# the stream goes to) leave the box, and nothing at all from the studio WLAN
# (the iPad's iCloud, updates). Everything else is refused at once, not left
# hanging. Other ports (LAN, the access point itself) are untouched. The
# dispatcher hook puts the phone's port into the set before it comes up.
tether_firewall() {
  /usr/sbin/nft destroy table inet studiobox_tether 2>/dev/null || true
  if [ "$TETHER_ENABLED" != yes ] || [ "$TETHER_FIREWALL" != yes ]; then
    rm -f "$TETHER_HOOK" "/etc/NetworkManager/dispatcher.d/pre-up.d/50-studiobox-tether" "$TETHER_NFT"
    say "tether: no firewall - everything may go out over the phone"
    return
  fi
  local ports
  ports="$(echo "$TETHER_ALLOW_PORTS" | tr -s ' ,' ',' | sed 's/^,//; s/,$//')"
  [ -n "$ports" ] || die "tether: TETHER_ALLOW_PORTS is empty (the Icecast port the stream goes to)"
  install -d -m 0755 /etc/studiobox
  sed "s|@PORTS@|$ports|g" "$HERE/systemd/tether.nft.in" >"$TETHER_NFT"
  install -m 0755 "$HERE/bin/tether-dispatch.sh" "$TETHER_HOOK"
  ln -sf "$TETHER_HOOK" /etc/NetworkManager/dispatcher.d/pre-up.d/50-studiobox-tether
  /usr/sbin/nft -f "$TETHER_NFT"
  say "tether: over the phone only the stream (TCP $ports), DNS, NTP; nothing from the studio WLAN"
}

step_tether() {
  local dev drv con
  nmcli -t -f NAME con show | grep -qx studiobox-tether && nmcli con delete studiobox-tether >/dev/null
  tether_firewall
  [ "$TETHER_ENABLED" = yes ] || {
    say "tether: off"
    return
  }
  say "tether: a USB-tethered phone is the way out when no cable is (route metric $TETHER_METRIC)"
  nmcli con add type ethernet con-name studiobox-tether match.driver "$TETHER_DRIVERS" \
    connection.autoconnect yes connection.autoconnect-priority 50 \
    ipv4.method auto ipv4.route-metric "$TETHER_METRIC" \
    ipv6.method auto ipv6.route-metric "$TETHER_METRIC" >/dev/null
  # A phone that is plugged in already got NetworkManager's "Wired connection N":
  # that one goes, ours takes the port.
  for dev in /sys/class/net/*; do
    drv="$(basename "$(readlink "$dev/device/driver" 2>/dev/null)")"
    case " $TETHER_DRIVERS " in *" $drv "*) ;; *) continue ;; esac
    dev="$(basename "$dev")"
    con="$(nmcli -g GENERAL.CONNECTION dev show "$dev" 2>/dev/null || true)"
    case "$con" in "Wired connection"*) nmcli con delete "$con" >/dev/null && say "tether: '$con' on $dev replaced" ;; esac
    nmcli con up studiobox-tether ifname "$dev" >/dev/null 2>&1 && say "tether: up on $dev" || warn "tether: $dev did not come up"
    [ -f "$TETHER_NFT" ] && /usr/sbin/nft add element inet studiobox_tether ifs "{ $dev }"
  done
}

# <host>.local answers only on the real network ports. Without this avahi also
# publishes on Docker's bridges, and the name can point at 172.x.
step_mdns() {
  local conf=/etc/avahi/avahi-daemon.conf ifcs="${MDNS_IFACES:-}" n
  [ -f "$conf" ] || die "mdns: no $conf (run the packages step)"
  if [ -z "$ifcs" ]; then
    for n in /sys/class/net/*; do
      [ -e "$n/device" ] || continue # lo, bridges, veth: no hardware behind them
      ifcs="${ifcs:+$ifcs,}$(basename "$n")"
    done
  fi
  [ -n "$ifcs" ] || die "mdns: no network port found (set MDNS_IFACES)"
  say "mdns: $(hostname).local on $ifcs"
  sed -i -E '/^\[server\]/,/^\[/{/^#?allow-interfaces=/d}' "$conf"
  sed -i -E "/^\[server\]/a allow-interfaces=$ifcs" "$conf"
  systemctl enable avahi-daemon >/dev/null 2>&1 || true
  systemctl restart avahi-daemon
}

# A desktop session's PipeWire must not hold the studio cards.
step_desktop() {
  # KDE's crash dialog aborts without a display, and its own crash is handed
  # to it again: on a box nobody logs in to graphically, an endless loop.
  if [ -f /usr/lib/systemd/user/drkonqi-coredump-launcher@.service ]; then
    say "desktop: DrKonqi only with a display (no crash loop when headless)"
    install -d /etc/systemd/user/drkonqi-coredump-launcher@.service.d
    cat >/etc/systemd/user/drkonqi-coredump-launcher@.service.d/50-studiobox-headless.conf <<'EOF'
# studiobox station: start the crash dialog only in a graphical session.
[Unit]
ConditionEnvironment=|DISPLAY
ConditionEnvironment=|WAYLAND_DISPLAY
EOF
  fi
  command -v wireplumber >/dev/null || {
    say "desktop: no WirePlumber, nothing to do"
    return
  }
  local home d
  home="$(getent passwd "$RUN_USER" | cut -d: -f6)"
  d="$home/.config/wireplumber/wireplumber.conf.d"
  say "desktop: PipeWire leaves ${PIPEWIRE_IGNORE_CARDS:-Behringer_FLOW_8 MAYA22} alone"
  as_user mkdir -p "$d"
  {
    echo "# studiobox station: these cards belong to studiobox (ALSA direct), not to the desktop."
    echo "monitor.alsa.rules = ["
    for n in ${PIPEWIRE_IGNORE_CARDS:-Behringer_FLOW_8 MAYA22}; do
      echo "  { matches = [ { device.name = \"~alsa_card.*${n}.*\" } ], actions = { update-props = { device.disabled = true } } }"
    done
    echo "]"
  } | as_user tee "$d/51-studiobox-cards.conf" >/dev/null
}

# Ask on the terminal (the script may be piped). $2=secret: no echo.
ask() {
  { : </dev/tty; } 2>/dev/null || die "$1: needed, but there is no terminal to ask on - set it in the env file"
  local a
  if [ "${2:-}" = secret ]; then
    read -rsp "$1: " a </dev/tty
    echo >/dev/tty
  else
    read -rp "$1: " a </dev/tty
  fi
  printf '%s' "$a"
}

# 0 when user $1 with app password $2 can log in at NEXTCLOUD_URL. The
# password goes to curl on stdin, never on its command line.
nextcloud_login_ok() {
  local u p
  u="$(printf '%s' "$1" | sed 's/[\\"]/\\&/g')"
  p="$(printf '%s' "$2" | sed 's/[\\"]/\\&/g')"
  printf 'user = "%s:%s"\n' "$u" "$p" |
    curl -sf -K - -o /dev/null -H 'OCS-APIRequest: true' "$NEXTCLOUD_URL/ocs/v2.php/cloud/user?format=json"
}

# A Nextcloud folder kept on the box (music, jingles, pre-produced shows):
# rclone under a system timer, no desktop client, no login needed. One-way:
# the server's folder wins, files that are only here are deleted - record
# elsewhere (RECORDINGS_DIR), never into this folder. Not nextcloudcmd: a
# server may refuse older desktop clients (Nextcloud 33 can demand >= 4.0.1,
# Debian 13 has 3.16), but never plain WebDAV.
step_nextcloud() {
  [ "$NEXTCLOUD_ENABLED" = yes ] || {
    say "nextcloud: off"
    return
  }
  command -v rclone >/dev/null || {
    say "nextcloud: apt rclone"
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rclone
  }
  [ -n "${NEXTCLOUD_URL:-}" ] || set_env NEXTCLOUD_URL "$(ask 'Nextcloud address (https://…)')"
  set_env NEXTCLOUD_URL "${NEXTCLOUD_URL%/}"
  [[ "$NEXTCLOUD_URL" == https://* ]] || die "nextcloud: NEXTCLOUD_URL must start with https://"
  [ -n "${NEXTCLOUD_USER:-}" ] || set_env NEXTCLOUD_USER "$(ask 'Nextcloud user')"
  [ -n "$NEXTCLOUD_USER" ] || die "nextcloud: no NEXTCLOUD_USER"

  # The app password lives only in a root-only file, not in station.env.
  local cred=/etc/studiobox/nextcloud.env pw="" try
  [ -f "$cred" ] && pw="$(sed -n "s/^NC_PASSWORD='\(.*\)'$/\1/p" "$cred")"
  if [ -n "$pw" ] && grep -qxF "NC_USER='$NEXTCLOUD_USER'" "$cred" && nextcloud_login_ok "$NEXTCLOUD_USER" "$pw"; then
    say "nextcloud: login as $NEXTCLOUD_USER works, keeping it"
  else
    say "nextcloud: create an app password for $NEXTCLOUD_USER at $NEXTCLOUD_URL"
    say "           (Personal settings > Security > Devices & sessions)"
    for try in 1 2 3; do
      pw="$(ask "App password for $NEXTCLOUD_USER" secret)" || exit 1
      [[ "$pw" != *[\'[:space:]]* ]] && nextcloud_login_ok "$NEXTCLOUD_USER" "$pw" && break
      warn "nextcloud: login failed (attempt $try of 3)"
      pw=""
    done
    [ -n "$pw" ] || die "nextcloud: no working login - check address, user and app password"
    say "nextcloud: login saved to $cred (root only)"
  fi
  # Written every time, so a box set up for nextcloudcmd gets rclone's lines.
  # rclone takes the password only in its obscured form.
  install -d -m 0755 /etc/studiobox
  (
    umask 077
    printf "NC_USER='%s'\nNC_PASSWORD='%s'\nRCLONE_WEBDAV_USER='%s'\nRCLONE_WEBDAV_PASS='%s'\n" \
      "$NEXTCLOUD_USER" "$pw" "$NEXTCLOUD_USER" "$(printf '%s' "$pw" | rclone obscure -)" >"$cred"
  )
  rm -rf /etc/studiobox/nextcloud

  # Downloads land here first (see the unit); beside the folder, not in it,
  # so it is on the same disk and rclone can rename them into place.
  local incoming
  incoming="$(dirname "$NEXTCLOUD_DIR")/.$(basename "$NEXTCLOUD_DIR").incoming"
  install -d -o "$RUN_USER" -m 0755 "$NEXTCLOUD_DIR"
  install -d -o "$RUN_USER" -m 0755 "$incoming"
  say "nextcloud: $NEXTCLOUD_URL $NEXTCLOUD_PATH -> $NEXTCLOUD_DIR, every 5 minutes"
  sed -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@NEXTCLOUD_URL@|$NEXTCLOUD_URL|g" \
    -e "s|@NEXTCLOUD_USER@|$NEXTCLOUD_USER|g" -e "s|@NEXTCLOUD_PATH@|$NEXTCLOUD_PATH|g" -e "s|@NEXTCLOUD_DIR@|$NEXTCLOUD_DIR|g" \
    -e "s|@NC_INCOMING@|$incoming|g" "$HERE/systemd/nextcloud-sync.service.in" >/etc/systemd/system/nextcloud-sync.service
  install -m 0644 "$HERE/systemd/nextcloud-sync.timer" /etc/systemd/system/nextcloud-sync.timer
  systemctl daemon-reload
  systemctl enable nextcloud-sync.timer >/dev/null
  # The first sync starts now; it can take long, the timer waits for it.
  systemctl start --no-block nextcloud-sync.service
  systemctl start nextcloud-sync.timer
  say "nextcloud: first sync running (journalctl -u nextcloud-sync -f)"
}

# Where closed recordings go (WeLocal, Nextcloud): the secrets in a root-only
# file the service reads, the targets in the config template (config step).
step_publish() {
  if [ "$PUBLISH_NEXTCLOUD" != yes ] && [ "$PUBLISH_WELOCAL" != yes ]; then
    say "publish: off"
    return
  fi
  local cred=/etc/studiobox/publish.env ncpw="" token="" try
  if [ -f "$cred" ]; then
    ncpw="$(sed -n "s/^STUDIOBOX_NEXTCLOUD_PASSWORD='\(.*\)'$/\1/p" "$cred")"
    token="$(sed -n "s/^STUDIOBOX_WELOCAL_TOKEN='\(.*\)'$/\1/p" "$cred")"
  fi
  if [ "$PUBLISH_NEXTCLOUD" = yes ]; then
    [ -n "${NEXTCLOUD_URL:-}" ] || set_env NEXTCLOUD_URL "$(ask 'Nextcloud address (https://…)')"
    set_env NEXTCLOUD_URL "${NEXTCLOUD_URL%/}"
    [[ "$NEXTCLOUD_URL" == https://* ]] || die "publish: NEXTCLOUD_URL must start with https://"
    [ -n "${NEXTCLOUD_USER:-}" ] || set_env NEXTCLOUD_USER "$(ask 'Nextcloud user')"
    # The sync step's app password serves the uploads too, when it has one.
    local nc=/etc/studiobox/nextcloud.env
    if [ -z "$ncpw" ] && [ -f "$nc" ] && grep -qxF "NC_USER='$NEXTCLOUD_USER'" "$nc"; then
      ncpw="$(sed -n "s/^NC_PASSWORD='\(.*\)'$/\1/p" "$nc")"
    fi
    if [ -n "$ncpw" ] && nextcloud_login_ok "$NEXTCLOUD_USER" "$ncpw"; then
      say "publish: Nextcloud login as $NEXTCLOUD_USER works, keeping it"
    else
      say "publish: create an app password for $NEXTCLOUD_USER at $NEXTCLOUD_URL"
      for try in 1 2 3; do
        ncpw="$(ask "App password for $NEXTCLOUD_USER" secret)" || exit 1
        [[ "$ncpw" != *[\'[:space:]]* ]] && nextcloud_login_ok "$NEXTCLOUD_USER" "$ncpw" && break
        warn "publish: login failed (attempt $try of 3)"
        ncpw=""
      done
      [ -n "$ncpw" ] || die "publish: no working Nextcloud login"
    fi
  fi
  if [ "$PUBLISH_WELOCAL" = yes ]; then
    [ -n "${WELOCAL_URL:-}" ] || set_env WELOCAL_URL "$(ask 'WeLocal API address (https://…/api)')"
    [[ "$WELOCAL_URL" == http* ]] || die "publish: WELOCAL_URL must be an http(s) URL"
    [ -n "$token" ] || token="$(ask 'WeLocal API token' secret)"
    [ -n "$token" ] || die "publish: no WeLocal token"
  fi
  install -d -m 0755 /etc/studiobox
  (
    umask 077
    printf "STUDIOBOX_NEXTCLOUD_PASSWORD='%s'\nSTUDIOBOX_WELOCAL_TOKEN='%s'\n" "$ncpw" "$token" >"$cred"
  )
  say "publish: ${PUBLISH_NEXTCLOUD/yes/Nextcloud ($PUBLISH_NEXTCLOUD_DIR, $PUBLISH_NEXTCLOUD_FORMAT) }${PUBLISH_WELOCAL/yes/WeLocal }- secrets in $cred (root only)"
}

# The health page (station/bin/health.js): its own service, so it still
# speaks when studiobox doesn't.
step_health() {
  if [ "$HEALTH_ENABLED" != yes ]; then
    systemctl disable --now studiobox-health.service >/dev/null 2>&1 || true
    say "health: off"
    return
  fi
  install_env
  sed -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@STATE_DIR@|$STATE_DIR|g" \
    -e "s|@NODE_BIN@|$NODE_BIN|g" -e "s|@HEALTH_PORT@|$HEALTH_PORT|g" \
    "$HERE/systemd/studiobox-health.service.in" >/etc/systemd/system/studiobox-health.service
  # The page's "Ausschalten / Neu starten": this user may power off and reboot
  # through logind, inhibitors or other sessions notwithstanding - nothing else.
  install -d -m 0755 /etc/polkit-1/rules.d
  cat >/etc/polkit-1/rules.d/50-studiobox-power.rules <<RULES
// Written by station/install.sh (health step): the health page's power buttons.
polkit.addRule(function (action, subject) {
  if (subject.user == "$RUN_USER" &&
      /^org\\.freedesktop\\.login1\\.(power-off|reboot)(-multiple-sessions|-ignore-inhibit)?\$/.test(action.id)) {
    return polkit.Result.YES;
  }
});
RULES
  systemctl daemon-reload
  systemctl enable studiobox-health.service >/dev/null
  systemctl restart studiobox-health.service
  say "health: http://${AP_ADDRESS%/*}:$HEALTH_PORT/ (and http://localhost:$HEALTH_PORT/ on the box)"
}

# The health page full screen on the box's own display: cage (one Wayland
# app, no desktop) + Chromium on tty1. Text login moves to tty2.
step_kiosk() {
  if [ "$KIOSK_ENABLED" != yes ]; then
    if systemctl is-enabled studiobox-kiosk.service >/dev/null 2>&1; then
      systemctl disable --now studiobox-kiosk.service >/dev/null
    fi
    say "kiosk: off"
    return
  fi
  [ "$HEALTH_ENABLED" = yes ] || warn "kiosk: HEALTH_ENABLED is not yes - the screen will say so"
  say "kiosk: apt cage chromium"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends cage chromium fonts-dejavu-core
  install -d -o "$RUN_USER" -m 0700 "$STATE_DIR/kiosk"
  sed -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@STATE_DIR@|$STATE_DIR|g" \
    -e "s|@KIOSK_URL@|http://localhost:$HEALTH_PORT/|g" \
    "$HERE/systemd/studiobox-kiosk.service.in" >/etc/systemd/system/studiobox-kiosk.service
  systemctl daemon-reload
  systemctl enable studiobox-kiosk.service >/dev/null
  systemctl restart studiobox-kiosk.service
  say "kiosk: health page on the display (tty1); text login on tty2 (Ctrl+Alt+F2)"
}

step_card() {
  local out="$STATE_DIR/station-card.html"
  "$NODE_BIN" "$HERE/bin/station-card.js" /etc/studiobox/station.env >"$out"
  chown "$RUN_USER" "$out"
  say "card: $out (print it, or open it on the technician's device)"
}

step_relay() {
  install_env
  say "relay: /etc/systemd/system/stream-relay.service ($RELAY_URL -> $RELAY_DEVICE)"
  sed -e "s|@RUN_USER@|$RUN_USER|g" -e "s|@APP_DIR@|$APP_DIR|g" \
    "$HERE/systemd/stream-relay.service.in" >/etc/systemd/system/stream-relay.service
  systemctl daemon-reload
  systemctl disable --now studiobox.service >/dev/null 2>&1 || true
  systemctl enable --now stream-relay.service
}

load_env
for s in "${STEPS[@]}"; do
  declare -F "step_$s" >/dev/null || die "unknown step: $s"
  "step_$s"
done
say "done: ${STEPS[*]}"

#!/usr/bin/env bash
# Runs `bevel-mcp token capture --phone` as a background service for an iPhone on the same home network.
# Works on Linux, and in WSL with mirrored networking.
#
#   scripts/phone-capture.sh start    start waiting for the phone and print the page addresses
#   scripts/phone-capture.sh status   show progress
#   scripts/phone-capture.sh stop     stop early
#
# The proxy and the page answer only clients on the home network. With Tailscale, the page (not the
# proxy) is also published on the tailnet, so its address keeps working. The service starts again after a
# reboot, and stops for good once a token is saved or the wait is over.
set -euo pipefail

UNIT=bevel-phone-capture
UNIT_FILE=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$UNIT.service
PROXY_PORT=${BEVEL_PHONE_PROXY_PORT:-8790}
PAGE_PORT=${BEVEL_PHONE_PAGE_PORT:-8792}
TAILNET_PAGE_PORT=${BEVEL_PHONE_TAILNET_PAGE_PORT:-8791}
DAYS=${BEVEL_PHONE_DAYS:-14}
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

die() { echo "phone-capture: $*" >&2; exit 1; }

find_tailscale() {
  local windows="/mnt/c/Program Files/Tailscale/tailscale.exe"
  if command -v tailscale; then return; fi
  [ -x "$windows" ] && echo "$windows"
}

find_mitmdump() {
  local private=$HOME/.local/share/bevel-mcp/mitmproxy/bin/mitmdump
  if [ -n "${BEVEL_MITMDUMP:-}" ]; then echo "$BEVEL_MITMDUMP"
  elif [ -x "$private" ]; then echo "$private"
  else command -v mitmdump || die "mitmdump was not found. See docs/GUIDE.md."; fi
}

# The address and network this computer uses to reach the internet, such as "192.168.1.20 192.168.1.0/24".
home_network() {
  python3 - <<'PY'
import ipaddress, json, subprocess
def ip(*args): return json.loads(subprocess.run(["ip", "-j", *args], check=True, capture_output=True, text=True).stdout)
route = ip("-4", "route", "get", "1.1.1.1")[0]
for link in ip("-4", "addr", "show", "dev", route["dev"]):
    for entry in link.get("addr_info", []):
        if entry["local"] == route["prefsrc"]:
            print(route["prefsrc"], ipaddress.ip_network(f'{entry["local"]}/{entry["prefixlen"]}', strict=False))
PY
}

# Prints one fact from Tailscale's JSON output on stdin.
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s||"{}");console.log(eval(process.argv[1])??"")})' "$1"; }

published_target() {
  "$1" serve status --json | json "Object.entries(j.Web??{}).filter(([k])=>k.endsWith(':$TAILNET_PAGE_PORT')).map(([,v])=>v.Handlers?.['/']?.Proxy).join()"
}

publish() {
  local ts
  ts=$(find_tailscale) || return 0
  "$ts" serve --bg --http="$TAILNET_PAGE_PORT" "http://127.0.0.1:$PAGE_PORT" >/dev/null
}

# Removes the page from Tailscale, only if the entry is ours.
unpublish() {
  local ts
  ts=$(find_tailscale) || return 0
  if [ "$(published_target "$ts")" = "http://127.0.0.1:$PAGE_PORT" ]; then "$ts" serve --http="$TAILNET_PAGE_PORT" off; fi
}

# Service entry points: `run` waits until the deadline, and `ended` tidies up after every exit.
run() {
  local left=$((BEVEL_PHONE_UNTIL - $(date +%s)))
  if [ "$left" -le 0 ]; then echo "The wait for the phone is over."; exit 0; fi
  exec node "$ROOT/dist/index.js" token capture --phone --phone-network "$BEVEL_PHONE_NETWORK" \
    --port "$PROXY_PORT" --page-port "$PAGE_PORT" --phone-page-port "$TAILNET_PAGE_PORT" --timeout "$left"
}
ended() {
  unpublish
  if [ "${SERVICE_RESULT:-}" = success ] && [ "${EXIT_STATUS:-}" = 0 ]; then
    systemctl --user disable -q "$UNIT"
  fi
}

start() {
  local mitmdump network address ts name target
  mitmdump=$(find_mitmdump)
  [ -f "$ROOT/dist/index.js" ] || die "Run npm run build first."
  if systemctl --user is-active -q "$UNIT"; then
    echo "Already waiting for the phone."
    status
    return
  fi
  read -r address network < <(home_network) || die "This computer is not on a home network."
  if ts=$(find_tailscale); then
    target=$(published_target "$ts")
    [ -z "$target" ] || [ "$target" = "http://127.0.0.1:$PAGE_PORT" ] || die "Tailscale Serve already uses port $TAILNET_PAGE_PORT."
  fi
  mkdir -p "$(dirname "$UNIT_FILE")"
  cat >"$UNIT_FILE" <<EOF
[Unit]
Description=Waiting for a Bevel token from the iPhone
StartLimitIntervalSec=0

[Service]
Environment="PATH=$PATH"
Environment="BEVEL_MITMDUMP=$mitmdump" BEVEL_PHONE_NETWORK=$network
Environment=BEVEL_PHONE_UNTIL=$(($(date +%s) + DAYS * 86400))
Environment=BEVEL_PHONE_PROXY_PORT=$PROXY_PORT BEVEL_PHONE_PAGE_PORT=$PAGE_PORT BEVEL_PHONE_TAILNET_PAGE_PORT=$TAILNET_PAGE_PORT
ExecStartPre=-"$ROOT/scripts/phone-capture.sh" publish
ExecStart="$ROOT/scripts/phone-capture.sh" run
ExecStopPost=-"$ROOT/scripts/phone-capture.sh" ended
Restart=on-failure
RestartSec=10
TimeoutStopSec=20
KillMode=mixed

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable -q --now "$UNIT"
  for _ in $(seq 50); do
    curl -fsS -o /dev/null -m 1 "http://127.0.0.1:$PAGE_PORT/status" 2>/dev/null && break
    sleep 0.2
  done
  curl -fsS -o /dev/null -m 1 "http://127.0.0.1:$PAGE_PORT/status" || { status >&2; die "The capture did not start."; }
  echo "Open one of these in Safari on the iPhone, on the same Wi-Fi as this computer:"
  if [ -n "$ts" ]; then
    name=$("$ts" status --json | json "j.Self?.DNSName?.replace(/\\.\$/,'')")
    echo "  http://$name:$TAILNET_PAGE_PORT   (Tailscale on)"
  fi
  echo "  http://$address:$PAGE_PORT   (Tailscale on or off)"
  echo "Waiting up to $DAYS days for a phone on $network."
}

status() {
  systemctl --user show "$UNIT" -p ActiveState -p UnitFileState -p Result
  journalctl --user -u "$UNIT" --no-pager -o short -n 20
}

case "${1:-}" in
  start | status | publish | run | ended) "$1" ;;
  stop) systemctl --user disable -q --now "$UNIT" 2>/dev/null || true; unpublish ;;
  *) die "use start, status or stop" ;;
esac

#!/usr/bin/env bash
# Runs `bevel-mcp token capture --phone` as a background service that an iPhone can reach over
# Tailscale only. Works on Linux, and in WSL with Tailscale running on Windows.
#
#   scripts/phone-capture.sh start    start waiting for the phone and print the page address
#   scripts/phone-capture.sh status   show progress
#   scripts/phone-capture.sh stop     stop early
#
# Tailscale Serve forwards two tailnet ports to loopback, so no firewall port is opened and nothing is
# reachable from the internet. Both are closed again when the service ends, however it ends.
set -euo pipefail

UNIT=bevel-phone-capture
PROXY_PORT=${BEVEL_PHONE_PROXY_PORT:-8790}
PAGE_PORT=${BEVEL_PHONE_PAGE_PORT:-8791}
LOCAL_PROXY_PORT=${BEVEL_LOCAL_PROXY_PORT:-18790}
LOCAL_PAGE_PORT=${BEVEL_LOCAL_PAGE_PORT:-18791}
HOURS=${BEVEL_PHONE_HOURS:-48}
ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SELF=$ROOT/scripts/phone-capture.sh

die() { echo "phone-capture: $*" >&2; exit 1; }

find_tailscale() {
  local windows="/mnt/c/Program Files/Tailscale/tailscale.exe"
  if command -v tailscale >/dev/null; then command -v tailscale
  elif [ -x "$windows" ]; then echo "$windows"
  else die "Tailscale was not found."; fi
}

find_mitmdump() {
  local private=$HOME/.local/share/bevel-mcp/mitmproxy/bin/mitmdump
  if [ -n "${BEVEL_MITMDUMP:-}" ]; then echo "$BEVEL_MITMDUMP"
  elif [ -x "$private" ]; then echo "$private"
  else command -v mitmdump || die "mitmdump was not found. See docs/GUIDE.md."; fi
}

# Prints one fact from Tailscale's JSON output on stdin.
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s||"{}");console.log(eval(process.argv[1])??"")})' "$1"; }

# Removes our two ports, and only if they still point at our own local ports.
unpublish() {
  local ts config
  ts=$(find_tailscale)
  config=$("$ts" serve status --json)
  if [ "$(json "j.TCP?.['$PROXY_PORT']?.TCPForward" <<<"$config")" = "127.0.0.1:$LOCAL_PROXY_PORT" ]; then
    "$ts" serve --tcp="$PROXY_PORT" off
  fi
  if json "Object.entries(j.Web??{}).filter(([k])=>k.endsWith(':$PAGE_PORT')).map(([,v])=>v.Handlers?.['/']?.Proxy).join()" <<<"$config" |
    grep -qx "http://127.0.0.1:$LOCAL_PAGE_PORT"; then
    "$ts" serve --http="$PAGE_PORT" off
  fi
}

publish() {
  local ts
  ts=$(find_tailscale)
  "$ts" serve --bg --tcp="$PROXY_PORT" "tcp://127.0.0.1:$LOCAL_PROXY_PORT" >/dev/null
  "$ts" serve --bg --http="$PAGE_PORT" "http://127.0.0.1:$LOCAL_PAGE_PORT" >/dev/null
}

start() {
  local ts mitmdump self address name config port
  ts=$(find_tailscale)
  mitmdump=$(find_mitmdump)
  [ -f "$ROOT/dist/index.js" ] || die "Run npm run build first."
  if systemctl --user is-active -q "$UNIT"; then
    echo "Already waiting for the phone."
    status
    return
  fi
  unpublish
  config=$("$ts" serve status --json)
  for port in "$PROXY_PORT" "$PAGE_PORT"; do
    [ -z "$(json "j.TCP?.['$port']" <<<"$config")" ] || die "Tailscale Serve already uses port $port for something else."
  done
  self=$("$ts" status --json)
  address=$(json "j.Self?.TailscaleIPs?.find(a=>a.includes('.'))" <<<"$self")
  name=$(json "j.Self?.DNSName?.replace(/\\.\$/,'')" <<<"$self")
  [ -n "$address" ] || die "Tailscale is not connected."
  systemctl --user reset-failed "$UNIT" 2>/dev/null || true
  systemd-run --user -q --unit="$UNIT" --description="Waiting for a Bevel token from the iPhone" \
    --property=RuntimeMaxSec="$((HOURS * 3600 + 1200))" --property=TimeoutStopSec=20 --property=KillMode=mixed \
    --property=ExecStartPre="$SELF publish" --property=ExecStopPost="$SELF unpublish" \
    --setenv=BEVEL_MITMDUMP="$mitmdump" --setenv=PATH="$PATH" \
    --setenv=BEVEL_PHONE_PROXY_PORT="$PROXY_PORT" --setenv=BEVEL_PHONE_PAGE_PORT="$PAGE_PORT" \
    --setenv=BEVEL_LOCAL_PROXY_PORT="$LOCAL_PROXY_PORT" --setenv=BEVEL_LOCAL_PAGE_PORT="$LOCAL_PAGE_PORT" \
    "$(command -v node)" "$ROOT/dist/index.js" token capture --phone --port "$LOCAL_PROXY_PORT" --page-port "$LOCAL_PAGE_PORT" \
    --phone-proxy "$address:$PROXY_PORT" --phone-page-port "$PAGE_PORT" --timeout "$((HOURS * 3600))"
  for _ in $(seq 50); do
    curl -fsS -o /dev/null -m 1 "http://127.0.0.1:$LOCAL_PAGE_PORT/bevel.mobileconfig" 2>/dev/null && break
    sleep 0.2
  done
  systemctl --user is-active -q "$UNIT" || { journalctl --user -u "$UNIT" -n 10 --no-pager -o cat >&2; die "The capture did not start."; }
  echo "Open this in Safari on the iPhone, with Tailscale on:"
  echo "  http://$name:$PAGE_PORT"
  echo "Proxy: server $address, port $PROXY_PORT. Waiting up to $HOURS hours."
}

status() {
  systemctl --user show "$UNIT" -p ActiveState -p Result
  local since
  since=$(systemctl --user show "$UNIT" -p InvocationID --value)
  [ -z "$since" ] || journalctl --user "_SYSTEMD_INVOCATION_ID=$since" --no-pager -o short -n 20
}

case "${1:-}" in
  start | status | publish | unpublish) "$1" ;;
  stop) systemctl --user stop "$UNIT" 2>/dev/null || true; unpublish ;;
  *) die "use start, status or stop" ;;
esac

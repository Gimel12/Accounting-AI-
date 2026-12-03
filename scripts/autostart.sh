#!/bin/zsh
# Optional: keep Nexgen_accounting running in the background and start it when you log in,
# so http://localhost:4780 always works like a website.
#
#   scripts/autostart.sh install    start now and at every login
#   scripts/autostart.sh remove     stop and no longer start at login
#   scripts/autostart.sh status
set -e
ROOT="${0:A:h:h}"
# Keep the installed launchd job identity across brand updates.
LABEL="local.cuadra.books"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

case "$1" in
  install)
    NODE="$(command -v node || true)"
    [[ -z "$NODE" ]] && { echo "Node.js was not found. Install Node 22 or newer first."; exit 1; }
    mkdir -p "$HOME/Library/LaunchAgents" "$ROOT/data"
    cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array>
    <string>$NODE</string><string>--disable-warning=ExperimentalWarning</string><string>$ROOT/server/index.js</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$ROOT/data/server.log</string>
  <key>StandardErrorPath</key><string>$ROOT/data/server.log</string>
</dict></plist>
PLISTEOF
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    launchctl bootstrap "$DOMAIN" "$PLIST"
    echo "Nexgen_accounting now starts at login. Open http://localhost:4780"
    ;;
  remove)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    rm -f "$PLIST"
    echo "Nexgen_accounting no longer starts at login."
    ;;
  status)
    launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state|pid" || echo "Not installed."
    ;;
  *)
    echo "Usage: scripts/autostart.sh install | remove | status"; exit 1
    ;;
esac

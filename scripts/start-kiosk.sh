#!/usr/bin/env bash
set -euo pipefail

URL="http://localhost:4111"

# Wait up to 30s for the always-on Node server to bind port 4111
for _ in $(seq 1 30); do
  if curl -fsS "${URL}/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

# Hide mouse cursor after inactivity on touchscreen
if command -v unclutter >/dev/null 2>&1; then
  unclutter -idle 0.5 -root >/dev/null 2>&1 &
fi

# Disable X11 screen blanking if running on Xorg
if [ -n "${DISPLAY:-}" ] && command -v xset >/dev/null 2>&1; then
  xset s off || true
  xset -dpms || true
  xset s noblank || true
fi

BROWSER=$(command -v chromium || command -v chromium-browser)

exec "${BROWSER}" \
  --kiosk \
  --app="${URL}" \
  --window-size=800,480 \
  --window-position=0,0 \
  --touch-events=enabled \
  --disable-pinch \
  --overscroll-history-navigation=0 \
  --noerrdialogs \
  --disable-infobars \
  --autoplay-policy=no-user-gesture-required \
  --renderer-process-limit=1 \
  --disable-background-networking \
  --js-flags="--max-old-space-size=256" \
  --check-for-update-interval=31536000

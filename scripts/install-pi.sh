#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
USER_NAME="${USER}"
HOME_DIR="${HOME}"

echo "=== Installing J.A.R.V.I.S. Pi 5 Hub from ${APP_DIR} ==="

sudo apt-get update -y
sudo apt-get install -y curl ca-certificates android-tools-adb unclutter

# Install Chromium (package name varies slightly across Pi OS releases)
if ! command -v chromium >/dev/null 2>&1 && ! command -v chromium-browser >/dev/null 2>&1; then
  sudo apt-get install -y chromium || sudo apt-get install -y chromium-browser
fi

# Install Node.js 22 LTS if missing or older than v20
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -v | sed 's/v\([0-9]*\).*/\1/')
  if [ "${NODE_MAJOR}" -ge 20 ]; then
    NEED_NODE=0
  fi
fi
if [ "${NEED_NODE}" -eq 1 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

# Install npm dependencies
cd "${APP_DIR}"
npm install --omit=dev

# Install pre-authorized Fire TV ADB keys so Fire TVs connect without re-pairing
if [ -f "${APP_DIR}/adb/adbkey" ] && [ -f "${APP_DIR}/adb/adbkey.pub" ]; then
  mkdir -p "${HOME_DIR}/.android"
  cp "${APP_DIR}/adb/adbkey" "${HOME_DIR}/.android/adbkey"
  cp "${APP_DIR}/adb/adbkey.pub" "${HOME_DIR}/.android/adbkey.pub"
  chmod 700 "${HOME_DIR}/.android"
  chmod 600 "${HOME_DIR}/.android/adbkey"
  chmod 644 "${HOME_DIR}/.android/adbkey.pub"
  echo "Installed Fire TV ADB keys to ${HOME_DIR}/.android/"
fi

# Install systemd always-on API & Kiosk Backend service
SERVICE_FILE="/etc/systemd/system/jarvis-hub.service"
sudo tee "${SERVICE_FILE}" >/dev/null <<EOF
[Unit]
Description=J.A.R.V.I.S. Always-On Universal TV Remote & Gemini 4 Hydrogen Home Assistant
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${USER_NAME}
WorkingDirectory=${APP_DIR}
ExecStart=/usr/bin/node ${APP_DIR}/src/server.js
Restart=always
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable jarvis-hub.service
sudo systemctl restart jarvis-hub.service

# Install systemd Local Voice (Whisper + Piper) & Webcam Snapshot service
if [ -x "${HOME_DIR}/jarvis-voice-venv/bin/python" ] && [ -f "${APP_DIR}/scripts/voice_daemon.py" ]; then
  VOICE_SERVICE_FILE="/etc/systemd/system/jarvis-voice.service"
  sudo tee "${VOICE_SERVICE_FILE}" >/dev/null <<EOF
[Unit]
Description=J.A.R.V.I.S. Local Voice (Whisper STT + Piper TTS) and Webcam Vision Daemon
After=sound.target

[Service]
Type=simple
User=${USER_NAME}
WorkingDirectory=${APP_DIR}
ExecStart=${HOME_DIR}/jarvis-voice-venv/bin/python ${APP_DIR}/scripts/voice_daemon.py
Environment=MALLOC_ARENA_MAX=2
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  sudo systemctl daemon-reload
  sudo systemctl enable jarvis-voice.service
  sudo systemctl restart jarvis-voice.service
fi

# Configure Desktop Kiosk Autostart & Home Screen Desktop Shortcut
chmod +x "${APP_DIR}/scripts/start-kiosk.sh"
mkdir -p "${HOME_DIR}/.config/autostart" "${HOME_DIR}/Desktop"
cat > "${HOME_DIR}/.config/autostart/jarvis-kiosk.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=JARVIS Local Remote
Exec=${APP_DIR}/scripts/start-kiosk.sh
X-GNOME-Autostart-enabled=true
EOF

cat > "${HOME_DIR}/Desktop/JARVIS-Remote.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=J.A.R.V.I.S. Local Remote
Comment=Always-On Qwen AI Face & Universal TV Remote
Exec=${APP_DIR}/scripts/start-kiosk.sh
Icon=utilities-terminal
Terminal=false
Categories=Utility;
EOF
chmod +x "${HOME_DIR}/Desktop/JARVIS-Remote.desktop"
if command -v gio >/dev/null 2>&1; then
  gio set "${HOME_DIR}/Desktop/JARVIS-Remote.desktop" metadata::trusted true || true
fi

# Disable screen blanking if X11/LXDE autostart exists
if command -v xset >/dev/null 2>&1; then
  xset s off || true
  xset -dpms || true
  xset s noblank || true
fi

echo "=== Installation Complete ==="
echo "Always-On API & UI running at: http://localhost:4111"
echo "Check service logs anytime: sudo journalctl -u jarvis-hub -f"

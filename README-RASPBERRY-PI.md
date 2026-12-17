# J.A.R.V.I.S. Universal TV Remote & Home Assistant — Raspberry Pi 5 Edition

Retooled for:
- **Raspberry Pi 5 (4GB / 64GB microSD Bookworm kit)** (`B0CZRJ238K`)
- **Elecrow 5-inch 800×480 Capacitive Touch Screen** (`B07FDYXPT7`)
- **Seagate Backup Plus Drive** (`/mnt/seagate/Universal-TV-Remote-Pi`)
- **Google Gemini 4 Hydrogen (`gemini-4-hydrogen`)** Always-On Home Assistant API

## 1. Hardware Wiring
1. Insert the 64GB microSD card (pre-loaded with 64-bit Raspberry Pi OS) into the Raspberry Pi 5.
2. Connect the **Elecrow 5" screen**:
   - Micro-HDMI (Pi 5 HDMI-0 next to USB-C power) → Elecrow HDMI
   - Pi USB-A → Elecrow Micro-USB **Touch** port (supplies touch input + screen power; optionally power the screen via its second micro-USB if needed).
3. Plug your **Seagate Backup Plus Drive** into one of the Pi 5 blue **USB 3.0** ports.
4. Connect the 27W USB-C power supply to the Pi 5.

## 2. Mount the Seagate Drive Permanently on the Pi
Open a terminal on the Raspberry Pi (Desktop or SSH) and run:
```bash
sudo mkdir -p /mnt/seagate
# Temporarily mount to run the setup script, or find the device with lsblk:
lsblk -f
```
Mount the Seagate NTFS partition once (replace `/dev/sda1` or `/dev/sda2` with your Seagate NTFS partition from `lsblk -f`), then run `mount-seagate.sh` and `install-pi.sh`:
```bash
sudo mount -t ntfs-3g /dev/sda2 /mnt/seagate
cd /mnt/seagate/Universal-TV-Remote-Pi/scripts
chmod +x mount-seagate.sh install-pi.sh start-kiosk.sh
./mount-seagate.sh
./install-pi.sh
```

## 3. Elecrow 5-inch 800×480 Display Resolution
If the 5" screen does not automatically show at `800×480`, check `scripts/elecrow-5inch-config.txt` and add `video=HDMI-A-1:800x480M@60D` to `/boot/firmware/cmdline.txt`, then reboot:
```bash
sudo reboot
```

## 4. Always-On Home Assistant API Endpoints (Port `4111`)
Once running, the Raspberry Pi serves both the **800×480 Touch Kiosk UI** (`http://localhost:4111`) and the **Always-On Home Assistant REST API** across your local network (`http://<pi-ip>:4111`):
- `GET /api/health` — Pi telemetry, active Gemini model (`gemini-4-hydrogen`), TV link status
- `POST /api/jarvis/command` — `{ "query": "Movie mode lights" }`
- `POST /api/tv/key` — `{ "key": "KEY_VOLUP" }`
- `POST /api/tv/app` — `{ "app": "PRIME", "title": "Fallout" }`
- `POST /api/lights/control` — `{ "target": "living room", "mode": "cyber_cyan" }`
- `POST /api/climate/routine` — `{ "routine": "movie_night" }`
- `POST /api/curator/generate` — `{ "query": "Suggest 4 sci-fi shows" }`
- Mastra-compatible endpoints: `POST /api/agents/curator/generate`, `POST /api/agents/tv-remote/command`

#!/usr/bin/env bash
set -euo pipefail

MOUNT_POINT="/mnt/seagate"
echo "=== Mounting Seagate Backup Plus Drive at ${MOUNT_POINT} ==="

sudo apt-get update -y
sudo apt-get install -y ntfs-3g util-linux

# Find NTFS partition (prefer Seagate label or largest external /dev/sd* NTFS partition)
DEV_PATH=$(lsblk -rpno NAME,FSTYPE,LABEL | awk '$2=="ntfs" && $0 ~ /Seagate/ {print $1; exit}')
if [ -z "${DEV_PATH}" ]; then
  DEV_PATH=$(lsblk -rpno NAME,FSTYPE,TRAN | awk '$2=="ntfs" && $3=="usb" {print $1; exit}')
fi
if [ -z "${DEV_PATH}" ]; then
  echo "ERROR: Could not automatically detect USB NTFS Seagate drive."
  lsblk -o NAME,SIZE,FSTYPE,LABEL,TRAN,UUID
  exit 1
fi

UUID=$(sudo blkid -s UUID -o value "${DEV_PATH}")
if [ -z "${UUID}" ]; then
  echo "ERROR: Could not read UUID for ${DEV_PATH}"
  exit 1
fi

echo "Found Seagate NTFS partition: ${DEV_PATH} (UUID=${UUID})"
sudo mkdir -p "${MOUNT_POINT}"

UID_NUM=$(id -u)
GID_NUM=$(id -g)
FSTAB_LINE="UUID=${UUID}  ${MOUNT_POINT}  ntfs-3g  defaults,nofail,x-systemd.device-timeout=10,uid=${UID_NUM},gid=${GID_NUM},dmask=022,fmask=022,exec  0  0"

if ! grep -q "UUID=${UUID}" /etc/fstab; then
  echo "Adding Seagate drive to /etc/fstab..."
  echo "${FSTAB_LINE}" | sudo tee -a /etc/fstab >/dev/null
else
  echo "/etc/fstab already contains UUID=${UUID}"
fi

sudo mount -a
echo "Mounted successfully:"
ls -la "${MOUNT_POINT}"

#!/bin/sh
set -eu

cd "$(dirname "$0")/.."
data="${CUTROOM_DATA_DIR:-.data}"
python="${CUTROOM_SETUP_PYTHON:-python3.13}"
"$python" -m venv "$data/ai-venv"
"$data/ai-venv/bin/python" -m pip install --disable-pip-version-check -r ai/requirements.txt
mkdir -p "$data/ai-weights"

download_model() {
  name="$1"
  digest="$2"
  file="$data/ai-weights/$name"
  if [ -f "$file" ] && printf '%s  %s\n' "$digest" "$file" | shasum -a 256 -c --status; then
    return
  fi
  temp=$(mktemp "$file.XXXXXX")
  trap 'rm -f "$temp"' EXIT HUP INT TERM
  curl -fsSL --max-time 120 "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/$name" -o "$temp"
  printf '%s  %s\n' "$digest" "$temp" | shasum -a 256 -c
  mv "$temp" "$file"
  trap - EXIT HUP INT TERM
}

download_model realesr-general-x4v3.pth 8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292
download_model realesr-general-wdn-x4v3.pth 1641f8c4464b9f097c9fdda5589273713f67cf59f3d909e0bd688f0cee269dca

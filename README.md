# Cutroom

Cutroom is a local video editor for Mac. It supports layered video and effects tracks, music alignment, captions, color adjustments, LUTs, and MP4 export.

## Run on a Mac

1. Download and unzip **Cutroom-for-Mac.zip** from the [latest release](https://github.com/onlyalexhere/cutroom/releases/latest), or clone this repository.
2. Install Node.js and FFmpeg, which includes FFprobe. With Homebrew, run `brew install node ffmpeg`.
3. Double-click **Start Cutroom.command** in the Cutroom folder. Keep its Terminal window open while editing.

You can also run `node server.mjs` from the Cutroom folder and open [Cutroom in your browser](http://127.0.0.1:4177/).

Cutroom stores projects, imported media, custom LUTs, and exports in the hidden `.data` folder. Use **Saved projects → Save copy** to keep a named version of an edit. Keep a backup of the entire `.data` folder if you want to move your projects with their media.

## Optional tools

Run these commands from the Cutroom folder.

- **Caption export** requires a Python environment with Pillow and regex.

  ```sh
  python3 -m venv .data/caption-venv
  .data/caption-venv/bin/python -m pip install Pillow regex
  ```

- **Automatic captions** require `whisper-cli` and a Whisper `ggml-small.bin` model in `.data/captions/`. Cutroom looks for the executable at `/opt/homebrew/bin/whisper-cli` by default. Set `CUTROOM_WHISPER` to its absolute path if installed elsewhere.
- **Song alignment and AI cleanup** require Python 3.13. Run `sh ai/setup.sh` to install their Python dependencies and download the cleanup model weights.

#!/bin/zsh
set -eu

cd -- "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export CUTROOM_PORT="${CUTROOM_PORT:-4177}"
url="http://127.0.0.1:$CUTROOM_PORT"

if ! command -v node > /dev/null || ! command -v ffmpeg > /dev/null || ! command -v ffprobe > /dev/null; then
  print -u2 "Cutroom needs Node.js, FFmpeg and FFprobe. Make sure they are on your PATH."
  exit 1
fi

if curl --silent --fail --max-time 1 "$url/" | grep -q 'Cutroom'; then
  open "$url/"
  exit 0
fi

mkdir -p .data
node server.mjs > .data/server.log 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT

for attempt in {1..30}; do
  if curl --silent --fail --max-time 1 "$url/" | grep -q 'Cutroom'; then
    open "$url/"
    print "Cutroom is running at $url/. Press Control-C to stop it."
    wait "$server_pid"
    exit
  fi
  if ! kill -0 "$server_pid" 2>/dev/null; then
    cat .data/server.log
    exit 1
  fi
  sleep 0.2
done

print -u2 "Cutroom did not start. See .data/server.log for details."
exit 1

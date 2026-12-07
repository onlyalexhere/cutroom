"""Local video restoration with Real-ESRGAN's SRVGG general-scene weights.

The SRVGG layer configuration follows Real-ESRGAN v0.3.0 by Xintao Wang
(BSD 3-Clause, see REAL-ESRGAN-LICENSE.txt).
"""

import argparse
from pathlib import Path
import signal
import subprocess

import numpy as np
import torch
from torch import nn

FRAME_RATE = 30
TILE_SIZE = 512
RECEPTIVE_RADIUS = 34


def load_model(weights, denoise, device, dtype):
    strong = torch.load(weights / "realesr-general-x4v3.pth", weights_only=True, map_location="cpu")["params"]
    if denoise < 1:
        weak = torch.load(
            weights / "realesr-general-wdn-x4v3.pth", weights_only=True, map_location="cpu"
        )["params"]
        strong = {name: weak[name].lerp(value, denoise) for name, value in strong.items()}

    layers = []
    for index in range(33):
        layers.extend([nn.Conv2d(3 if index == 0 else 64, 64, 3, padding=1), nn.PReLU(64)])
    layers.append(nn.Conv2d(64, 3, 3, padding=1))
    # At the source resolution, average the 4x4 subpixel phases in the
    # output layer. This is box downsampling of the model's residual.
    strong["body.66.weight"] = strong["body.66.weight"].reshape(3, 16, 64, 3, 3).mean(1)
    strong["body.66.bias"] = strong["body.66.bias"].reshape(3, 16).mean(1)
    network = nn.Sequential(*layers)
    network.load_state_dict({name.removeprefix("body."): value for name, value in strong.items()})
    return network.eval().to(device=device, dtype=dtype, memory_format=torch.channels_last)


def restore_frame(network, frame, device, dtype):
    height, width = frame.shape[:2]
    image = torch.from_numpy(frame).to(device=device, dtype=dtype).div_(255)
    output = torch.empty_like(image)
    for top in range(0, height, TILE_SIZE):
        for left in range(0, width, TILE_SIZE):
            bottom = min(height, top + TILE_SIZE)
            right = min(width, left + TILE_SIZE)
            y0 = max(0, top - RECEPTIVE_RADIUS)
            x0 = max(0, left - RECEPTIVE_RADIUS)
            tile = image[y0:bottom + RECEPTIVE_RADIUS, x0:right + RECEPTIVE_RADIUS]
            sample = tile.permute(2, 0, 1).unsqueeze(0).contiguous(memory_format=torch.channels_last)
            clean = (network(sample) + sample)[0].permute(1, 2, 0)
            output[top:bottom, left:right] = clean[top-y0:bottom-y0, left-x0:right-x0]
    return output.clamp_(0, 1).mul_(255).round_().to(torch.uint8).cpu().numpy()


def stop_process(process):
    if process and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def restore(args):
    device = torch.device("mps" if torch.backends.mps.is_available() else "cpu")
    dtype = torch.float16 if device.type == "mps" else torch.float32
    torch.set_num_threads(4)
    model = load_model(args.weights, args.denoise / 100, device, dtype) if args.denoise else None
    width, height = args.width, args.height
    common = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin", "-y"]
    source = ["-ss", f"{args.start:.9f}", "-i", str(args.source)]
    decode = [
        *common, *source, "-map", f"0:{args.video_stream}",
        "-vf", f"scale={width}:{height}:reset_sar=1,fps={FRAME_RATE},tpad=stop_mode=clone:stop_duration=0.15",
        "-frames:v", str(args.frames), "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1",
    ]
    encode = [
        *common, "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(FRAME_RATE),
        "-i", "pipe:0",
    ]
    if args.audio_stream is not None:
        encode += [
            *source, "-map", "0:v:0", "-map", f"1:{args.audio_stream}",
            "-af", f"atrim=duration={args.duration:.9f},asetpts=PTS-STARTPTS",
            "-c:a", "aac", "-b:a", "192k",
        ]
    else:
        encode += ["-map", "0:v:0"]
    if args.sharpen:
        encode += ["-vf", f"unsharp=5:5:{args.sharpen * 0.012:.3f}:5:5:0"]
    encode += [
        "-c:v", "libx264", "-preset", "veryfast", "-threads", "4", "-crf", "17",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-f", "mp4", str(args.output),
    ]

    decoder = None
    encoder = None
    frame = np.empty((height, width, 3), dtype=np.uint8)
    try:
        decoder = subprocess.Popen(decode, stdout=subprocess.PIPE)
        encoder = subprocess.Popen(encode, stdin=subprocess.PIPE)
        with torch.inference_mode():
            previous = None
            for index in range(args.frames):
                count = decoder.stdout.readinto(frame)
                if count == frame.nbytes:
                    previous = restore_frame(model, frame, device, dtype) if model is not None else frame
                elif previous is None or (decoder.poll() not in (None, 0)):
                    raise RuntimeError("FFmpeg could not read the source video frames.")
                encoder.stdin.write(previous)
                print(index + 1, flush=True)
        encoder.stdin.close()
        if encoder.wait() != 0:
            raise RuntimeError("FFmpeg could not save the cleaned video.")
        if decoder.wait() != 0:
            raise RuntimeError("FFmpeg could not finish decoding the source.")
    finally:
        stop_process(decoder)
        stop_process(encoder)


def interrupt(_signum, _stack):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--weights", required=True, type=Path)
    parser.add_argument("--start", required=True, type=float)
    parser.add_argument("--duration", required=True, type=float)
    parser.add_argument("--frames", required=True, type=int)
    parser.add_argument("--width", required=True, type=int)
    parser.add_argument("--height", required=True, type=int)
    parser.add_argument("--video-stream", required=True, type=int)
    parser.add_argument("--audio-stream", type=int)
    parser.add_argument("--denoise", required=True, type=int)
    parser.add_argument("--sharpen", required=True, type=int)
    try:
        restore(parser.parse_args())
    except KeyboardInterrupt:
        raise SystemExit(130)

#!/usr/bin/env python3
"""
Fast Local Voice (Moonshine Base ONNX + Silero VAD v5 + Piper TTS) & Webcam Daemon
for J.A.R.V.I.S. Raspberry Pi 5. Runs on 127.0.0.1:4112.
"""

import collections
import gc
import io
import json
import os
import queue
import re
import subprocess
import threading
import time
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np
import sherpa_onnx
from piper_tts import PiperVoice

HOST = os.environ.get("VOICE_HOST", "127.0.0.1")
PORT = int(os.environ.get("VOICE_PORT", "4112"))
MIC_DEVICE = os.environ.get("MIC_DEVICE", "plughw:2,0")
CAM_DEVICE = os.environ.get("CAM_DEVICE", "/dev/video0")
STT_DIR = os.environ.get(
    "STT_DIR", "/home/seancraig/jarvis-models/stt/sherpa-onnx-moonshine-base-en-int8"
)
VAD_MODEL = os.environ.get("VAD_MODEL", "/home/seancraig/jarvis-models/stt/silero_vad_v5.onnx")
PIPER_MODEL_PATH = os.environ.get(
    "PIPER_MODEL_PATH", "/home/seancraig/jarvis-models/piper/en_GB-alan-medium.onnx"
)

SAMPLE_RATE = 16000
VAD_WINDOW = 512  # 32ms @ 16kHz (native Silero VAD v5 frame size)
VAD_BYTES = VAD_WINDOW * 2
WAKE_PATTERN = re.compile(r"\b(vega|vegas|veyga|vaga|bmo|jarvis)\b", re.IGNORECASE)

cam_lock = threading.Lock()
stt_lock = threading.Lock()
mode_lock = threading.Lock()

print(f"[voice-daemon] Loading Moonshine Base from '{STT_DIR}'...", flush=True)
recognizer = sherpa_onnx.OfflineRecognizer.from_moonshine(
    preprocessor=f"{STT_DIR}/preprocess.onnx",
    encoder=f"{STT_DIR}/encode.int8.onnx",
    uncached_decoder=f"{STT_DIR}/uncached_decode.int8.onnx",
    cached_decoder=f"{STT_DIR}/cached_decode.int8.onnx",
    tokens=f"{STT_DIR}/tokens.txt",
    num_threads=2,
)

def make_vad(min_silence=0.45, threshold=0.42):
    cfg = sherpa_onnx.VadModelConfig()
    cfg.silero_vad.model = VAD_MODEL
    cfg.silero_vad.threshold = threshold
    cfg.silero_vad.min_silence_duration = min_silence
    cfg.silero_vad.min_speech_duration = 0.18
    cfg.silero_vad.max_speech_duration = 10.0
    cfg.sample_rate = SAMPLE_RATE
    return sherpa_onnx.VoiceActivityDetector(cfg, buffer_size_in_seconds=30)

vad_ptt = make_vad(min_silence=0.45, threshold=0.35)
vad_wake = make_vad(min_silence=0.45, threshold=0.48)

piper_voice = None
if os.path.exists(PIPER_MODEL_PATH):
    print(f"[voice-daemon] Loading Piper '{PIPER_MODEL_PATH}'...", flush=True)
    piper_voice = PiperVoice.load(PIPER_MODEL_PATH)


class VoiceState:
    def __init__(self):
        self.wake_enabled = True
        self.ptt_active = False
        self.wake_state = "idle"  # idle | listening | recording | transcribing | speaking
        self.manual_stop = threading.Event()
        self.mic_restart = threading.Event()
        self.mic_device = MIC_DEVICE
        self.cam_device = CAM_DEVICE
        self.mic_gain_pct = 86
        self.manual_sink_override = False
        self.last_usb_sink_seen = set()
        self.tts_until = 0.0
        self.pending_commands = queue.Queue()
        # Keep 0.5s rolling pre-roll of 32ms float32 frames (16 frames * 32ms = 512ms)
        self.preroll = collections.deque(maxlen=16)
        self.ptt_frames = queue.Queue()
        self.last_cam_bytes = b""
        self.last_cam_ts = 0.0


vstate = VoiceState()


def normalize_speech(samples: np.ndarray) -> np.ndarray:
    if len(samples) < 320:
        return samples
    x = samples.astype(np.float32) - float(np.mean(samples))
    peak = float(np.max(np.abs(x)))
    if peak > 0.01:
        gain = min(0.70 / peak, 8.0)
        x = np.clip(x * gain, -1.0, 1.0)
    # Moonshine returns empty string if leading silence >= ~800ms.
    # Auto-trim so there is strictly ~150ms before first speech and ~200ms after last speech!
    active = np.where(np.abs(x) >= 0.06)[0]
    if len(active) > 0:
        start = max(0, int(active[0]) - int(SAMPLE_RATE * 0.15))
        end = min(len(x), int(active[-1]) + int(SAMPLE_RATE * 0.20))
        x = x[start:end]
    pad = np.zeros(int(SAMPLE_RATE * 0.05), dtype=np.float32)
    return np.concatenate([pad, x, pad])


def fix_transcript(text: str) -> str:
    """Fix common edge-STT phonetic slips for home-hub & natural phrasing."""
    s = str(text or "").strip()
    if not s:
        return ""
    replacements = [
        (r"^(?:hey|a|okay)?\s*\b(?:vegas|veyga|vaga|begga|mega|there you go)\b", "Vega"),
        (r"^(?:king|hey|a|okay)?\s*\bjarv(?:is|es|ice|us)\b", "Vega"),
        (r"\b(?:it|in)\s+vidia\b", "Nvidia"),
        (r"\bstar\s+price\b", "stock price"),
        (r"\b(?:goby|go v|govi)\s+(lights?|lamps?|bulbs?)\b", r"Govee \1"),
        (r"\b(?:amber)\s+(fire\s*tv)\b", r"Ember \1"),
        (r"\b(?:flow\s*bee|floby)\b", "Flowbie"),
        (r"^(?:oh,?\s*it's|who's|whose)\s+currently\s+(president|prime\s+minister)\b", r"Who is currently \1"),
    ]
    for pat, rep in replacements:
        s = re.sub(pat, rep, s, flags=re.IGNORECASE)
    return s.strip()


_stt_calls = 0


def transcribe_samples(samples: np.ndarray) -> str:
    global _stt_calls
    if len(samples) < int(SAMPLE_RATE * 0.25):
        return ""
    raw_peak = float(np.max(np.abs(samples)))
    raw_rms = float(np.sqrt(np.mean(samples * samples)))
    # Skip Moonshine ONNX completely on quiet ambient noise/room hum (stops CPU & heap growth)
    if raw_peak < 0.045 and raw_rms < 0.008:
        return ""
    audio = normalize_speech(samples)
    with stt_lock:
        t0 = time.time()
        stream = recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, audio)
        recognizer.decode_stream(stream)
        raw_text = (stream.result.text or "").strip()
        text = fix_transcript(raw_text)
        print(
            f"[stt-moonshine] dur={len(audio)/SAMPLE_RATE:.2f}s peak={raw_peak:.3f} "
            f"stt={time.time()-t0:.2f}s raw={raw_text!r} fixed={text!r}",
            flush=True,
        )
    _stt_calls += 1
    if _stt_calls % 25 == 0:
        gc.collect()
    return text


def pw_env() -> dict:
    env = os.environ.copy()
    env.setdefault("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
    return env


def detect_alsa_mics() -> list:
    mics = []
    try:
        res = subprocess.run(["arecord", "-l"], capture_output=True, text=True, timeout=4)
        for line in res.stdout.splitlines():
            m = re.match(r"^card\s+(\d+):\s*([^\s\[]+)\s*\[([^\]]+)\],\s*device\s+(\d+):", line, re.I)
            if m:
                mics.append((f"plughw:{m.group(1)},{m.group(4)}", m.group(3).strip()))
    except Exception:
        pass
    return mics


def detect_v4l2_cameras() -> list:
    cams = []
    try:
        res = subprocess.run(["v4l2-ctl", "--list-devices"], capture_output=True, text=True, timeout=4)
        for block in res.stdout.split("\n\n"):
            lines = [l.strip() for l in block.splitlines() if l.strip()]
            if not lines or re.match(r"^(pispbe|rpi-hevc-dec)", lines[0], re.I):
                continue
            dev = next((l for l in lines if l.startswith("/dev/video")), None)
            if dev:
                cams.append((dev, lines[0].rstrip(":")))
    except Exception:
        pass
    return cams


def auto_prefer_usb_devices(force_sink=False):
    """Auto-select newly plugged USB camera, mic, and speaker sink on PipeWire."""
    mics = detect_alsa_mics()
    if mics:
        mic_ids = [m[0] for m in mics]
        if vstate.mic_device not in mic_ids:
            vstate.mic_device = mic_ids[0]
            print(f"[hotplug] Auto-selected mic: {vstate.mic_device} ({mics[0][1]})", flush=True)
            vstate.mic_restart.set()

    cams = detect_v4l2_cameras()
    if cams:
        cam_ids = [c[0] for c in cams]
        if vstate.cam_device not in cam_ids or not os.path.exists(vstate.cam_device):
            vstate.cam_device = cam_ids[0]
            vstate.last_cam_bytes = b""
            vstate.last_cam_ts = 0.0
            print(f"[hotplug] Auto-selected camera: {vstate.cam_device} ({cams[0][1]})", flush=True)

    # Check PipeWire sinks for a USB / non-HDMI speaker
    try:
        res = subprocess.run(["wpctl", "status"], env=pw_env(), capture_output=True, text=True, timeout=4)
        in_audio = False
        in_sinks = False
        sinks = []
        for raw in res.stdout.splitlines():
            line = re.sub(r"[│├└─]", " ", raw)
            if re.match(r"^\s*Audio\s*$", line):
                in_audio = True
                continue
            if in_audio and re.match(r"^\s*(Video|Settings)\s*$", line):
                break
            if in_audio and re.match(r"^\s*Sinks:\s*$", line):
                in_sinks = True
                continue
            if in_sinks and re.match(r"^\s*(Sources|Filters|Streams):", line):
                break
            if in_sinks:
                m = re.match(r"^\s*(\*)?\s*(\d+)\.\s+(.+?)(?:\s+\[vol:\s*([0-9.]+)\])?\s*$", line)
                if m:
                    sinks.append({
                        "default": bool(m.group(1)),
                        "id": m.group(2),
                        "name": m.group(3).strip(),
                        "vol": float(m.group(4)) if m.group(4) else 0.7,
                    })
        usb_sinks = [s for s in sinks if "hdmi" not in s["name"].lower() and "built-in" not in s["name"].lower()]
        cur_usb_ids = {s["id"] for s in usb_sinks}
        new_usb_plugged = bool(cur_usb_ids - vstate.last_usb_sink_seen)
        vstate.last_usb_sink_seen = cur_usb_ids

        default_sink = next((s for s in sinks if s["default"]), None)
        if usb_sinks and (force_sink or new_usb_plugged or (not vstate.manual_sink_override and default_sink and "built-in" in default_sink["name"].lower())):
            target = usb_sinks[0]
            if not target["default"]:
                subprocess.run(["wpctl", "set-default", target["id"]], env=pw_env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
                if target["vol"] < 0.5:
                    subprocess.run(["wpctl", "set-volume", target["id"], "0.80"], env=pw_env(), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
                print(f"[hotplug] Auto-selected USB speaker sink: {target['id']} ({target['name']})", flush=True)
    except Exception:
        pass


def hotplug_monitor_loop():
    auto_prefer_usb_devices()
    while True:
        time.sleep(8.0)
        auto_prefer_usb_devices()


def apply_mic_gain(mic_device: str, pct: int):
    try:
        m = re.search(r":(\d+)", str(mic_device or ""))
        card = m.group(1) if m else "2"
        pct_clamped = int(max(0, min(100, pct)))
        sc = subprocess.run(["amixer", "-c", card, "scontrols"], capture_output=True, text=True, timeout=3)
        ctrl = None
        for line in sc.stdout.splitlines():
            cm = re.search(r"Simple mixer control '([^']+)'", line)
            if cm and re.search(r"mic|capture|input", cm.group(1), re.I):
                ctrl = cm.group(1)
                break
        if ctrl:
            subprocess.run(["amixer", "-c", card, "sset", ctrl, f"{pct_clamped}%"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        else:
            val = str(int(pct_clamped * 4096 / 100))
            subprocess.run(["amixer", "-c", card, "cset", "numid=3", val], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
    except Exception:
        pass


def persistent_mic_loop():
    """Keep arecord open permanently so there is 0ms startup lag and 0 USB startup pop."""
    apply_mic_gain(vstate.mic_device, vstate.mic_gain_pct)
    while True:
        proc = None
        vstate.mic_restart.clear()
        cur_mic = vstate.mic_device
        try:
            cmd = [
                "arecord",
                "-D",
                cur_mic,
                "-f",
                "S16_LE",
                "-r",
                str(SAMPLE_RATE),
                "-c",
                "1",
                "-t",
                "raw",
                "-q",
            ]
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            # Discard initial 500ms USB mic startup pop once on stream open
            for _ in range(16):
                if not proc.stdout.read(VAD_BYTES):
                    raise RuntimeError("Mic stream closed during warmup")
            print(f"[mic] Persistent audio stream ready on {cur_mic} (0ms warmup)", flush=True)

            awaiting_followup = False
            followup_deadline = 0.0
            wake_buf = []
            wake_started = False
            wake_onset_idx = 0

            while not vstate.mic_restart.is_set():
                raw = proc.stdout.read(VAD_BYTES)
                if not raw or len(raw) < VAD_BYTES:
                    break
                frame = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                frame = frame - float(np.mean(frame))
                vstate.preroll.append(frame)

                if vstate.ptt_active:
                    vstate.ptt_frames.put(frame)
                    continue

                if not vstate.wake_enabled or time.time() < vstate.tts_until:
                    if not vad_wake.empty():
                        vad_wake.pop()
                    vad_wake.reset()
                    wake_buf.clear()
                    wake_started = False
                    if vstate.wake_state != "speaking":
                        vstate.wake_state = "idle"
                    continue

                wake_buf.append(frame)
                if len(wake_buf) > 400:  # cap ~12.8s
                    wake_buf = wake_buf[-320:]
                    if wake_onset_idx > 80:
                        wake_onset_idx -= 80
                vad_wake.accept_waveform(frame)
                if vad_wake.is_speech_detected():
                    if not wake_started:
                        wake_started = True
                        wake_onset_idx = max(0, len(wake_buf) - 6)
                    vstate.wake_state = "recording"
                elif not awaiting_followup:
                    vstate.wake_state = "listening"

                if not vad_wake.empty():
                    while not vad_wake.empty():
                        vad_wake.pop()
                    samples = np.concatenate(wake_buf[wake_onset_idx:]) if wake_started else np.array([], dtype=np.float32)
                    wake_buf.clear()
                    wake_started = False
                    vstate.wake_state = "transcribing"
                    text = transcribe_samples(samples)
                    if awaiting_followup:
                        awaiting_followup = False
                        if text:
                            vstate.pending_commands.put(text)
                    elif text and WAKE_PATTERN.search(text):
                        cleaned = WAKE_PATTERN.sub("", text).strip(" ,.!?")
                        if cleaned:
                            vstate.pending_commands.put(cleaned)
                        else:
                            awaiting_followup = True
                            followup_deadline = time.time() + 3.5
                    vstate.wake_state = "listening" if vstate.wake_enabled else "idle"

                if awaiting_followup and time.time() > followup_deadline:
                    awaiting_followup = False
        except Exception as exc:
            print(f"[mic] stream error, checking hotplug & retrying: {exc}", flush=True)
            auto_prefer_usb_devices()
            time.sleep(0.8)
        finally:
            if proc is not None:
                try:
                    proc.terminate()
                    proc.wait(timeout=1.5)
                except Exception:
                    proc.kill()


def capture_ptt_and_transcribe(max_wait_sec=5.0, max_record_sec=8.0) -> str:
    """Capture a push-to-talk utterance using pre-roll + Silero VAD v5 endpointing."""
    with mode_lock:
        # Clear any old queued frames, pre-load 450ms pre-roll so early syllables are never clipped!
        while not vstate.ptt_frames.empty():
            try:
                vstate.ptt_frames.get_nowait()
            except queue.Empty:
                break
        vad_ptt.reset()
        vstate.manual_stop.clear()
        vstate.ptt_active = True
        vstate.wake_state = "listening"

        all_frames = list(vstate.preroll)[-15:]  # ~480ms pre-roll before button tap
        for f in all_frames:
            vad_ptt.accept_waveform(f)

        speech_started = vad_ptt.is_speech_detected()
        first_speech_idx = 0 if speech_started else None
        start_ts = time.time()
        speech_detected_at_all = speech_started

        try:
            while not vstate.manual_stop.is_set():
                try:
                    frame = vstate.ptt_frames.get(timeout=0.1)
                except queue.Empty:
                    if time.time() - start_ts >= max_wait_sec and not speech_started:
                        break
                    continue

                all_frames.append(frame)
                vad_ptt.accept_waveform(frame)
                if vad_ptt.is_speech_detected():
                    if not speech_started:
                        speech_started = True
                        speech_detected_at_all = True
                        # Keep 220ms (~7 frames) BEFORE VAD onset so soft consonants ('wh-','h-','c-') are preserved!
                        first_speech_idx = max(0, len(all_frames) - 10)
                    vstate.wake_state = "recording"

                if not vad_ptt.empty():
                    while not vad_ptt.empty():
                        vad_ptt.pop()
                    break

                elapsed = time.time() - start_ts
                if not speech_started and elapsed >= max_wait_sec:
                    break
                if elapsed >= max_record_sec:
                    break

            vad_ptt.flush()
            while not vad_ptt.empty():
                vad_ptt.pop()
        finally:
            vstate.ptt_active = False

        vstate.wake_state = "transcribing"
        if speech_detected_at_all and first_speech_idx is not None:
            audio = np.concatenate(all_frames[first_speech_idx:])
        elif vstate.manual_stop.is_set() and len(all_frames) > 16:
            audio = np.concatenate(all_frames)
        else:
            audio = np.array([], dtype=np.float32)

        text = transcribe_samples(audio)
        vstate.wake_state = "listening" if vstate.wake_enabled else "idle"
        return text


def capture_camera_jpeg(width=320, height=240) -> bytes:
    now = time.time()
    if vstate.last_cam_bytes and (now - vstate.last_cam_ts) < 2.5:
        return vstate.last_cam_bytes
    with cam_lock:
        now = time.time()
        if vstate.last_cam_bytes and (now - vstate.last_cam_ts) < 2.5:
            return vstate.last_cam_bytes
        out_path = "/tmp/jarvis_cam_snap.jpg"
        for use_size in (True, False):
            cmd = ["ffmpeg", "-y", "-fflags", "nobuffer", "-flags", "low_delay", "-f", "v4l2"]
            if use_size:
                cmd += ["-video_size", "640x480"]
            cmd += [
                "-i",
                vstate.cam_device,
                "-vf",
                f"scale={width}:{height}",
                "-frames:v",
                "1",
                "-update",
                "1",
                "-q:v",
                "7",
                out_path,
            ]
            try:
                res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3.5)
                if res.returncode == 0 and os.path.exists(out_path):
                    with open(out_path, "rb") as f:
                        data = f.read()
                    vstate.last_cam_bytes = data
                    vstate.last_cam_ts = time.time()
                    return data
            except subprocess.TimeoutExpired:
                break
        auto_prefer_usb_devices()
    return b""


def synthesize_wav(text: str) -> bytes:
    clean = str(text or "").strip()
    if not clean:
        return b""
    buf = io.BytesIO()
    if piper_voice is not None:
        with wave.open(buf, "wb") as wf:
            piper_voice.synthesize_wav(clean, wf)
        return buf.getvalue()

    tmp_wav = "/tmp/jarvis_tts_espeak.wav"
    subprocess.run(["espeak-ng", "-v", "en-gb", "-w", tmp_wav, clean], check=False, timeout=10)
    if os.path.exists(tmp_wav):
        with open(tmp_wav, "rb") as f:
            return f.read()
    return b""


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _send_json(self, code: int, obj: dict):
        raw = json.dumps(obj).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
        except BrokenPipeError:
            pass

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw) if raw.strip() else {}

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/health":
            return self._send_json(
                200,
                {
                    "online": True,
                    "micDevice": vstate.mic_device,
                    "camDevice": vstate.cam_device,
                    "micGain": vstate.mic_gain_pct,
                    "sttEngine": "moonshine-base-en-int8",
                    "vadEngine": "silero-vad-v5",
                    "piperLoaded": piper_voice is not None,
                    "wakeEnabled": vstate.wake_enabled,
                    "wakeState": vstate.wake_state,
                },
            )
        if parsed.path == "/wake/poll":
            pending = None
            try:
                pending = vstate.pending_commands.get_nowait()
            except queue.Empty:
                pass
            return self._send_json(
                200,
                {
                    "online": True,
                    "wakeEnabled": vstate.wake_enabled,
                    "wakeState": vstate.wake_state,
                    "pendingText": pending,
                },
            )
        if parsed.path == "/camera/snapshot":
            qs = parse_qs(parsed.query)
            w = int(qs.get("w", ["320"])[0])
            h = int(qs.get("h", ["240"])[0])
            jpg = capture_camera_jpeg(width=w, height=h)
            if not jpg:
                return self._send_json(503, {"success": False, "error": "Camera unavailable"})
            try:
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(jpg)))
                self.end_headers()
                self.wfile.write(jpg)
            except BrokenPipeError:
                pass
            return
        self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        parsed = urlparse(self.path)
        body = self._read_json()

        if parsed.path == "/listen":
            text = capture_ptt_and_transcribe(
                max_wait_sec=float(body.get("maxWaitSec", 5.0)),
                max_record_sec=float(body.get("maxRecordSec", 8.0)),
            )
            return self._send_json(200, {"success": bool(text), "text": text})

        if parsed.path == "/listen/stop":
            vstate.manual_stop.set()
            return self._send_json(200, {"success": True})

        if parsed.path == "/wake":
            enabled = bool(body.get("enabled", False))
            vstate.wake_enabled = enabled
            if not enabled:
                vstate.wake_state = "idle"
            return self._send_json(200, {"success": True, "wakeEnabled": vstate.wake_enabled})

        if parsed.path == "/config":
            changed_mic = False
            if isinstance(body.get("manualSinkOverride"), bool):
                vstate.manual_sink_override = body["manualSinkOverride"]
            if body.get("autoDetect"):
                vstate.manual_sink_override = False
                auto_prefer_usb_devices(force_sink=True)
            if isinstance(body.get("micDevice"), str) and body["micDevice"].strip():
                new_mic = body["micDevice"].strip()
                if new_mic != vstate.mic_device:
                    vstate.mic_device = new_mic
                    changed_mic = True
            if isinstance(body.get("camDevice"), str) and body["camDevice"].strip():
                vstate.cam_device = body["camDevice"].strip()
                vstate.last_cam_bytes = b""
                vstate.last_cam_ts = 0.0
            if body.get("micGain") is not None:
                vstate.mic_gain_pct = max(0, min(100, int(body["micGain"])))
                apply_mic_gain(vstate.mic_device, vstate.mic_gain_pct)
            if changed_mic:
                vstate.mic_restart.set()
            return self._send_json(
                200,
                {
                    "success": True,
                    "micDevice": vstate.mic_device,
                    "camDevice": vstate.cam_device,
                    "micGain": vstate.mic_gain_pct,
                },
            )

        if parsed.path == "/tts":
            text = str(body.get("text", "")).strip()
            wav_bytes = synthesize_wav(text)
            if not wav_bytes:
                return self._send_json(400, {"success": False, "error": "Empty text"})
            est_sec = min(max(len(text.split()) * 0.36, 1.0), 9.0)
            vstate.tts_until = time.time() + est_sec
            if body.get("playOnPi"):
                tmp_play = "/tmp/jarvis_pi_play.wav"
                with open(tmp_play, "wb") as f:
                    f.write(wav_bytes)
                subprocess.Popen(["pw-play", tmp_play], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                return self._send_json(200, {"success": True, "playedOnPi": True})
            try:
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(wav_bytes)))
                self.end_headers()
                self.wfile.write(wav_bytes)
            except BrokenPipeError:
                pass
            return

        self._send_json(404, {"error": "Not found"})


if __name__ == "__main__":
    threading.Thread(target=hotplug_monitor_loop, daemon=True).start()
    t = threading.Thread(target=persistent_mic_loop, daemon=True)
    t.start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"[voice-daemon] Listening on http://{HOST}:{PORT}", flush=True)
    server.serve_forever()

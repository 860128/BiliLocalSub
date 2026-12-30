import gc
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx
import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

# ---------------------------------------------------------------------------
# Environment & Paths
# ---------------------------------------------------------------------------
BASE_DIR = Path(__file__).resolve().parent
CACHE_DIR = BASE_DIR / "cache"
CACHE_DIR.mkdir(parents=True, exist_ok=True)

VOXCPM_ROOT = Path(r"E:\VoxCPM")
DEFAULT_MODELSCOPE_CACHE = VOXCPM_ROOT / "cache" / "modelscope"
DEFAULT_HF_HOME = VOXCPM_ROOT / "cache" / "huggingface"

if "MODELSCOPE_CACHE" not in os.environ and DEFAULT_MODELSCOPE_CACHE.exists():
    os.environ["MODELSCOPE_CACHE"] = str(DEFAULT_MODELSCOPE_CACHE)
if "HF_HOME" not in os.environ and DEFAULT_HF_HOME.exists():
    os.environ["HF_HOME"] = str(DEFAULT_HF_HOME)
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")


def _resolve_asr_model_id() -> str:
    env_override = os.environ.get("BILI_ASR_MODEL_PATH", "").strip()
    if env_override:
        return env_override
    ms_cache = os.environ.get("MODELSCOPE_CACHE", "").strip()
    if ms_cache:
        candidate = Path(ms_cache) / "models" / "iic--SenseVoiceSmall" / "snapshots" / "master"
        if (candidate / "model.pt").exists():
            return str(candidate)
    if (DEFAULT_MODELSCOPE_CACHE / "models" / "iic--SenseVoiceSmall" / "snapshots" / "master" / "model.pt").exists():
        return str(DEFAULT_MODELSCOPE_CACHE / "models" / "iic--SenseVoiceSmall" / "snapshots" / "master")
    return "iic/SenseVoiceSmall"


ASR_MODEL_ID = _resolve_asr_model_id()
VAD_MODEL_ID = "fsmn-vad"

IDLE_UNLOAD_SECONDS = 180
MAX_SEG_MS = 25000
SPLIT_CHUNK_MS = 22000
MERGE_MAX_MS = 12000
MERGE_MAX_GAP_MS = 600
FALLBACK_CHUNK_MS = 20000

BILI_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/128.0.0.0 Safari/537.36"
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("bili_local_asr")

# ---------------------------------------------------------------------------
# GPU & Model Lifecycle Manager (Lazy Load + Auto Idle Unload)
# ---------------------------------------------------------------------------
import torch  # noqa: E402


def get_gpu_info() -> Tuple[bool, str]:
    try:
        if torch.cuda.is_available():
            return True, torch.cuda.get_device_name(0)
    except Exception:
        pass
    return False, "CPU"


class ModelManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.asr_model = None
        self.vad_model = None
        self.vad_unavailable = False
        self.last_used = 0.0
        self.active_jobs = 0
        self._started_reaper = False

    def start_reaper(self) -> None:
        if self._started_reaper:
            return
        self._started_reaper = True
        t = threading.Thread(target=self._reaper_loop, daemon=True)
        t.start()

    def _reaper_loop(self) -> None:
        while True:
            time.sleep(15)
            with self._lock:
                if (
                    (self.asr_model is not None or self.vad_model is not None)
                    and self.active_jobs == 0
                    and (time.time() - self.last_used) >= IDLE_UNLOAD_SECONDS
                ):
                    logger.info("Idle timeout reached (%ss); unloading ASR models to free VRAM.", IDLE_UNLOAD_SECONDS)
                    self._unload_locked()

    def is_loaded(self) -> bool:
        with self._lock:
            return self.asr_model is not None

    def touch(self) -> None:
        with self._lock:
            self.last_used = time.time()

    def ensure_loaded(self) -> Tuple[Any, Optional[Any]]:
        from funasr import AutoModel

        with self._lock:
            cuda_ok, gpu_name = get_gpu_info()
            device = "cuda:0" if cuda_ok else "cpu"

            if self.asr_model is None:
                logger.info("Loading SenseVoiceSmall from %s on %s (%s)...", ASR_MODEL_ID, device, gpu_name)
                self.asr_model = AutoModel(
                    model=ASR_MODEL_ID,
                    disable_update=True,
                    device=device,
                    log_level="ERROR",
                )
                logger.info("SenseVoiceSmall loaded.")

            if self.vad_model is None and not self.vad_unavailable:
                try:
                    logger.info("Loading VAD model (%s) on %s...", VAD_MODEL_ID, device)
                    self.vad_model = AutoModel(
                        model=VAD_MODEL_ID,
                        disable_update=True,
                        device=device,
                        log_level="ERROR",
                    )
                    logger.info("VAD model loaded.")
                except Exception as exc:
                    logger.warning("Failed to load fsmn-vad (%s); falling back to fixed chunking.", exc)
                    self.vad_unavailable = True
                    self.vad_model = None

            self.last_used = time.time()
            return self.asr_model, self.vad_model

    def _unload_locked(self) -> None:
        self.asr_model = None
        self.vad_model = None
        gc.collect()
        try:
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    def unload(self) -> bool:
        with self._lock:
            if self.active_jobs > 0:
                return False
            self._unload_locked()
            logger.info("ASR models unloaded manually; VRAM released.")
            return True


model_manager = ModelManager()
gpu_job_lock = threading.Lock()
jobs_lock = threading.Lock()
jobs: Dict[str, Dict[str, Any]] = {}

# ---------------------------------------------------------------------------
# Cache & Audio Helpers
# ---------------------------------------------------------------------------
def _safe_id(val: Any) -> str:
    return re.sub(r"[^A-Za-z0-9_-]", "", str(val or ""))


def cache_path(bvid: str, cid: str) -> Path:
    return CACHE_DIR / f"{_safe_id(bvid)}_{_safe_id(cid)}.json"


def load_cache(bvid: str, cid: str) -> Optional[Dict[str, Any]]:
    if not bvid or not cid:
        return None
    p = cache_path(bvid, cid)
    if not p.exists():
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.warning("Failed to read cache %s: %s", p, exc)
        return None


def save_cache(bvid: str, cid: str, data: Dict[str, Any]) -> None:
    if not bvid or not cid:
        return
    p = cache_path(bvid, cid)
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(p)


def count_cached() -> int:
    return sum(1 for _ in CACHE_DIR.glob("*.json"))


def strip_sensevoice_tags(text: str) -> str:
    cleaned = re.sub(r"<\|[^|]*\|>", "", str(text or ""))
    # Also strip common SenseVoice emotion/event emoji tokens if emitted
    cleaned = re.sub(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]+", "", cleaned)
    return cleaned.strip()


def normalize_segments(raw_segments: List[List[int]], total_ms: int) -> List[Tuple[int, int]]:
    valid: List[Tuple[int, int]] = []
    for seg in raw_segments:
        if len(seg) < 2:
            continue
        s, e = int(seg[0]), int(seg[1])
        s = max(0, min(s, total_ms))
        e = max(s, min(e, total_ms))
        if e - s >= 150:
            valid.append((s, e))

    if not valid:
        return [(s, min(s + FALLBACK_CHUNK_MS, total_ms)) for s in range(0, total_ms, FALLBACK_CHUNK_MS) if total_ms - s >= 150]

    # Merge very short adjacent segments while staying under MERGE_MAX_MS
    merged: List[Tuple[int, int]] = []
    for s, e in valid:
        if not merged:
            merged.append((s, e))
            continue
        ps, pe = merged[-1]
        if (s - pe) <= MERGE_MAX_GAP_MS and (e - ps) <= MERGE_MAX_MS:
            merged[-1] = (ps, e)
        else:
            merged.append((s, e))

    # Split any overly long segment (> MAX_SEG_MS) into <= SPLIT_CHUNK_MS sub-chunks
    final: List[Tuple[int, int]] = []
    for s, e in merged:
        if (e - s) <= MAX_SEG_MS:
            final.append((s, e))
        else:
            cur = s
            while cur < e:
                nxt = min(cur + SPLIT_CHUNK_MS, e)
                if nxt - cur >= 150:
                    final.append((cur, nxt))
                cur = nxt
    return final


def read_wav_16k_mono(wav_path: Path) -> Tuple[np.ndarray, int]:
    with wave.open(str(wav_path), "rb") as wf:
        sr = wf.getframerate()
        ch = wf.getnchannels()
        n = wf.getnframes()
        raw = wf.readframes(n)
    audio = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if ch > 1:
        audio = audio.reshape(-1, ch).mean(axis=1)
    return audio, sr


def fetch_audio_stream_url(client: httpx.Client, bvid: str, cid: str) -> Tuple[str, str]:
    headers = {"User-Agent": BILI_UA, "Referer": f"https://www.bilibili.com/video/{bvid}/"}
    resolved_cid = str(cid or "").strip()

    if not resolved_cid:
        r = client.get(
            "https://api.bilibili.com/x/web-interface/view",
            params={"bvid": bvid},
            headers=headers,
        )
        r.raise_for_status()
        payload = r.json()
        if payload.get("code") != 0 or not payload.get("data"):
            raise RuntimeError(f"B站视频信息获取失败: {payload.get('message')}")
        resolved_cid = str(payload["data"]["cid"])

    r = client.get(
        "https://api.bilibili.com/x/player/playurl",
        params={"bvid": bvid, "cid": resolved_cid, "qn": 64, "fnval": 16},
        headers=headers,
    )
    r.raise_for_status()
    payload = r.json()
    if payload.get("code") != 0 or not payload.get("data"):
        raise RuntimeError(f"B站音频地址获取失败: {payload.get('message')}")

    data = payload["data"]
    dash_audio = (data.get("dash") or {}).get("audio") or []
    if dash_audio:
        dash_audio.sort(key=lambda x: x.get("bandwidth", 10**12))
        return dash_audio[0]["baseUrl"], resolved_cid

    durl = data.get("durl") or []
    if durl:
        return durl[0]["url"], resolved_cid

    raise RuntimeError("未找到可用的 B站音频流地址")


def download_audio(client: httpx.Client, url: str, bvid: str, dest: Path) -> None:
    headers = {"User-Agent": BILI_UA, "Referer": f"https://www.bilibili.com/video/{bvid}/"}
    with client.stream("GET", url, headers=headers) as resp:
        resp.raise_for_status()
        with open(dest, "wb") as f:
            for chunk in resp.iter_bytes(chunk_size=131072):
                if chunk:
                    f.write(chunk)


def convert_to_wav16k(src: Path, dst: Path) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("系统未找到 ffmpeg，请先安装 ffmpeg 并加入 PATH")
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(src), "-vn", "-ar", "16000", "-ac", "1", "-f", "wav", str(dst),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="ignore")
    if proc.returncode != 0 or not dst.exists():
        raise RuntimeError(f"ffmpeg 转码失败: {proc.stderr.strip()[:300]}")


# ---------------------------------------------------------------------------
# Background Transcription Worker
# ---------------------------------------------------------------------------
def update_job(job_id: str, **kwargs: Any) -> None:
    with jobs_lock:
        if job_id in jobs:
            jobs[job_id].update(kwargs)


def run_transcription_job(
    job_id: str,
    bvid: str,
    cid: str,
    title: str,
    audio_url: str,
    language: str,
) -> None:
    t0 = time.time()
    tmp_dir: Optional[Path] = None
    try:
        update_job(job_id, status="running", stage="排队等待显卡...", progress=3)
        with gpu_job_lock:
            with model_manager._lock:
                model_manager.active_jobs += 1
            try:
                tmp_dir = Path(tempfile.mkdtemp(prefix="bili_asr_"))
                raw_audio = tmp_dir / "source_audio.m4s"
                wav_path = tmp_dir / "audio_16k.wav"

                # 1. Download pure audio (lightweight, domestic direct)
                update_job(job_id, stage="正在下载纯音频流...", progress=6)
                with httpx.Client(timeout=httpx.Timeout(30.0, read=120.0), follow_redirects=True) as client:
                    downloaded = False
                    resolved_cid = str(cid or "").strip()

                    if audio_url:
                        try:
                            download_audio(client, audio_url, bvid, raw_audio)
                            if raw_audio.exists() and raw_audio.stat().st_size > 1024:
                                downloaded = True
                        except Exception as exc:
                            logger.warning("Provided audio_url failed (%s); falling back to playurl API.", exc)

                    if not downloaded:
                        fallback_url, resolved_cid = fetch_audio_stream_url(client, bvid, resolved_cid)
                        cid = resolved_cid
                        download_audio(client, fallback_url, bvid, raw_audio)

                # 2. Convert to 16 kHz mono WAV
                update_job(job_id, stage="正在转换音频格式 (16kHz)...", progress=14)
                convert_to_wav16k(raw_audio, wav_path)
                waveform, sr = read_wav_16k_mono(wav_path)
                total_ms = int(len(waveform) / sr * 1000)
                if total_ms < 200:
                    raise RuntimeError("音频时长过短或为空")

                # 3. Lazy-load ASR + VAD models on RTX 4070
                update_job(job_id, stage="正在加载本地显卡识别模型...", progress=18)
                asr_model, vad_model = model_manager.ensure_loaded()

                # 4. Speech segmentation via fsmn-vad (or fixed 20s fallback)
                update_job(job_id, stage="正在切分语音段落...", progress=24)
                raw_segs: List[List[int]] = []
                if vad_model is not None:
                    try:
                        vad_res = vad_model.generate(input=str(wav_path))
                        if vad_res and isinstance(vad_res, list) and "value" in vad_res[0]:
                            raw_segs = vad_res[0]["value"] or []
                    except Exception as exc:
                        logger.warning("VAD failed (%s); using fixed chunks.", exc)
                        raw_segs = []

                segments = normalize_segments(raw_segs, total_ms)
                total_segs = len(segments)
                logger.info("[%s] %d segments for %.1fs audio (lang=%s)", bvid, total_segs, total_ms / 1000.0, language)

                # 5. Transcribe each segment with SenseVoiceSmall
                subtitles: List[Dict[str, Any]] = []
                valid_lang = language if language in {"auto", "zh", "en", "yue", "ja", "ko", "nospeech"} else "auto"

                for idx, (s_ms, e_ms) in enumerate(segments, start=1):
                    s_idx = int(s_ms * sr / 1000)
                    e_idx = int(e_ms * sr / 1000)
                    chunk = waveform[s_idx:e_idx]
                    if chunk.size < int(sr * 0.15):
                        continue

                    pct = 25 + int((idx - 1) / max(total_segs, 1) * 70)
                    update_job(
                        job_id,
                        stage=f"显卡极速识别中 ({idx}/{total_segs})...",
                        progress=pct,
                    )

                    res = asr_model.generate(
                        input=chunk,
                        cache={},
                        language=valid_lang,
                        use_itn=True,
                        batch_size_s=60,
                    )
                    raw_text = ""
                    if res and isinstance(res, list) and isinstance(res[0], dict):
                        raw_text = str(res[0].get("text") or "")
                    clean = strip_sensevoice_tags(raw_text)
                    if clean:
                        subtitles.append({
                            "from": round(s_ms / 1000.0, 2),
                            "to": round(e_ms / 1000.0, 2),
                            "content": clean,
                        })

                elapsed = round(time.time() - t0, 2)
                full_text = "\n".join(item["content"] for item in subtitles)
                result = {
                    "bvid": bvid,
                    "cid": cid,
                    "title": title,
                    "language": valid_lang,
                    "duration_sec": round(total_ms / 1000.0, 2),
                    "elapsed_sec": elapsed,
                    "model": "SenseVoiceSmall (本地 RTX)",
                    "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "subtitles": subtitles,
                    "full_text": full_text,
                }
                save_cache(bvid, cid, result)
                model_manager.touch()

                logger.info(
                    "[%s] Done in %.2fs -> %d lines, %d chars",
                    bvid, elapsed, len(subtitles), len(full_text),
                )
                update_job(
                    job_id,
                    status="done",
                    stage=f"识别完成（耗时 {elapsed}s）",
                    progress=100,
                    **result,
                )
            finally:
                with model_manager._lock:
                    model_manager.active_jobs = max(0, model_manager.active_jobs - 1)
                    model_manager.last_used = time.time()
    except Exception as exc:
        logger.exception("Transcription job %s failed", job_id)
        update_job(
            job_id,
            status="error",
            stage="识别失败",
            error=str(exc),
            elapsed_sec=round(time.time() - t0, 2),
        )
    finally:
        if tmp_dir and tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)


# ---------------------------------------------------------------------------
# FastAPI App
# ---------------------------------------------------------------------------
app = FastAPI(title="BiliLocalSub ASR Server", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.on_event("startup")
def on_startup() -> None:
    model_manager.start_reaper()
    cuda_ok, gpu_name = get_gpu_info()
    logger.info("BiliLocalSub server ready on http://127.0.0.1:18765 | GPU=%s (CUDA=%s)", gpu_name, cuda_ok)
    logger.info("ASR model path: %s", ASR_MODEL_ID)


class TranscribeRequest(BaseModel):
    bvid: str
    cid: Optional[str] = ""
    title: Optional[str] = ""
    audio_url: Optional[str] = ""
    language: Optional[str] = "auto"
    force: Optional[bool] = False


@app.get("/api/health")
def api_health() -> Dict[str, Any]:
    cuda_ok, gpu_name = get_gpu_info()
    return {
        "ok": True,
        "gpu": gpu_name,
        "cuda": cuda_ok,
        "model": "SenseVoiceSmall",
        "model_path": ASR_MODEL_ID,
        "model_loaded": model_manager.is_loaded(),
        "cached_count": count_cached(),
    }


@app.get("/api/cache/{bvid}/{cid}")
def api_get_cache(bvid: str, cid: str) -> Dict[str, Any]:
    data = load_cache(bvid, cid)
    if not data:
        return {"found": False}
    return {"found": True, **data}


@app.post("/api/transcribe")
def api_transcribe(req: TranscribeRequest) -> Dict[str, Any]:
    bvid = req.bvid.strip()
    cid = str(req.cid or "").strip()
    if not bvid:
        raise HTTPException(status_code=400, detail="缺少 bvid")

    if not req.force and cid:
        cached = load_cache(bvid, cid)
        if cached:
            return {"job_id": "cached", "status": "done", "cached": True, **cached}

    job_id = uuid.uuid4().hex[:12]
    with jobs_lock:
        jobs[job_id] = {
            "job_id": job_id,
            "bvid": bvid,
            "cid": cid,
            "status": "queued",
            "stage": "已加入识别队列...",
            "progress": 1,
            "subtitles": [],
            "full_text": "",
            "elapsed_sec": 0,
            "error": None,
        }

    t = threading.Thread(
        target=run_transcription_job,
        args=(job_id, bvid, cid, req.title or "", req.audio_url or "", req.language or "auto"),
        daemon=True,
    )
    t.start()
    return {"job_id": job_id, "status": "queued", "cached": False}


@app.get("/api/job/{job_id}")
def api_job_status(job_id: str) -> Dict[str, Any]:
    with jobs_lock:
        job = jobs.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="任务不存在")
    return dict(job)


@app.post("/api/unload")
def api_unload() -> Dict[str, Any]:
    ok = model_manager.unload()
    if not ok:
        return {"ok": False, "message": "当前有识别任务正在运行，请稍后再试"}
    return {"ok": True, "model_loaded": False, "message": "已释放显卡显存"}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=18765, log_level="info")

"""黑屏检测：每个视频抽几帧，缩成 64x36 灰度看亮度。

实测（2026-12-10）：
  - 没拿到画面的录像：每帧亮度均值 ≈5、标准差 ≈5（全黑，只剩时间水印那点起伏），码率 10~15 kbps
  - 夜里最暗的正常画面（影棚 cam2 凌晨）：均值 ≈30、标准差 ≈8；白天 100~135 / 50~60
所以「均值 < 15 且 标准差 < 8」算黑帧，留了一倍余量；另外标准差 < 2.5 的（灰屏/绿屏这类纯色无信号）也算。

只抽 6 帧，一个文件 1~2 秒，结果按文件路径存 video_checks，不重复跑。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import subprocess
import time
from datetime import datetime

import numpy as np
from sqlalchemy import select
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.session import SessionLocal
from app.models.sample import Sample
from app.models.task import Task
from app.models.video_check import VideoCheck
from app.services.media_resolver import PathTraversalError, resolve_nas_path

_logger = logging.getLogger(__name__)

N_FRAMES = 6
W, H = 64, 36
DARK_MEAN, DARK_STD, FLAT_STD = 15.0, 8.0, 2.5
#: 最近这么久内还在改的文件当作「还在录」，读不出来也先不下结论
RECORDING_GRACE_S = 15 * 60

_inflight: set[str] = set()
_queue: list[str] = []
_runner: asyncio.Task | None = None


def _ffprobe_duration(p: str) -> float | None:
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p],
                       capture_output=True, text=True, timeout=120)
    try:
        return float(r.stdout.strip())
    except ValueError:
        return None


def _frame_stats(p: str, t: float) -> tuple[float, float] | None:
    r = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.1f}", "-i", p, "-frames:v", "1",
                        "-vf", f"scale={W}:{H}", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                       capture_output=True, timeout=120)
    if len(r.stdout) < W * H:
        return None
    a = np.frombuffer(r.stdout[: W * H], dtype=np.uint8).astype(np.float32)
    return float(a.mean()), float(a.std())


def is_dark(mean: float, std: float) -> bool:
    return (mean < DARK_MEAN and std < DARK_STD) or std < FLAT_STD


def probe_file(rel: str) -> dict | None:
    """同步、慢（NAS + ffmpeg），放线程里跑。返回 None = 还在录，先别存。"""
    try:
        p = resolve_nas_path(rel)
    except PathTraversalError:
        return {"verdict": "broken", "error": "路径越界"}
    try:
        st = os.stat(p)
    except OSError:
        return {"verdict": "broken", "error": "文件不存在"}
    recording = time.time() - st.st_mtime < RECORDING_GRACE_S
    d = _ffprobe_duration(p)
    if not d or d <= 0:
        return None if recording else {"verdict": "broken", "file_size": st.st_size, "error": "读不出时长（文件没写完或损坏）"}
    frames: list[list[float]] = []
    dark = 0
    for i in range(N_FRAMES):
        t = d * (i + 0.5) / N_FRAMES
        s = _frame_stats(p, t)
        if s is None:
            continue
        frames.append([round(t, 1), round(s[0], 1), round(s[1], 1)])
        dark += is_dark(*s)
    if not frames:
        return None if recording else {"verdict": "broken", "file_size": st.st_size, "duration_sec": int(d), "error": "一帧都解不出来"}
    verdict = "ok" if dark == 0 else "blank" if dark == len(frames) else "partial"
    if recording and verdict != "ok":
        return None  # 还在录，可能刚接上/刚断，录完再说
    return {"verdict": verdict, "file_size": st.st_size, "duration_sec": int(d), "dark_frames": dark,
            "sampled": len(frames), "frames": json.dumps(frames)}


async def _save(rel: str, res: dict) -> None:
    row = {"path": rel, "file_size": res.get("file_size"), "verdict": res["verdict"],
           "dark_frames": res.get("dark_frames", 0), "sampled": res.get("sampled", 0),
           "duration_sec": res.get("duration_sec"), "frames": res.get("frames"),
           "error": (res.get("error") or None), "checked_at": datetime.now()}
    stmt = mysql_insert(VideoCheck).values(**row)
    stmt = stmt.on_duplicate_key_update(**{k: stmt.inserted[k] for k in row if k != "path"})
    async with SessionLocal() as db:
        await db.execute(stmt)
        await db.commit()


def _concurrency() -> int:
    # 白天 9~19 点服务器留给标注，只开 1 路
    return 1 if 9 <= datetime.now().hour < 19 else 3


async def check_paths(paths: list[str]) -> dict[str, str]:
    """直接查一批（脚本补跑用）。返回 {path: verdict}，还在录的不在里面。"""
    sem = asyncio.Semaphore(_concurrency())
    out: dict[str, str] = {}

    async def one(rel: str) -> None:
        async with sem:
            try:
                res = await asyncio.to_thread(probe_file, rel)
            except Exception as e:  # noqa: BLE001
                _logger.warning("video check %s failed: %s", rel, e)
                return
            if res is None:
                return
            await _save(rel, res)
            out[rel] = res["verdict"]

    await asyncio.gather(*(one(p) for p in paths))
    return out


async def _drain() -> None:
    global _runner
    try:
        while _queue:
            batch = [_queue.pop(0) for _ in range(min(len(_queue), 12))]
            await check_paths(batch)
            for p in batch:
                _inflight.discard(p)
    finally:
        _inflight.difference_update(_queue)
        _queue.clear()
        _runner = None


def enqueue(paths: list[str]) -> int:
    global _runner
    new = [p for p in paths if p not in _inflight]
    for p in new:
        _inflight.add(p)
        _queue.append(p)
    if _queue and _runner is None:
        _runner = asyncio.create_task(_drain())
    return len(new)


async def sample_video_health(db: AsyncSession, sample_id: int) -> dict:
    """工作台用：这个样本 cam1/cam2/cam3 各自的检测结果；没查过的排进后台队列。"""
    r = (await db.execute(
        select(Sample.video_cam1_path, Sample.video_cam2_path, Sample.video_cam3_path).where(Sample.id == sample_id)
    )).first()
    if not r:
        return {}
    paths = [p for p in r if p]
    checks = {c.path: c for c in (await db.execute(select(VideoCheck).where(VideoCheck.path.in_(paths)))).scalars()} if paths else {}
    missing = [p for p in paths if p not in checks]
    if missing:
        enqueue(missing)
    out = {}
    for slot, p in zip(("cam1", "cam2", "cam3"), r):
        if p:
            c = checks.get(p)
            out[slot] = ({"verdict": c.verdict, "dark": c.dark_frames, "sampled": c.sampled, "error": c.error}
                         if c else {"verdict": "pending"})
    return out


async def project_video_health(db: AsyncSession, project_id: int) -> dict:
    """项目里每个样本每一路的检测结果；没查过的放进后台队列，前端过一会儿再拉。"""
    rows = (await db.execute(
        select(Sample.id, Sample.video_cam1_path, Sample.video_cam2_path, Sample.video_cam3_path)
        .join(Task, Task.sample_id == Sample.id)
        .where(Task.project_id == project_id)
    )).all()
    paths = {p for r in rows for p in r[1:] if p}
    checks: dict[str, VideoCheck] = {}
    plist = list(paths)
    for i in range(0, len(plist), 500):
        for c in (await db.execute(select(VideoCheck).where(VideoCheck.path.in_(plist[i:i + 500])))).scalars():
            checks[c.path] = c
    missing = [p for p in plist if p not in checks]
    queued = enqueue(sorted(missing)) if missing else 0
    by_sample: dict[str, dict] = {}
    for sid, *cams in rows:
        d = {}
        for slot, p in zip(("cam1", "cam2", "cam3"), cams):
            if not p:
                continue
            c = checks.get(p)
            d[slot] = (
                {"verdict": c.verdict, "dark": c.dark_frames, "sampled": c.sampled, "error": c.error}
                if c else {"verdict": "pending"}
            )
        if d:
            by_sample[str(sid)] = d
    return {"by_sample": by_sample, "pending": len(missing), "queued": queued}

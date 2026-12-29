"""把「跨机位另一视角」补挂给同一天别的采集机录的样本（双向：室内 ↔ 户外/公共区）。

## 要解决什么

1. 室内电脑录到的样本（如博朗旺 1/2 号机 cam1~6）：
   如果狗狗跑到户外公共区活动、但蓝牙暂时还没漫游切走，室内画面是空笼子，
   需要把同小时户外 3 号机的 cam7 挂到「视角2」（带精确 offset_ms 对齐）。
2. 户外电脑录到的样本（如博朗旺 3 号机 cam7）：
   如果狗狗回到室内笼子、但蓝牙暂时还没切回室内，户外画面是空院子，
   需要把同小时该狗固定笼位（cam1~6）的室内画面挂到「视角2」（同样带 offset_ms 对齐）。
3. 兼容深圳雷诺狗场（1 号机 cam1~3 补挂 2 号机 cam7）。
"""

from __future__ import annotations

import logging
import os
import re

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.media_file import MediaFile, MediaFileType
from app.models.sample import Sample
from app.services import site_layout

_logger = logging.getLogger("smart-label.shared_cam")

# multicam_20260920_000016301 → 日期 20260920、时刻 000016301（HHMMSSmmm）
_SESSION_RE = re.compile(r"_(\d{8})_(\d{2})(\d{2})(\d{2})(\d{3})")
_SLOTS = ("cam1", "cam2", "cam3")


def session_start_ms(path_or_key: str) -> int | None:
    """文件名里那段开机时刻 → 当天的第几毫秒。认不出来 None，不猜。"""
    m = _SESSION_RE.search(path_or_key or "")
    if not m:
        return None
    _d, hh, mm, ss, ms = m.groups()
    return ((int(hh) * 60 + int(mm)) * 60 + int(ss)) * 1000 + int(ms)


def _day_dir(path: str | None) -> str:
    return os.path.dirname(path or "")


def _paths(s: Sample) -> list[str | None]:
    return [s.video_cam1_path, s.video_cam2_path, s.video_cam3_path]


def _free_slot(s: Sample) -> str | None:
    for slot, p in zip(_SLOTS, _paths(s)):
        if not p:
            return slot
    return None


_CAM_MAPS: dict[str, dict[int, int]] = {}  # plan() 开头从机位核对表载入：session → {文件名 cam 号: 实际几号间}


def _real_cam_of(path: str) -> int | None:
    """这一路实际拍的是几号间：机位核对页纠正过就按纠正，否则按文件名。
    **不能直接用文件名的 camN**：摄像头重插后文件名会错位（博朗旺 12-01 文件名 cam2 拍的是 3 号间），
    按文件名补挂，小七的样本就挂上了隔壁平安的画面"""
    cam, _imu = site_layout.parse_cam_imu(path)
    if cam is None:
        return None
    m = _SESSION_RE.search(os.path.basename(path or ""))
    if m:
        key = f"multicam_{m.group(1)}_{m.group(2)}{m.group(3)}{m.group(4)}{m.group(5)}"
        return _CAM_MAPS.get(key, {}).get(cam, cam)
    return cam


def _sample_cams(s: Sample) -> set[int]:
    cams: set[int] = set()
    for slot, p in zip(_SLOTS, _paths(s)):
        if not p:
            continue
        v = (s.video_cams or {}).get(slot)
        cam = int(v) if v is not None else _real_cam_of(p)
        if cam is not None:
            cams.add(cam)
    return cams


def _pick_best(
    mine: int,
    mine_dur: int | None,
    cands: list[tuple[int, str, int | None]],
) -> tuple[int, str, float | None] | None:
    """从候选列表里挑时间最重叠的一路 → (start_ms, path, coverage) 或 None。"""
    best = None
    for start, path, pdur in cands:
        if mine_dur is not None and pdur is not None:
            overlap = min(mine + mine_dur, start + pdur) - max(mine, start)
            cov: float | None = max(0.0, overlap / mine_dur)
            score = cov
        else:
            # 缺时长（如磁盘上未入库的独立 cam7_raw.mp4）按开机时刻最接近挑
            cov = None
            score = -abs(start - mine)
        # 优先选有覆盖率且重叠高的；都缺时长时选时间差最小的
        key = (1 if cov is not None else 0, score, -abs(start - mine))
        if best is None or key > best[0]:
            best = (key, start, path, cov)
    if best is None:
        return None
    _k, start, path, cov = best
    gap = start - mine
    if cov is not None and cov < 0.02:
        return None
    if cov is None and abs(gap) > 30 * 60 * 1000:
        return None
    return start, path, cov


def _scan_dir_videos(nas_root: str, rel_day_dir: str) -> list[tuple[int, int, str]]:
    """扫磁盘上这一天目录里的所有 mp4 → [(cam_idx, start_ms, rel_path), ...]。"""
    full_dir = os.path.join(nas_root, rel_day_dir)
    if not os.path.isdir(full_dir):
        return []
    out: list[tuple[int, int, str]] = []
    try:
        names = sorted(os.listdir(full_dir))
    except OSError:
        return []
    for fname in names:
        if not fname.lower().endswith(".mp4"):
            continue
        cam, _imu = site_layout.parse_cam_imu(fname)
        start = session_start_ms(fname)
        if cam is None or start is None:
            continue
        rel_path = os.path.join(rel_day_dir, fname).replace("\\", "/")
        out.append((_real_cam_of(rel_path), start, rel_path))
    return out


async def plan(db: AsyncSession, day_dir: str | None = None) -> dict:
    """算出「哪些样本该补挂哪一路（室内补户外 cam7 / 户外补室内笼位）、偏移多少」。不写库。"""
    rows = (await db.execute(select(Sample))).scalars().all()
    nas_root = settings.nas_root
    from app.services import cam_map_service  # 函数内导入，避免循环导入
    _CAM_MAPS.clear()
    _CAM_MAPS.update(await cam_map_service.mappings_by_session(db))

    # 按 (day_dir, cam_idx) 汇总该天该机位的全部可用视频：(start_ms, path, dur_ms)
    # 同一天同一场同一机位可能有多份配对文件名（cam7_imu9 / cam7_imu11 / cam7_raw），
    # 画面完全一样，按 (day_dir, cam_idx, start_ms) 去重，优先留不带 imu 的 _raw.mp4。
    by_dir_cam: dict[tuple[str, int], dict[int, tuple[str, int | None]]] = {}
    relevant_dirs: set[str] = set()

    def _register(d: str, cam: int, start: int, path: str, dur: int | None) -> None:
        bucket = by_dir_cam.setdefault((d, cam), {})
        prev = bucket.get(start)
        _, cur_imu = site_layout.parse_cam_imu(path)
        if prev is None:
            bucket[start] = (path, dur)
        else:
            prev_path, prev_dur = prev
            _, prev_imu = site_layout.parse_cam_imu(prev_path)
            # 优先保留无 imu 后缀的公共文件名，或补齐时长
            prefer_new = (prev_imu is not None and cur_imu is None)
            chosen_path = path if prefer_new else prev_path
            chosen_dur = dur if dur is not None else prev_dur
            bucket[start] = (chosen_path, chosen_dur)

    for s in rows:
        own = s.video_cam1_path
        if not own:
            continue
        d = _day_dir(own)
        site = site_layout.site_of(s.sample_code, d, own)
        if not site or not site_layout.has_private_rooms(site):
            continue
        if not site_layout.LAYOUT.get(site, {}).get("public_cams"):
            continue
        if day_dir and d != day_dir and os.path.basename(d) != day_dir:
            continue
        relevant_dirs.add(d)
        dur = int(s.video_duration_sec * 1000) if s.video_duration_sec else None
        for p in _paths(s):
            if not p:
                continue
            cam = _real_cam_of(p)  # 候选池按实际房间登记
            start = session_start_ms(p)
            if cam is not None and start is not None:
                _register(_day_dir(p), cam, start, p, dur)

    # 同步扫描 NAS 磁盘：把未入库的独立 cam7_raw.mp4（某小时无蓝牙漫游到户外时只有视频无 CSV）
    # 以及同小时其他室内笼位视频也纳入候选池
    for d in sorted(relevant_dirs):
        for cam, start, rel_path in _scan_dir_videos(nas_root, d):
            _register(d, cam, start, rel_path, None)

    items: list[dict] = []
    skipped: dict[str, int] = {}

    def skip(why: str) -> None:
        skipped[why] = skipped.get(why, 0) + 1

    for s in rows:
        own = s.video_cam1_path
        if not own:
            continue
        d = _day_dir(own)
        if day_dir and d != day_dir and os.path.basename(d) != day_dir:
            continue
        site = site_layout.site_of(s.sample_code, d, own)
        if not site or not site_layout.has_private_rooms(site):
            continue
        lay = site_layout.LAYOUT.get(site, {})
        pub_cams: set[int] = set(lay.get("public_cams") or ())
        if not pub_cams:
            continue

        mine = session_start_ms(own)
        if mine is None:
            skip("认不出这份样本的开机时刻")
            continue
        slot = _free_slot(s)
        if slot is None:
            skip("三个槽位都满了")
            continue

        existing_cams = _sample_cams(s)
        mine_dur = int(s.video_duration_sec * 1000) if s.video_duration_sec else None
        has_pub = bool(existing_cams & pub_cams)

        # 方向 1：室内样本缺户外/公共区 cam7 → 补挂公共区
        if not has_pub:
            cands: list[tuple[int, str, int | None]] = []
            for pc in sorted(pub_cams):
                for st, (pth, pdur) in (by_dir_cam.get((d, pc)) or {}).items():
                    cands.append((st, pth, pdur))
            if not cands:
                skip("这一天没有公共区/户外视频")
                continue
            picked = _pick_best(mine, mine_dur, cands)
            if picked is None:
                skip("同小时没有匹配的公共区/户外视频")
                continue
            start, path, cov = picked
            items.append({
                "sample_id": s.id,
                "sample_code": s.sample_code,
                "slot": slot,
                "path": path,
                "offset_ms": start - mine,
                "coverage": None if cov is None else round(cov, 4),
                "own_start_ms": mine,
                "public_start_ms": start,
                "direction": "indoor_to_outdoor",
            })
            continue

        # 方向 2：户外 cam7 样本缺该狗的室内单间 → 补挂该狗固定笼位（cam1~6）
        imu = site_layout.imu_of(s.sample_code)
        own_room = (lay.get("imu", {}).get(imu) or (None, None))[0] if imu is not None else None
        if own_room is None:
            skip("已经有公共区且无对应室内单间")
            continue
        if own_room in existing_cams:
            skip("已有室内+户外双视角")
            continue
        cands = [
            (st, pth, pdur)
            for st, (pth, pdur) in (by_dir_cam.get((d, own_room)) or {}).items()
        ]
        if not cands:
            skip("这一天没有对应室内单间视频")
            continue
        picked = _pick_best(mine, mine_dur, cands)
        if picked is None:
            skip("同小时没有匹配的室内单间视频")
            continue
        start, path, cov = picked
        items.append({
            "sample_id": s.id,
            "sample_code": s.sample_code,
            "slot": slot,
            "path": path,
            "offset_ms": start - mine,
            "coverage": None if cov is None else round(cov, 4),
            "own_start_ms": mine,
            "public_start_ms": start,
            "direction": "outdoor_to_indoor",
        })

    items.sort(key=lambda x: x["sample_code"] or "")
    return {
        "items": items,
        "skipped": skipped,
        "day_dirs": sorted(relevant_dirs),
    }


async def apply(db: AsyncSession, day_dir: str | None = None) -> dict:
    """真写库：按 plan() 的结果挂上跨机另一视角，记下偏移，并确保 media_files 有记录。"""
    p = await plan(db, day_dir)
    if not p["items"]:
        return {"attached": 0, "skipped": p["skipped"]}

    cols = {"cam1": "video_cam1_path", "cam2": "video_cam2_path", "cam3": "video_cam3_path"}
    needed_paths = {it["path"] for it in p["items"]}
    existing_media = set(
        (await db.execute(select(MediaFile.relative_path).where(MediaFile.relative_path.in_(needed_paths)))).scalars().all()
    )

    n = 0
    for it in p["items"]:
        s = await db.get(Sample, it["sample_id"])
        if s is None:
            continue
        path = it["path"]
        setattr(s, cols[it["slot"]], path)
        if s.video_cams:
            # 人工核对过的样本：新挂的这一路也记下实际房间，不然别处按文件名算又会错
            real = _real_cam_of(path)
            if real is not None:
                s.video_cams = {**s.video_cams, it["slot"]: real}
        offsets = dict(s.video_offsets_ms or {})
        offsets[it["slot"]] = int(it["offset_ms"])
        s.video_offsets_ms = offsets
        if path not in existing_media:
            db.add(
                MediaFile(
                    file_type=MediaFileType.raw_video,
                    relative_path=path,
                    content_type="video/mp4",
                )
            )
            existing_media.add(path)
        n += 1
    await db.commit()
    _logger.info("双向补挂跨机视角：%d 份样本", n)
    return {"attached": n, "skipped": p["skipped"]}

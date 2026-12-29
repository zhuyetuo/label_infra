"""小规模盲标黄金集 API：独立于 AI 预标注项目，零模型先验提示，用于测定真实 P / R。"""
from __future__ import annotations

import asyncio
import json
import random
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.app_delivery import _VID_TS_RE, _sign_video
from app.core.config import settings
from app.core.deps import get_current_user
from app.db.session import get_db
from app.schemas.envelope import ok
from app.models.session_cam_map import SessionCamMap
from app.services import app_delivery_service as svc

router = APIRouter(prefix="/blind-gold", tags=["blind-gold"])

_TZ_CN = timezone(timedelta(hours=8))
_META_DIR = Path(settings.nas_root) / "_smart_label_meta" / "blind_gold"
_SLOTS_FILE = _META_DIR / "slots.json"
_CACHE_DIR = Path(settings.nas_root) / "_smart_label_meta" / "app_delivery"

# 首批预置的 5 个代表性高活跃黄金盲标时段（覆盖双场地 + 小/中/大体型，均已通过 video_checks='ok' 校验）
_INITIAL_SLOTS = [
    {"id": "2026-12-12_bolangwang_旺财1_20", "date": "2026-12-12", "site": "bolangwang", "dog_name": "旺财1", "size": "大", "hour": 20},
    {"id": "2026-12-11_bolangwang_富贵_09",  "date": "2026-12-11", "site": "bolangwang", "dog_name": "富贵",  "size": "中", "hour": 9},
    {"id": "2026-12-11_bolangwang_小白1_20", "date": "2026-12-11", "site": "bolangwang", "dog_name": "小白1", "size": "中", "hour": 20},
    {"id": "2026-12-13_yingpeng_bibi_09",    "date": "2026-12-13", "site": "yingpeng",   "dog_name": "bibi",  "size": "小", "hour": 9},
    {"id": "2026-12-10_yingpeng_巴利_09",    "date": "2026-12-10", "site": "yingpeng",   "dog_name": "巴利",  "size": "大", "hour": 9},
]

_EVAL_MODELS = [
    ("srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict", "端侧主力 · SSL-v5-d48"),
    ("srv:edge_m2m_16s_3ax_mlgate_d48@viterbi_strict", "端侧级联 · mlgate_d48"),
    ("srv:edge_m2m_16s_3ax_ssl_d32@viterbi_strict", "端侧极小 · SSL-v5-d32"),
    ("srv:edge_m2m_16s_3ax_mlgate_d32@viterbi_strict", "端侧极小级联 · mlgate_d32"),
    ("v11_micro_kd61_b045", "现网正式 · v11_micro_kd61_b045"),
    ("srv:srv_m2m_16s_6ax_ens@viterbi_strict", "服务端6轴集成 · 6ax_ens"),
    ("srv:srv_m2m_16s_6ax_mstcnpp@viterbi_strict", "服务端6轴 · MS-TCN++"),
]

_IMU_ROOM_RE = re.compile(r"IMU(\d+)", re.I)


def _load_slots_sync() -> list[dict[str, Any]]:
    _META_DIR.mkdir(parents=True, exist_ok=True)
    if not _SLOTS_FILE.exists():
        now = datetime.now(_TZ_CN).isoformat(timespec="seconds")
        seeded = [
            {
                **item,
                "completed": False,
                "completed_by": None,
                "completed_at": None,
                "segments": [],
                "created_at": now,
            }
            for item in _INITIAL_SLOTS
        ]
        _save_slots_sync(seeded)
        return seeded
    try:
        data = json.loads(_SLOTS_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_slots_sync(slots: list[dict[str, Any]]) -> None:
    _META_DIR.mkdir(parents=True, exist_ok=True)
    tmp = _META_DIR / f"slots.{time.time_ns()}.tmp"
    tmp.write_text(json.dumps(slots, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(_SLOTS_FILE)


def _slot_window_ts(date_str: str, hour: int) -> tuple[float, float]:
    dt = datetime.strptime(f"{date_str} {hour:02d}:00:00", "%Y-%m-%d %H:%M:%S").replace(tzinfo=_TZ_CN)
    start = dt.timestamp()
    return start, start + 3600.0


def _imu_to_room(source_imu: str | None) -> int | None:
    """用缓存里的 source_imu 反查房间号（仅用于定位摄像头，不返回任何预测结果）。"""
    if not source_imu:
        return None
    m = _IMU_ROOM_RE.search(source_imu)
    if not m:
        return None
    num = int(m.group(1))
    # 常见映射：bolangwang IMU9/10->1, 11/12->2, 13/14->3, 15/16->4, 17/18->5, 19/20->6
    # yingpeng IMU1/2->1, 3/4->2, 5/6->3, 7/8->4
    if num in (9, 10): return 1
    if num in (11, 12): return 2
    if num in (13, 14): return 3
    if num in (15, 16): return 4
    if num in (17, 18): return 5
    if num in (19, 20): return 6
    if num in (1, 2): return 1
    if num in (3, 4): return 2
    if num in (5, 6): return 3
    if num in (7, 8): return 4
    return None


def _find_dog_room_hint(date_str: str, site: str, dog_name: str, hour: int) -> int | None:
    ws, we = _slot_window_ts(date_str, hour)
    pat = f"{date_str}_{site}_*_bridge_short*.json"
    for p in sorted(_CACHE_DIR.glob(pat)):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        for dog in (d.get("dogs") or []):
            if dog.get("dog_name") == dog_name:
                # 优先取本小时内事件的 source_imu
                for e in (dog.get("events") or []):
                    ts = e.get("start_ts") or 0
                    if ws <= ts <= we and e.get("source_imu"):
                        r = _imu_to_room(e.get("source_imu"))
                        if r is not None:
                            return r
                # 否则取任意事件的 source_imu
                for e in (dog.get("events") or []):
                    if e.get("source_imu"):
                        r = _imu_to_room(e.get("source_imu"))
                        if r is not None:
                            return r
                # 或者直接从 dog.camera / room 取
                cam = str(dog.get("camera") or "")
                mc = re.search(r"(\d+)", cam)
                if mc:
                    return int(mc.group(1))
    return None


def _find_dog_imu_nums(date_str: str, site: str, dog_name: str, hour: int) -> list[int]:
    """查找狗狗该小时使用的 IMU 编号列表（仅用于读原始物理波形，不返回任何 AI 预测）。"""
    ws, we = _slot_window_ts(date_str, hour)
    nums: set[int] = set()
    pat = f"{date_str}_{site}_*_bridge_short*.json"
    for fp in sorted(_CACHE_DIR.glob(pat)):
        try:
            d = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        for dog in (d.get("dogs") or []):
            if dog.get("dog_name") != dog_name:
                continue
            for e in (dog.get("events") or []):
                si = e.get("source_imu")
                if not si:
                    continue
                ts = e.get("start_ts") or 0
                if ws <= ts <= we:
                    for m in _IMU_ROOM_RE.findall(si):
                        nums.add(int(m))
            if not nums:
                for e in (dog.get("events") or []):
                    si = e.get("source_imu")
                    if si:
                        for m in _IMU_ROOM_RE.findall(si):
                            nums.add(int(m))
            if nums:
                return sorted(nums)
    return sorted(nums)


def _read_slot_imu_envelope(date_str: str, site: str, hour: int, imu_nums: list[int], video_start_ts: float | None = None) -> dict[str, Any]:
    """读取该小时原始 IMU CSV，计算每秒动态加速度峰峰值（纯物理振动能量，零 AI 预测）。"""
    dpath = svc._day_dir_for(date_str, site)
    if not dpath or not dpath.exists() or not imu_nums:
        return {"has_data": False, "imu_nums": imu_nums, "filename": None, "energy": [], "gyro_energy": []}

    ws, we = _slot_window_ts(date_str, hour)
    base_ts = video_start_ts if (video_start_ts is not None and abs(video_start_ts - ws) < 1800) else ws
    cands: list[tuple[int, Path, int]] = []
    imu_re = re.compile(r"imu(\d+)_raw\.csv$", re.I)
    ts_re = re.compile(r"multicam_(\d{8})_(\d{6})(\d{3})_")
    for fp in sorted(dpath.glob("*_raw.csv")):
        mi = imu_re.search(fp.name)
        if not mi:
            continue
        inum = int(mi.group(1))
        if inum not in imu_nums:
            continue
        mv = ts_re.search(fp.name)
        if not mv:
            continue
        try:
            dt = datetime.strptime(mv.group(1) + mv.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
            fs = dt.timestamp() + int(mv.group(3)) / 1000.0
            overlap = max(0.0, min(we, fs + 3600.0) - max(ws, fs))
            if overlap < 300:
                continue
        except Exception:
            continue
        try:
            sz = fp.stat().st_size
        except Exception:
            sz = 0
        if sz > 1000:
            cands.append((overlap, sz, fp, inum))
    if not cands:
        return {"has_data": False, "imu_nums": imu_nums, "filename": None, "energy": [], "gyro_energy": []}

    cands.sort(key=lambda x: (-x[0], -x[1]))
    _, _, chosen_fp, chosen_num = cands[0]

    n_sec = 3600
    ax_min = [1e9] * n_sec; ax_max = [-1e9] * n_sec
    ay_min = [1e9] * n_sec; ay_max = [-1e9] * n_sec
    az_min = [1e9] * n_sec; az_max = [-1e9] * n_sec
    g_max = [0.0] * n_sec
    has_cnt = 0

    try:
        with open(chosen_fp, "r", encoding="utf-8", errors="ignore") as f:
            f.readline()
            for line in f:
                if len(line) < 25:
                    continue
                parts = line.split(",")
                if len(parts) < 4:
                    continue
                tstr = parts[0].strip()
                try:
                    ms = float(tstr[19:]) if len(tstr) > 19 and tstr[19] == "." else 0.0
                    ts_approx = datetime(
                        int(tstr[0:4]), int(tstr[5:7]), int(tstr[8:10]),
                        int(tstr[11:13]), int(tstr[14:16]), int(tstr[17:19]), tzinfo=_TZ_CN
                    ).timestamp() + ms
                    sec = int(ts_approx - base_ts)
                except Exception:
                    continue
                if sec < 0 or sec >= n_sec:
                    continue
                try:
                    ax = float(parts[1]); ay = float(parts[2]); az = float(parts[3])
                except Exception:
                    continue
                if ax == 0.0 and ay == 0.0 and az == 0.0:
                    continue
                if ax < ax_min[sec]: ax_min[sec] = ax
                if ax > ax_max[sec]: ax_max[sec] = ax
                if ay < ay_min[sec]: ay_min[sec] = ay
                if ay > ay_max[sec]: ay_max[sec] = ay
                if az < az_min[sec]: az_min[sec] = az
                if az > az_max[sec]: az_max[sec] = az
                if len(parts) >= 7:
                    try:
                        gm = abs(float(parts[4])) + abs(float(parts[5])) + abs(float(parts[6]))
                        if gm > g_max[sec]:
                            g_max[sec] = gm
                    except Exception:
                        pass
                has_cnt += 1
    except Exception:
        return {"has_data": False, "imu_nums": imu_nums, "filename": chosen_fp.name, "energy": [], "gyro_energy": []}

    energy = []
    gyro_e = []
    for i in range(n_sec):
        if ax_max[i] > -1e8:
            ptp = (ax_max[i] - ax_min[i]) + (ay_max[i] - ay_min[i]) + (az_max[i] - az_min[i])
            energy.append(round(ptp, 3))
            gyro_e.append(round(g_max[i], 1))
        else:
            energy.append(0.0)
            gyro_e.append(0.0)
    # 纯物理活跃候选区：相对本犬静息基线（p25）动态判定，跳过纯死静/深睡，兼容小狗/大狗/轻挠
    nz_sorted = sorted(v for v in energy if v > 0)
    quiet_ref = nz_sorted[int(len(nz_sorted) * 0.25)] if nz_sorted else 0.1
    thr = max(0.35, min(2.2, quiet_ref * 3.0))
    active_ranges: list[list[int]] = []
    if has_cnt > 0:
        in_seg = False
        seg_s = 0
        for i, v in enumerate(energy):
            is_act = (v >= thr) or (gyro_e[i] >= 35.0)
            if is_act and not in_seg:
                in_seg = True
                seg_s = max(0, i - 2)
            elif not is_act and in_seg:
                in_seg = False
                seg_e = min(n_sec, i + 2)
                if active_ranges and seg_s <= active_ranges[-1][1] + 5:
                    active_ranges[-1][1] = max(active_ranges[-1][1], seg_e)
                else:
                    active_ranges.append([seg_s, seg_e])
        if in_seg:
            seg_e = n_sec
            if active_ranges and seg_s <= active_ranges[-1][1] + 5:
                active_ranges[-1][1] = max(active_ranges[-1][1], seg_e)
            else:
                active_ranges.append([seg_s, seg_e])
    active_total_s = sum(e - st for st, e in active_ranges)

    return {
        "has_data": has_cnt > 0,
        "imu_nums": imu_nums,
        "chosen_imu": f"IMU{chosen_num}",
        "filename": chosen_fp.name,
        "base_ts": round(base_ts, 3),
        "sample_count": has_cnt,
        "energy": energy,
        "gyro_energy": gyro_e,
        "active_ranges": active_ranges,
        "active_total_s": active_total_s,
        "quiet_thr": round(thr, 3),
    }


def _locate_slot_videos(date_str: str, site: str, hour: int, cam_maps: dict[str, dict], preferred_room: int | None) -> list[dict[str, Any]]:
    dpath = svc._day_dir_for(date_str, site)
    if not dpath or not dpath.exists():
        return []
    ws, we = _slot_window_ts(date_str, hour)
    exp = int(time.time()) + 6 * 3600
    found: list[dict[str, Any]] = []
    nas_root = Path(settings.nas_root)
    for fp in sorted(dpath.glob("*_raw.mp4")):
        mv = _VID_TS_RE.search(fp.name)
        if not mv or not (mv.group(4) or mv.group(5)):
            continue
        dt = datetime.strptime(mv.group(1) + mv.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
        vs = dt.timestamp() + int(mv.group(3)) / 1000.0
        # 覆盖该小时的录像（允许 ±5 分钟偏差）
        if vs > we - 300 or vs + 3600 < ws + 300:
            continue
        skey = f"multicam_{mv.group(1)}_{mv.group(2)}{mv.group(3)}"
        raw_cam = (mv.group(4) or "").lower()
        rc_num = raw_cam[3:] if raw_cam.startswith("cam") else ""
        mp = cam_maps.get(skey) or {}
        mapped = mp.get(rc_num, mp.get(int(rc_num)) if rc_num.isdigit() else None)
        real_cam_num = int(mapped) if mapped is not None else (int(rc_num) if rc_num.isdigit() else None)
        rel = str(fp.relative_to(nas_root)).replace("\\", "/")
        sig = _sign_video(rel, exp)
        url = f"/api/v1/app-delivery/video-stream?{urlencode({'rel': rel, 'exp': exp, 'sig': sig})}"
        found.append({
            "filename": fp.name,
            "url": url,
            "raw_cam": raw_cam,
            "real_cam": f"cam{real_cam_num}" if real_cam_num is not None else raw_cam,
            "real_cam_num": real_cam_num,
            "start_ts": round(vs, 1),
            "is_preferred": bool(preferred_room is not None and real_cam_num == preferred_room),
        })
    seen_key: set[tuple[str, str]] = set()
    uniq: list[dict[str, Any]] = []
    for it in found:
        k = (it["real_cam"], datetime.fromtimestamp(it["start_ts"], _TZ_CN).strftime("%H:%M"))
        if k in seen_key:
            continue
        seen_key.add(k)
        uniq.append(it)
    uniq.sort(key=lambda x: (0 if x["is_preferred"] else 1, x["real_cam_num"] or 99, x["start_ts"]))
    cam_counts: dict[str, int] = {}
    for it in uniq:
        cam_counts[it["real_cam"]] = cam_counts.get(it["real_cam"], 0) + 1
    for it in uniq:
        hhmm = datetime.fromtimestamp(it["start_ts"], _TZ_CN).strftime("%H:%M")
        star = "★" if it["is_preferred"] else ""
        it["label"] = f"{it['real_cam']}{star}({hhmm})" if cam_counts[it["real_cam"]] > 1 else f"{it['real_cam']}{star}"
    return uniq


@router.get("/slots")
async def list_slots(_user=Depends(get_current_user)):
    slots = await asyncio.to_thread(_load_slots_sync)
    slots.sort(key=lambda s: (s.get("date", ""), s.get("hour", 0), s.get("site", ""), s.get("dog_name", "")))
    summary = {
        "total": len(slots),
        "completed": sum(1 for s in slots if s.get("completed")),
        "pending": sum(1 for s in slots if not s.get("completed")),
        "unstarted": sum(1 for s in slots if not s.get("completed") and not (s.get("segments") or [])),
        "dogs_covered": len({s.get("dog_name") for s in slots if s.get("dog_name")}),
        "segments_total": sum(len(s.get("segments") or []) for s in slots),
    }
    return ok({"slots": slots, "summary": summary})


@router.get("/slots/{slot_id}")
async def get_slot_detail(slot_id: str, db: AsyncSession = Depends(get_db), _user=Depends(get_current_user)):
    slots = await asyncio.to_thread(_load_slots_sync)
    slot = next((s for s in slots if s.get("id") == slot_id), None)
    if not slot:
        raise HTTPException(404, "未找到该盲标时段")
    date_str = slot["date"]
    site = slot["site"]
    hour = int(slot["hour"])
    dog_name = slot["dog_name"]

    dpath = svc._day_dir_for(date_str, site)
    cam_maps: dict[str, dict] = {}
    if dpath and dpath.exists():
        skeys = set()
        for fp in dpath.glob("*_raw.mp4"):
            mv = _VID_TS_RE.search(fp.name)
            if mv:
                skeys.add(f"multicam_{mv.group(1)}_{mv.group(2)}{mv.group(3)}")
        if skeys:
            rows = (await db.execute(
                select(SessionCamMap.session_key, SessionCamMap.mapping)
                .where(SessionCamMap.session_key.in_(skeys))
            )).all()
            for sk, mp in rows:
                if isinstance(mp, str):
                    try:
                        mp = json.loads(mp)
                    except Exception:
                        mp = {}
                cam_maps[sk] = mp if isinstance(mp, dict) else {}

    pref_room = await asyncio.to_thread(_find_dog_room_hint, date_str, site, dog_name, hour)
    videos = await asyncio.to_thread(_locate_slot_videos, date_str, site, hour, cam_maps, pref_room)
    return ok({
        "slot": slot,
        "preferred_room": pref_room,
        "videos": videos,
    })


@router.get("/slots/{slot_id}/imu")
async def get_slot_imu(
    slot_id: str,
    video_start_ts: float | None = Query(default=None),
    _user=Depends(get_current_user),
):
    slots = await asyncio.to_thread(_load_slots_sync)
    slot = next((x for x in slots if x.get("id") == slot_id), None)
    if not slot:
        raise HTTPException(404, "未找到该盲标时段")
    imu_nums = await asyncio.to_thread(_find_dog_imu_nums, slot["date"], slot["site"], slot["dog_name"], int(slot["hour"]))
    env = await asyncio.to_thread(
        _read_slot_imu_envelope, slot["date"], slot["site"], int(slot["hour"]), imu_nums, video_start_ts
    )
    return ok(env)


def _load_slot_ai_hints(date_str: str, site: str, dog_name: str, hour: int, video_start_ts: float | None) -> dict[str, Any]:
    """仅在用户手动开启「叠加 AI 辅助提示」时调用：返回多模型并集抓挠提示区间。"""
    ws, we = _slot_window_ts(date_str, hour)
    base_ts = video_start_ts if (video_start_ts is not None and abs(video_start_ts - ws) < 1800) else ws
    hint_models = [
        ("srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict", "SSL-d48"),
        ("srv:srv_m2m_16s_6ax_ens@viterbi_strict", "6ax集成"),
        ("srv:edge_m2m_16s_3ax_mlgate_d48@viterbi_strict", "mlgate-d48"),
        ("v11_micro_kd61_b045", "v11正式"),
    ]
    raw_hits: list[dict[str, Any]] = []
    for mkey, mlabel in hint_models:
        files = sorted(_CACHE_DIR.glob(f"{date_str}_{site}_{mkey}_bridge_short*.json"))
        if not files:
            continue
        try:
            d = json.loads(files[-1].read_text(encoding="utf-8"))
        except Exception:
            continue
        dog = next((x for x in (d.get("dogs") or []) if x.get("dog_name") == dog_name), None)
        if not dog:
            continue
        for e in (dog.get("events") or []):
            if e.get("class_id") != 3:
                continue
            ps = float(e.get("start_ts") or 0)
            pe = ps + float(e.get("duration_s") or 0)
            if pe < base_ts or ps > base_ts + 3600.0:
                continue
            raw_hits.append({
                "start_s": round(max(0.0, ps - base_ts), 2),
                "end_s": round(min(3600.0, pe - base_ts), 2),
                "model": mlabel,
            })
    raw_hits.sort(key=lambda x: x["start_s"])
    merged: list[dict[str, Any]] = []
    for h in raw_hits:
        if merged and h["start_s"] <= merged[-1]["end_s"] + 2.0:
            merged[-1]["end_s"] = round(max(merged[-1]["end_s"], h["end_s"]), 2)
            if h["model"] not in merged[-1]["models"]:
                merged[-1]["models"].append(h["model"])
        else:
            merged.append({"start_s": h["start_s"], "end_s": h["end_s"], "models": [h["model"]]})
    return {"hints": merged, "total": len(merged)}


@router.get("/slots/{slot_id}/ai-hints")
async def get_slot_ai_hints(
    slot_id: str,
    video_start_ts: float | None = Query(default=None),
    _user=Depends(get_current_user),
):
    slots = await asyncio.to_thread(_load_slots_sync)
    slot = next((x for x in slots if x.get("id") == slot_id), None)
    if not slot:
        raise HTTPException(404, "未找到该盲标时段")
    res = await asyncio.to_thread(
        _load_slot_ai_hints, slot["date"], slot["site"], slot["dog_name"], int(slot["hour"]), video_start_ts
    )
    return ok(res)


def _read_slot_imu_raw_window(
    date_str: str, site: str, hour: int, imu_nums: list[int],
    start_s: float, end_s: float, video_start_ts: float | None = None, max_points: int = 1200,
) -> dict[str, Any]:
    """读取局部窗口内的真实有符号 3轴/6轴 IMU 波形（含正负值），供剪辑式精调使用。"""
    dpath = svc._day_dir_for(date_str, site)
    if not dpath or not dpath.exists() or not imu_nums:
        return {"has_data": False, "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}

    ws, we = _slot_window_ts(date_str, hour)
    base_ts = video_start_ts if (video_start_ts is not None and abs(video_start_ts - ws) < 1800) else ws
    imu_re = re.compile(r"imu(\d+)_raw\.csv$", re.I)
    ts_re = re.compile(r"multicam_(\d{8})_(\d{6})(\d{3})_")
    cands = []
    for fp in sorted(dpath.glob("*_raw.csv")):
        mi = imu_re.search(fp.name)
        if not mi or int(mi.group(1)) not in imu_nums:
            continue
        mv = ts_re.search(fp.name)
        if not mv:
            continue
        try:
            dt = datetime.strptime(mv.group(1) + mv.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
            fs = dt.timestamp() + int(mv.group(3)) / 1000.0
            overlap = max(0.0, min(we, fs + 3600.0) - max(ws, fs))
            if overlap < 300:
                continue
        except Exception:
            continue
        try:
            sz = fp.stat().st_size
        except Exception:
            sz = 0
        if sz > 1000:
            cands.append((overlap, sz, fp, int(mi.group(1))))
    if not cands:
        return {"has_data": False, "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}
    cands.sort(key=lambda x: (-x[0], -x[1]))
    _, _, chosen_fp, chosen_num = cands[0]

    pts = []
    try:
        with open(chosen_fp, "r", encoding="utf-8", errors="ignore") as f:
            f.readline()
            for line in f:
                if len(line) < 25:
                    continue
                parts = line.split(",")
                if len(parts) < 4:
                    continue
                tstr = parts[0].strip()
                try:
                    ms = float(tstr[19:]) if len(tstr) > 19 and tstr[19] == "." else 0.0
                    ts = datetime(
                        int(tstr[0:4]), int(tstr[5:7]), int(tstr[8:10]),
                        int(tstr[11:13]), int(tstr[14:16]), int(tstr[17:19]), tzinfo=_TZ_CN
                    ).timestamp() + ms
                    rel = ts - base_ts
                except Exception:
                    continue
                if rel < start_s:
                    continue
                if rel > end_s:
                    break
                try:
                    ax, ay, az = float(parts[1]), float(parts[2]), float(parts[3])
                    gx = float(parts[4]) if len(parts) >= 7 else None
                    gy = float(parts[5]) if len(parts) >= 7 else None
                    gz = float(parts[6]) if len(parts) >= 7 else None
                except Exception:
                    continue
                pts.append((rel, ax, ay, az, gx, gy, gz))
    except Exception:
        return {"has_data": False, "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}

    if not pts:
        return {"has_data": False, "chosen_imu": f"IMU{chosen_num}", "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}
    step = max(1, len(pts) // max(100, max_points))
    pts = pts[::step]
    has_g = any(p[4] is not None for p in pts)
    return {
        "has_data": True,
        "has_gyro": has_g,
        "chosen_imu": f"IMU{chosen_num}",
        "t": [round(p[0], 3) for p in pts],
        "ax": [round(p[1], 3) for p in pts],
        "ay": [round(p[2], 3) for p in pts],
        "az": [round(p[3], 3) for p in pts],
        "gx": [round(p[4] or 0.0, 1) for p in pts] if has_g else [],
        "gy": [round(p[5] or 0.0, 1) for p in pts] if has_g else [],
        "gz": [round(p[6] or 0.0, 1) for p in pts] if has_g else [],
    }


@router.get("/slots/{slot_id}/imu-raw")
async def get_slot_imu_raw(
    slot_id: str,
    start_s: float = Query(...),
    end_s: float = Query(...),
    video_start_ts: float | None = Query(default=None),
    _user=Depends(get_current_user),
):
    slots = await asyncio.to_thread(_load_slots_sync)
    slot = next((x for x in slots if x.get("id") == slot_id), None)
    if not slot:
        raise HTTPException(404, "未找到该盲标时段")
    imu_nums = await asyncio.to_thread(_find_dog_imu_nums, slot["date"], slot["site"], slot["dog_name"], int(slot["hour"]))
    s0 = max(0.0, float(start_s))
    e0 = min(3600.0, max(s0 + 1.0, float(end_s)))
    # Cap window to 600s for snappy loading
    if e0 - s0 > 600.0:
        e0 = s0 + 600.0
    res = await asyncio.to_thread(_read_slot_imu_raw_window, slot["date"], slot["site"], int(slot["hour"]), imu_nums, s0, e0, video_start_ts)
    return ok(res)


def _read_slot_imu_full_5hz(
    date_str: str, site: str, hour: int, imu_nums: list[int],
    video_start_ts: float | None = None, hz: int = 5,
) -> dict[str, Any]:
    """一次读取整小时原始 IMU CSV，下采样为 5Hz 有符号 3轴/6轴波形（约 1.8 万点），前端本地 60fps 零延迟平移缩放。"""
    dpath = svc._day_dir_for(date_str, site)
    if not dpath or not dpath.exists() or not imu_nums:
        return {"has_data": False, "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}

    ws, we = _slot_window_ts(date_str, hour)
    base_ts = video_start_ts if (video_start_ts is not None and abs(video_start_ts - ws) < 1800) else ws
    imu_re = re.compile(r"imu(\d+)_raw\.csv$", re.I)
    ts_re = re.compile(r"multicam_(\d{8})_(\d{6})(\d{3})_")
    cands = []
    for fp in sorted(dpath.glob("*_raw.csv")):
        mi = imu_re.search(fp.name)
        if not mi or int(mi.group(1)) not in imu_nums:
            continue
        mv = ts_re.search(fp.name)
        if not mv:
            continue
        try:
            dt = datetime.strptime(mv.group(1) + mv.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
            fs = dt.timestamp() + int(mv.group(3)) / 1000.0
            overlap = max(0.0, min(we, fs + 3600.0) - max(ws, fs))
            if overlap < 300:
                continue
        except Exception:
            continue
        try:
            sz = fp.stat().st_size
        except Exception:
            sz = 0
        if sz > 1000:
            cands.append((overlap, sz, fp, int(mi.group(1))))
    if not cands:
        return {"has_data": False, "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}
    cands.sort(key=lambda x: (-x[0], -x[1]))
    _, _, chosen_fp, chosen_num = cands[0]

    # 按 1/hz 秒分桶取峰值保留（保持抓挠尖峰不丢失！）
    n_bins = 3600 * hz
    t_arr: list[float] = []
    ax_arr: list[float] = []
    ay_arr: list[float] = []
    az_arr: list[float] = []
    gx_arr: list[float] = []
    gy_arr: list[float] = []
    gz_arr: list[float] = []
    last_bin = -1
    best_mag = -1.0
    best_pt = None
    has_g = False

    def _flush():
        nonlocal best_pt, best_mag
        if best_pt is not None:
            t_arr.append(round(best_pt[0], 2))
            ax_arr.append(round(best_pt[1], 3))
            ay_arr.append(round(best_pt[2], 3))
            az_arr.append(round(best_pt[3], 3))
            if best_pt[4] is not None:
                gx_arr.append(round(best_pt[4], 1))
                gy_arr.append(round(best_pt[5], 1))
                gz_arr.append(round(best_pt[6], 1))
            else:
                gx_arr.append(0.0); gy_arr.append(0.0); gz_arr.append(0.0)
        best_pt = None
        best_mag = -1.0

    # 用基准日期字符串加速解析，避免 18 万次 datetime() 调用
    base_day = datetime.fromtimestamp(base_ts, _TZ_CN)
    base_day_str = base_day.strftime("%Y-%m-%d")
    base_midnight = datetime(base_day.year, base_day.month, base_day.day, tzinfo=_TZ_CN).timestamp()
    base_off = base_ts - base_midnight

    try:
        with open(chosen_fp, "r", encoding="utf-8", errors="ignore") as f:
            f.readline()
            for line in f:
                if len(line) < 25:
                    continue
                parts = line.split(",")
                if len(parts) < 4:
                    continue
                ts_s = parts[0].strip()
                try:
                    if ts_s[:10] == base_day_str:
                        sec_of_day = int(ts_s[11:13]) * 3600 + int(ts_s[14:16]) * 60 + int(ts_s[17:19])
                        ms = float(ts_s[19:]) if len(ts_s) > 19 and ts_s[19] == "." else 0.0
                        rel = sec_of_day + ms - base_off
                    else:
                        ms = float(ts_s[19:]) if len(ts_s) > 19 and ts_s[19] == "." else 0.0
                        rel = datetime(
                            int(ts_s[0:4]), int(ts_s[5:7]), int(ts_s[8:10]),
                            int(ts_s[11:13]), int(ts_s[14:16]), int(ts_s[17:19]), tzinfo=_TZ_CN
                        ).timestamp() + ms - base_ts
                except Exception:
                    continue
                if rel < 0.0 or rel >= 3600.0:
                    continue
                b = int(rel * hz)
                if b >= n_bins:
                    continue
                try:
                    ax = float(parts[1]); ay = float(parts[2]); az = float(parts[3])
                    gx = float(parts[4]) if len(parts) >= 7 else None
                    gy = float(parts[5]) if len(parts) >= 7 else None
                    gz = float(parts[6]) if len(parts) >= 7 else None
                except Exception:
                    continue
                if gx is not None:
                    has_g = True
                if b != last_bin:
                    _flush()
                    last_bin = b
                mag = abs(ax) + abs(ay) + abs(az - 1.0)
                if mag > best_mag:
                    best_mag = mag
                    best_pt = (rel, ax, ay, az, gx, gy, gz)
            _flush()
    except Exception:
        return {"has_data": False, "t": [], "ax": [], "ay": [], "az": [], "gx": [], "gy": [], "gz": []}

    return {
        "has_data": len(t_arr) > 0,
        "has_gyro": has_g,
        "chosen_imu": f"IMU{chosen_num}",
        "hz": hz,
        "t": t_arr,
        "ax": ax_arr,
        "ay": ay_arr,
        "az": az_arr,
        "gx": gx_arr if has_g else [],
        "gy": gy_arr if has_g else [],
        "gz": gz_arr if has_g else [],
    }


@router.get("/slots/{slot_id}/imu-full")
async def get_slot_imu_full(
    slot_id: str,
    video_start_ts: float | None = Query(default=None),
    _user=Depends(get_current_user),
):
    slots = await asyncio.to_thread(_load_slots_sync)
    slot = next((x for x in slots if x.get("id") == slot_id), None)
    if not slot:
        raise HTTPException(404, "未找到该盲标时段")
    imu_nums = await asyncio.to_thread(_find_dog_imu_nums, slot["date"], slot["site"], slot["dog_name"], int(slot["hour"]))
    res = await asyncio.to_thread(_read_slot_imu_full_5hz, slot["date"], slot["site"], int(slot["hour"]), imu_nums, video_start_ts, 5)
    return ok(res)


class BlindSegmentIn(BaseModel):
    id: str
    start_s: float
    end_s: float
    note: str = ""


class SaveSlotSegmentsIn(BaseModel):
    segments: list[BlindSegmentIn] = Field(default_factory=list)
    completed: bool = False


@router.post("/slots/{slot_id}/segments")
async def save_slot_segments(slot_id: str, body: SaveSlotSegmentsIn, user=Depends(get_current_user)):
    def _mutate():
        slots = _load_slots_sync()
        hit = next((s for s in slots if s.get("id") == slot_id), None)
        if not hit:
            return None
        uname = getattr(user, "username", None) or "unknown"
        now_iso = datetime.now(_TZ_CN).isoformat(timespec="seconds")
        prev_by_id = {str(x.get("id")): x for x in (hit.get("segments") or []) if isinstance(x, dict) and x.get("id")}
        segs = []
        for sg in body.segments:
            st = max(0.0, float(sg.start_s))
            ed = max(st + 0.2, float(sg.end_s))
            nt = (sg.note or "").strip()[:120]
            old_seg = prev_by_id.get(str(sg.id))
            if (
                old_seg
                and old_seg.get("start_s") == round(st, 2)
                and old_seg.get("end_s") == round(ed, 2)
                and (old_seg.get("note") or "") == nt
                and old_seg.get("touched_at")
            ):
                t_by = old_seg.get("touched_by") or uname
                t_at = old_seg.get("touched_at")
            else:
                t_by = uname
                t_at = now_iso
            segs.append({"id": sg.id, "start_s": round(st, 2), "end_s": round(ed, 2), "note": nt, "touched_by": t_by, "touched_at": t_at})
        segs.sort(key=lambda x: x["start_s"])
        hit["segments"] = segs
        hit["updated_by"] = uname
        hit["updated_at"] = now_iso
        hit["completed"] = bool(body.completed)
        if body.completed:
            hit["completed_by"] = uname
            hit["completed_at"] = now_iso
        else:
            hit["completed_by"] = None
            hit["completed_at"] = None
        _save_slots_sync(slots)
        return hit

    updated = await asyncio.to_thread(_mutate)
    if updated is None:
        raise HTTPException(404, "未找到该盲标时段")
    return ok(updated)


@router.delete("/slots/{slot_id}")
async def delete_slot(slot_id: str, _user=Depends(get_current_user)):
    def _del():
        slots = _load_slots_sync()
        new_slots = [s for s in slots if s.get("id") != slot_id]
        if len(new_slots) == len(slots):
            return False
        _save_slots_sync(new_slots)
        return True

    if not await asyncio.to_thread(_del):
        raise HTTPException(404, "未找到该盲标时段")
    return ok({"deleted": slot_id})


_STRATEGY_LABELS: dict[str, str] = {
    "ai_scratch": "抓挠邻近",
    "single_day_dogs": "单日全犬",
    "per_dog_month": "全月配额",
    "zero_scratch_act": "零检盲区",
    "active_random": "活跃随机",
}

_RAW_IMU_RE = re.compile(r"multicam_(\d{8})_(\d{2})(\d{4})(\d{3})_.*imu(\d+)_raw\.csv$", re.I)
_RAW_MP4_RE = re.compile(r"multicam_(\d{8})_(\d{2})(\d{4})(\d{3})_(cam\d+)(?:_imu\d+)?_raw\.mp4$", re.I)


async def _query_dog_sizes_and_bad_videos(db: AsyncSession, month: str) -> tuple[dict[str, str], set[str]]:
    dog_rows = (await db.execute(text("SELECT name, size FROM dogs"))).all()
    dog_size = {str(r[0]).strip(): str(r[1] or "?").strip() for r in dog_rows}

    ym_parts = month.split("-")
    like_prefix = f"%data_raw/{int(ym_parts[0])}_{int(ym_parts[1])}_%" if len(ym_parts) == 2 and ym_parts[0].isdigit() and ym_parts[1].isdigit() else "%data_raw/%"
    bad_rows = (await db.execute(text(
        "SELECT path FROM video_checks WHERE (verdict != 'ok' OR duration_sec < 1800) AND path LIKE :lp"
    ), {"lp": like_prefix})).all()
    bad_names = {Path(str(r[0])).name for r in bad_rows if r[0]}
    return dog_size, bad_names


def _scan_day_media_hours(date_str: str, site: str, bad_names: set[str]) -> tuple[set[tuple[int, int]], set[tuple[int, int]]]:
    """扫描单日原始目录，返回具备完整录像 (>=18MB) 的 (cam_num, hour) 与具备原始波形 (>=80KB) 的 (imu_num, hour)。"""
    dpath = svc._day_dir_for(date_str, site)
    cam_hrs: set[tuple[int, int]] = set()
    imu_hrs: set[tuple[int, int]] = set()
    if not dpath or not dpath.exists():
        return cam_hrs, imu_hrs
    try:
        import os
        with os.scandir(dpath) as it:
            for entry in it:
                nm = entry.name
                nl = nm.lower()
                if nl.endswith("_raw.mp4"):
                    if nm in bad_names:
                        continue
                    mv = _RAW_MP4_RE.search(nm)
                    if not mv:
                        continue
                    try:
                        sz = entry.stat().st_size
                    except Exception:
                        continue
                    # 排除黑屏断联占位（~4.6MB/h）与空壳损坏文件
                    if sz < 18_000_000:
                        continue
                    hr = int(mv.group(2))
                    mm = int(mv.group(3)[:2])
                    cnum_s = mv.group(5)[3:]
                    if not cnum_s.isdigit():
                        continue
                    cnum = int(cnum_s)
                    if mm <= 30:
                        cam_hrs.add((cnum, hr))
                    if mm >= 35 and hr + 1 < 24:
                        cam_hrs.add((cnum, hr + 1))
                elif nl.endswith("_raw.csv"):
                    mi = _RAW_IMU_RE.search(nm)
                    if not mi:
                        continue
                    try:
                        sz = entry.stat().st_size
                    except Exception:
                        continue
                    if sz < 80_000:
                        continue
                    hr = int(mi.group(2))
                    mm = int(mi.group(3)[:2])
                    inum = int(mi.group(5))
                    if mm <= 30:
                        imu_hrs.add((inum, hr))
                    if mm >= 35 and hr + 1 < 24:
                        imu_hrs.add((inum, hr + 1))
    except Exception:
        pass
    return cam_hrs, imu_hrs


def _build_month_pool_sync(month: str, bad_names: set[str], dog_size: dict[str, str]) -> list[dict[str, Any]]:
    """构建指定月份全部正采可播候选小时池（带磁盘缓存，二次读取 <5ms）。"""
    files = sorted(_CACHE_DIR.glob(f"{month}-*_srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict_bridge_short*.json"))
    sig = f"v3:{month}:{len(files)}:{max((int(f.stat().st_mtime_ns) for f in files), default=0)}:{len(bad_names)}"
    pool_cache = _META_DIR / f"sample_pool_v3_{month}.json"
    if pool_cache.is_file():
        try:
            cached = json.loads(pool_cache.read_text(encoding="utf-8"))
            if isinstance(cached, dict) and cached.get("sig") == sig and isinstance(cached.get("items"), list):
                items = cached["items"]
                for it in items:
                    it["size"] = dog_size.get(it["dog_name"], it.get("size") or "?")
                return items
        except Exception:
            pass

    raw_pool: list[dict[str, Any]] = []
    media_cache: dict[tuple[str, str], tuple[set[tuple[int, int]], set[tuple[int, int]]]] = {}

    for fp in files:
        try:
            d = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        dt, site = d.get("date"), d.get("site")
        if not dt or not site:
            continue
        if (dt, site) not in media_cache:
            media_cache[(dt, site)] = _scan_day_media_hours(dt, site, bad_names)
        cam_hrs, imu_hrs = media_cache[(dt, site)]
        if not cam_hrs or not imu_hrs:
            continue

        for dog in (d.get("dogs") or []):
            name = dog.get("dog_name")
            if not name:
                continue
            evs = dog.get("events") or []
            if not evs:
                continue

            # 统计每小时各行为时长、抓挠次数与佩戴的 IMU 编号
            hr_worn: dict[int, float] = {}
            hr_act: dict[int, float] = {}
            hr_sc_cnt: dict[int, int] = {}
            hr_sc_s: dict[int, float] = {}
            hr_imus: dict[int, set[int]] = {}
            day_imus: set[int] = set()

            for e in evs:
                ts = e.get("start_ts")
                if not ts:
                    continue
                cid = e.get("class_id")
                dur = float(e.get("duration_s") or 0.0)
                hr = datetime.fromtimestamp(float(ts), _TZ_CN).hour
                si = e.get("source_imu")
                if si:
                    for m_i in _IMU_ROOM_RE.findall(si):
                        inum = int(m_i)
                        day_imus.add(inum)
                        hr_imus.setdefault(hr, set()).add(inum)
                if cid in (1, 2, 3):
                    hr_worn[hr] = hr_worn.get(hr, 0.0) + dur
                if cid in (2, 3):
                    hr_act[hr] = hr_act.get(hr, 0.0) + dur
                if cid == 3:
                    hr_sc_cnt[hr] = hr_sc_cnt.get(hr, 0) + 1
                    hr_sc_s[hr] = hr_sc_s.get(hr, 0.0) + dur

            for hr, worn_s in sorted(hr_worn.items()):
                # 至少半小时有效佩戴数据
                if worn_s < 1800:
                    continue
                imus_here = hr_imus.get(hr) or day_imus
                if not imus_here or not any((inum, hr) in imu_hrs for inum in imus_here):
                    continue
                # 校验对应房间/场地摄像头录像存在且非断联黑屏
                if site == "yingpeng":
                    cam_ok = any((c, hr) in cam_hrs for c in (1, 2, 3))
                else:
                    rooms = {_imu_to_room(f"IMU{inum}") for inum in imus_here}
                    rooms.discard(None)
                    if rooms:
                        # 室内 1..3 在 pc1，4..6 在 pc2（兼容单机内部 USB 序号映射兑换）
                        cam_ok = False
                        for rm in rooms:
                            grp = (1, 2, 3) if rm in (1, 2, 3) else (4, 5, 6)
                            if (rm, hr) in cam_hrs or sum(1 for c in grp if (c, hr) in cam_hrs) >= 2:
                                cam_ok = True
                                break
                    else:
                        cam_ok = any(h == hr for (_c, h) in cam_hrs)
                if not cam_ok:
                    continue

                raw_pool.append({
                    "id": f"{dt}_{site}_{name}_{hr:02d}",
                    "date": dt,
                    "site": site,
                    "dog_name": name,
                    "size": dog_size.get(name, "?"),
                    "hour": hr,
                    "worn_s": round(worn_s, 1),
                    "act_s": round(hr_act.get(hr, 0.0), 1),
                    "ai_scratch_cnt": int(hr_sc_cnt.get(hr, 0)),
                    "ai_scratch_s": round(hr_sc_s.get(hr, 0.0), 1),
                })

    try:
        _META_DIR.mkdir(parents=True, exist_ok=True)
        tmp = pool_cache.with_suffix(".tmp")
        tmp.write_text(json.dumps({"sig": sig, "items": raw_pool}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(pool_cache)
    except Exception:
        pass
    return raw_pool


@router.get("/sample-pool-stats")
async def get_sample_pool_stats(
    month: str = Query(default="2026-12"),
    db: AsyncSession = Depends(get_db),
    _user=Depends(get_current_user),
):
    """获取当月盲标候选池全维统计（各犬可抽小时数、各日期在采犬数、AI抓挠时段分布），供多策略随机抽样面板实时预览。"""
    dog_size, bad_names = await _query_dog_sizes_and_bad_videos(db, month)

    def _stats_sync():
        pool = _build_month_pool_sync(month, bad_names, dog_size)
        slots = _load_slots_sync()
        existing_ids = {s["id"] for s in slots}
        month_slots = [s for s in slots if str(s.get("date") or "").startswith(month)]

        by_dog_existing: dict[str, list[dict[str, Any]]] = {}
        for s in month_slots:
            by_dog_existing.setdefault(s.get("dog_name", ""), []).append(s)

        avail = [it for it in pool if it["id"] not in existing_ids]
        all_dates = sorted({it["date"] for it in pool})
        recent_cutoff = all_dates[-7] if len(all_dates) >= 7 else (all_dates[0] if all_dates else "")

        dog_map: dict[str, dict[str, Any]] = {}
        for it in pool:
            nm = it["dog_name"]
            rec = dog_map.get(nm)
            if rec is None:
                ex = by_dog_existing.get(nm, [])
                rec = {
                    "dog_name": nm,
                    "site": it["site"],
                    "size": it.get("size") or dog_size.get(nm, "?"),
                    "dates": set(),
                    "recent_hours": 0,
                    "valid_hours": 0,
                    "avail_hours": 0,
                    "scratch_ge1_hours": 0,
                    "scratch_ge2_hours": 0,
                    "zero_scratch_act_hours": 0,
                    "existing_total": len(ex),
                    "existing_done": sum(1 for x in ex if x.get("completed")),
                }
                dog_map[nm] = rec
            rec["dates"].add(it["date"])
            rec["valid_hours"] += 1
            if recent_cutoff and it["date"] >= recent_cutoff:
                rec["recent_hours"] += 1
            if it["id"] not in existing_ids:
                rec["avail_hours"] += 1
                if it["ai_scratch_cnt"] >= 1:
                    rec["scratch_ge1_hours"] += 1
                if it["ai_scratch_cnt"] >= 2:
                    rec["scratch_ge2_hours"] += 1
                if it["ai_scratch_cnt"] == 0 and it["act_s"] >= 600:
                    rec["zero_scratch_act_hours"] += 1

        dogs_list = []
        for rec in dog_map.values():
            dts = sorted(rec.pop("dates"))
            rec["active_days"] = len(dts)
            rec["last_date"] = dts[-1] if dts else ""
            dogs_list.append(rec)

        # 选出近 7 天仍活跃的主力犬（最多 10 只：狗场 6 间 + 影棚 4 只）作为默认 10 犬集合
        ranked_recent = sorted(dogs_list, key=lambda x: (-x["recent_hours"], -x["active_days"], x["site"], x["dog_name"]))
        main10_names = {x["dog_name"] for x in ranked_recent[:10] if x["recent_hours"] > 0} or {x["dog_name"] for x in ranked_recent[:10]}
        for rec in dogs_list:
            rec["is_main10"] = rec["dog_name"] in main10_names
        dogs_list.sort(key=lambda x: (0 if x["is_main10"] else 1, x["site"], -x["active_days"], x["dog_name"]))

        date_map: dict[str, dict[str, Any]] = {}
        for it in pool:
            dt = it["date"]
            dr = date_map.get(dt)
            if dr is None:
                dr = {"date": dt, "dogs": set(), "sites": set(), "valid_hours": 0, "avail_hours": 0, "scratch_hours": 0}
                date_map[dt] = dr
            dr["dogs"].add(it["dog_name"])
            dr["sites"].add(it["site"])
            dr["valid_hours"] += 1
            if it["id"] not in existing_ids:
                dr["avail_hours"] += 1
                if it["ai_scratch_cnt"] >= 1:
                    dr["scratch_hours"] += 1

        dates_list = []
        for dr in sorted(date_map.values(), key=lambda x: x["date"], reverse=True):
            dset = sorted(dr.pop("dogs"))
            sset = sorted(dr.pop("sites"))
            dr["dog_count"] = len(dset)
            dr["dog_names"] = dset
            dr["sites"] = sset
            dates_list.append(dr)

        return {
            "month": month,
            "total_pool_hours": len(pool),
            "avail_hours": len(avail),
            "scratch_ge1_hours": sum(1 for x in avail if x["ai_scratch_cnt"] >= 1),
            "scratch_ge2_hours": sum(1 for x in avail if x["ai_scratch_cnt"] >= 2),
            "scratch_ge3_hours": sum(1 for x in avail if x["ai_scratch_cnt"] >= 3),
            "zero_scratch_act_hours": sum(1 for x in avail if x["ai_scratch_cnt"] == 0 and x["act_s"] >= 600),
            "night_hours": sum(1 for x in avail if x["hour"] >= 22 or x["hour"] < 8),
            "dogs": dogs_list,
            "dates": dates_list,
        }

    data = await asyncio.to_thread(_stats_sync)
    return ok(data)


class ClearUnstartedIn(BaseModel):
    month: str | None = None
    date: str | None = None


@router.post("/slots/clear-unstarted")
async def clear_unstarted_slots(body: ClearUnstartedIn, _user=Depends(get_current_user)):
    """安全清空尚未标注任何片段的待盲标任务（已完标或已标 ≥1 段的数据绝不删除）。"""
    def _clear():
        slots = _load_slots_sync()
        kept = []
        removed = 0
        for s in slots:
            has_work = bool(s.get("completed")) or len(s.get("segments") or []) > 0
            match_scope = True
            if body.date and s.get("date") != body.date:
                match_scope = False
            elif body.month and not str(s.get("date") or "").startswith(body.month):
                match_scope = False
            if not has_work and match_scope:
                removed += 1
            else:
                kept.append(s)
        if removed > 0:
            _save_slots_sync(kept)
        return removed

    removed_cnt = await asyncio.to_thread(_clear)
    return ok({"removed_count": removed_cnt})


def _match_day_part(hr: int, day_part: str) -> bool:
    if day_part == "day":
        return 8 <= hr <= 21
    if day_part == "night":
        return hr >= 22 or hr < 8
    return True


def _pick_for_dog_with_mix(items: list[dict[str, Any]], k: int, mix_mode: str, spread_dates: bool = True) -> list[dict[str, Any]]:
    """为单只狗按策略抽取 k 个时段；spread_dates=True 时优先分散到不同日期避免扎堆同一天。"""
    if k <= 0 or not items:
        return []

    def _diverse_take(pool_sub: list[dict[str, Any]], n: int, used_ids: set[str], used_dates: set[str]) -> list[dict[str, Any]]:
        rem = [x for x in pool_sub if x["id"] not in used_ids]
        random.shuffle(rem)
        if not spread_dates:
            picked = rem[:n]
            for p in picked:
                used_ids.add(p["id"])
            return picked
        out: list[dict[str, Any]] = []
        # 第一轮：优先挑尚未抽过日期的时段
        for x in rem:
            if len(out) >= n:
                break
            if x["date"] not in used_dates:
                out.append(x)
                used_ids.add(x["id"])
                used_dates.add(x["date"])
        # 第二轮：若日期不够再从剩余随机补齐
        if len(out) < n:
            for x in rem:
                if len(out) >= n:
                    break
                if x["id"] not in used_ids:
                    out.append(x)
                    used_ids.add(x["id"])
        return out

    used_ids: set[str] = set()
    used_dates: set[str] = set()
    with_sc = [x for x in items if x["ai_scratch_cnt"] >= 1]
    active_other = [x for x in items if x["ai_scratch_cnt"] == 0 and x["act_s"] >= 450]
    rest_other = [x for x in items if x["ai_scratch_cnt"] == 0 and x["act_s"] < 450]

    if mix_mode == "ai_scratch":
        res = _diverse_take(with_sc, k, used_ids, used_dates)
        if len(res) < k:
            res += _diverse_take(active_other + rest_other, k - len(res), used_ids, used_dates)
        return res

    if mix_mode == "stratified":
        # 均衡分层：约一半（向上取整）抽含 AI 抓挠时段（查簇状邻近漏检），另一半抽无抓挠活跃时段（查纯漏检盲区）
        n_sc = (k + 1) // 2
        res = _diverse_take(with_sc, n_sc, used_ids, used_dates)
        if len(res) < k:
            res += _diverse_take(active_other, k - len(res), used_ids, used_dates)
        if len(res) < k:
            res += _diverse_take(with_sc + rest_other, k - len(res), used_ids, used_dates)
        return res

    # unbiased: 纯随机（优先保证佩戴且非纯死静 act_s >= 300，不足再兜底全部正采时段）
    prim = [x for x in items if x["act_s"] >= 300]
    res = _diverse_take(prim, k, used_ids, used_dates)
    if len(res) < k:
        res += _diverse_take(items, k - len(res), used_ids, used_dates)
    return res


def _stratified_round_robin_by_dog(cands: list[dict[str, Any]], k: int) -> list[dict[str, Any]]:
    """按狗狗轮转均匀抽取 k 条，避免随机全落到同一只高频抓挠狗身上。"""
    if k <= 0 or not cands:
        return []
    by_dog: dict[str, list[dict[str, Any]]] = {}
    for x in cands:
        by_dog.setdefault(x["dog_name"], []).append(x)
    dog_keys = list(by_dog.keys())
    random.shuffle(dog_keys)
    for dk in dog_keys:
        random.shuffle(by_dog[dk])
    chosen: list[dict[str, Any]] = []
    idx = 0
    while len(chosen) < k:
        progressed = False
        for dk in dog_keys:
            arr = by_dog[dk]
            if idx < len(arr):
                chosen.append(arr[idx])
                progressed = True
                if len(chosen) >= k:
                    break
        if not progressed:
            break
        idx += 1
    return chosen


class SampleSlotsIn(BaseModel):
    strategy: str = Field(default="active_random")
    month: str = Field(default="2026-12")
    count: int = Field(default=3, ge=1, le=80)
    hours_per_dog: int = Field(default=3, ge=1, le=8)
    quota_mode: str = Field(default="top_up")          # "top_up" (补齐至每狗 N 小时) | "add" (每狗新增 N 小时)
    dog_mix_mode: str = Field(default="stratified")    # "stratified" | "ai_scratch" | "unbiased"
    min_ai_scratches: int = Field(default=2, ge=1, le=30)
    target_date: str | None = Field(default=None)      # single_day_dogs 指定某天；空=自动挑满编日
    site: str = Field(default="all")                   # "all" | "bolangwang" | "yingpeng"
    dogs: list[str] = Field(default_factory=list)
    day_part: str = Field(default="all")               # "all" | "day" | "night"


@router.post("/slots/sample")
async def sample_new_slots(body: SampleSlotsIn, db: AsyncSession = Depends(get_db), _user=Depends(get_current_user)):
    """多策略智能随机抽样：支持 AI抓挠邻近抽样、单日全犬抽样、全月10犬配额抽样、零抓挠活跃盲区抽样、常规无偏随机。"""
    dog_size, bad_names = await _query_dog_sizes_and_bad_videos(db, body.month)

    def _pick():
        slots = _load_slots_sync()
        existing = {s["id"] for s in slots}
        pool = _build_month_pool_sync(body.month, bad_names, dog_size)

        # 基础过滤（去重 + 场地 + 白天/夜间 + 指定犬只）
        dog_filter = {x.strip() for x in (body.dogs or []) if x and x.strip()}
        avail = []
        for it in pool:
            if it["id"] in existing:
                continue
            if body.site not in ("", "all") and it["site"] != body.site:
                continue
            if not _match_day_part(int(it["hour"]), body.day_part):
                continue
            if dog_filter and it["dog_name"] not in dog_filter:
                continue
            avail.append(it)

        strategy = (body.strategy or "active_random").strip()
        label = _STRATEGY_LABELS.get(strategy, "随机抽样")
        chosen_raw: list[dict[str, Any]] = []
        picked_date_info: str | None = None

        if strategy == "ai_scratch":
            min_sc = max(1, int(body.min_ai_scratches))
            sub = [x for x in avail if x["ai_scratch_cnt"] >= min_sc]
            chosen_raw = _stratified_round_robin_by_dog(sub, body.count)
            label = f"抓挠邻近(≥{min_sc})"

        elif strategy == "zero_scratch_act":
            sub = [x for x in avail if x["ai_scratch_cnt"] == 0 and x["act_s"] >= 600]
            chosen_raw = _stratified_round_robin_by_dog(sub, body.count)
            label = "零检盲区"

        elif strategy == "single_day_dogs":
            t_date = (body.target_date or "").strip()
            if not t_date or t_date == "auto":
                # 自动从在采狗数最多（前 20% 高覆盖日）里随机挑一天
                by_dt: dict[str, set[str]] = {}
                by_dt_cnt: dict[str, int] = {}
                for x in avail:
                    by_dt.setdefault(x["date"], set()).add(x["dog_name"])
                    by_dt_cnt[x["date"]] = by_dt_cnt.get(x["date"], 0) + 1
                if by_dt:
                    max_dogs = max(len(v) for v in by_dt.values())
                    rich_days = [
                        dt for dt, dset in by_dt.items()
                        if len(dset) >= max(1, max_dogs - 1) and by_dt_cnt[dt] >= len(dset) * min(2, body.hours_per_dog)
                    ] or [dt for dt, dset in by_dt.items() if len(dset) == max_dogs]
                    t_date = random.choice(rich_days)
            picked_date_info = t_date
            if t_date:
                day_items = [x for x in avail if x["date"] == t_date]
                by_dog: dict[str, list[dict[str, Any]]] = {}
                for x in day_items:
                    by_dog.setdefault(x["dog_name"], []).append(x)
                for _dog_nm, d_items in sorted(by_dog.items()):
                    chosen_raw.extend(_pick_for_dog_with_mix(d_items, body.hours_per_dog, body.dog_mix_mode, spread_dates=False))
            label = f"单日全犬({body.hours_per_dog}h/犬)"

        elif strategy == "per_dog_month":
            # 若前端未显式传 dogs，则自动取近 7 天活跃的主力 10 只狗
            target_dogs = set(dog_filter)
            if not target_dogs:
                all_dates = sorted({x["date"] for x in pool})
                cutoff = all_dates[-7] if len(all_dates) >= 7 else (all_dates[0] if all_dates else "")
                rec_cnt: dict[str, int] = {}
                tot_cnt: dict[str, int] = {}
                for x in pool:
                    if body.site not in ("", "all") and x["site"] != body.site:
                        continue
                    nm = x["dog_name"]
                    tot_cnt[nm] = tot_cnt.get(nm, 0) + 1
                    if cutoff and x["date"] >= cutoff:
                        rec_cnt[nm] = rec_cnt.get(nm, 0) + 1
                ranked = sorted(tot_cnt.keys(), key=lambda nm: (-rec_cnt.get(nm, 0), -tot_cnt.get(nm, 0), nm))
                target_dogs = {nm for nm in ranked[:10] if rec_cnt.get(nm, 0) > 0} or set(ranked[:10])

            existing_by_dog: dict[str, int] = {}
            for s in slots:
                if str(s.get("date") or "").startswith(body.month):
                    nm = s.get("dog_name", "")
                    existing_by_dog[nm] = existing_by_dog.get(nm, 0) + 1

            by_dog_avail: dict[str, list[dict[str, Any]]] = {}
            for x in avail:
                if x["dog_name"] in target_dogs:
                    by_dog_avail.setdefault(x["dog_name"], []).append(x)

            for nm in sorted(target_dogs):
                need = max(0, body.hours_per_dog - existing_by_dog.get(nm, 0)) if body.quota_mode == "top_up" else body.hours_per_dog
                if need <= 0:
                    continue
                chosen_raw.extend(_pick_for_dog_with_mix(by_dog_avail.get(nm, []), need, body.dog_mix_mode, spread_dates=True))
            label = f"全月配额({body.hours_per_dog}h/犬)"

        else:
            # active_random (无偏基线：白天默认 act_s>=900；夜间睡眠模式允许睡眠/微动 worn_s>=2400)
            if body.day_part == "night":
                sub = [x for x in avail if x["worn_s"] >= 2400]
                label = "夜间随机"
            else:
                # 兼容原 "再随机抽 3 小时" 按钮：若未显式指定 day_part=="all"，保持高活跃 >=900s
                sub = [x for x in avail if x["act_s"] >= 900]
                if len(sub) < body.count:
                    sub = [x for x in avail if x["act_s"] >= 300]
                label = "活跃随机"
            chosen_raw = _stratified_round_robin_by_dog(sub, body.count)

        now = datetime.now(_TZ_CN).isoformat(timespec="seconds")
        added_slots = []
        for it in chosen_raw:
            item = {
                "id": it["id"],
                "date": it["date"],
                "site": it["site"],
                "dog_name": it["dog_name"],
                "size": dog_size.get(it["dog_name"], it.get("size") or "?"),
                "hour": int(it["hour"]),
                "sample_mode": strategy,
                "sample_label": label,
                "completed": False,
                "completed_by": None,
                "completed_at": None,
                "segments": [],
                "created_at": now,
            }
            slots.append(item)
            added_slots.append(item)
        if added_slots:
            _save_slots_sync(slots)
        return {
            "added": added_slots,
            "added_count": len(added_slots),
            "strategy": strategy,
            "sample_label": label,
            "picked_date": picked_date_info,
            "dogs_added": len({x["dog_name"] for x in added_slots}),
        }

    res = await asyncio.to_thread(_pick)
    return ok(res)


def _eval_sync(slots: list[dict[str, Any]], include_partial: bool) -> dict[str, Any]:
    target = [s for s in slots if s.get("completed") or (include_partial and (s.get("segments") or []))]
    if not target:
        return {"evaluated_slots": 0, "gt_total": 0, "models": []}

    gt_total = sum(len(s.get("segments") or []) for s in target)
    results = []
    for model_key, model_label in _EVAL_MODELS:
        tp = fp = fn = pred_total = matched_slots = 0
        for s in target:
            dt, site, dog_name, hr = s["date"], s["site"], s["dog_name"], int(s["hour"])
            ws, we = _slot_window_ts(dt, hr)
            files = sorted(_CACHE_DIR.glob(f"{dt}_{site}_{model_key}_bridge_short*.json"))
            if not files:
                continue
            try:
                d = json.loads(files[-1].read_text(encoding="utf-8"))
            except Exception:
                continue
            dog = next((x for x in (d.get("dogs") or []) if x.get("dog_name") == dog_name), None)
            if not dog:
                continue
            matched_slots += 1
            preds = []
            for e in (dog.get("events") or []):
                if e.get("class_id") != 3:
                    continue
                ps = float(e.get("start_ts") or 0)
                pe = ps + float(e.get("duration_s") or 0)
                if pe >= ws and ps <= we:
                    preds.append((ps - ws, pe - ws))
            gts = [(float(g["start_s"]), float(g["end_s"])) for g in (s.get("segments") or [])]

            pred_total += len(preds)
            gt_hit = [False] * len(gts)
            pred_hit = [False] * len(preds)
            for pi, (ps, pe) in enumerate(preds):
                for gi, (gs, ge) in enumerate(gts):
                    if max(ps, gs) <= min(pe, ge) + 2.0:
                        pred_hit[pi] = True
                        gt_hit[gi] = True
            tp_s = sum(1 for x in gt_hit if x)
            fp_s = sum(1 for x in pred_hit if not x)
            fn_s = len(gts) - tp_s
            tp += tp_s
            fp += fp_s
            fn += fn_s

        if matched_slots == 0:
            continue
        p = tp / (tp + fp) if (tp + fp) > 0 else (1.0 if gt_total == 0 and pred_total == 0 else 0.0)
        r = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2 * p * r / (p + r)) if (p + r) > 0 else 0.0
        results.append({
            "model": model_key,
            "label": model_label,
            "slots_covered": matched_slots,
            "pred_total": pred_total,
            "tp": tp,
            "fp": fp,
            "fn": fn,
            "precision": round(p * 100, 1),
            "recall": round(r * 100, 1),
            "f1": round(f1 * 100, 1),
        })
    results.sort(key=lambda x: (-x["f1"], -x["recall"], -x["precision"]))
    return {"evaluated_slots": len(target), "gt_total": gt_total, "models": results}


@router.get("/evaluate")
async def evaluate_models(include_partial: bool = Query(default=False), _user=Depends(get_current_user)):
    slots = await asyncio.to_thread(_load_slots_sync)
    res = await asyncio.to_thread(_eval_sync, slots, include_partial)
    return ok(res)

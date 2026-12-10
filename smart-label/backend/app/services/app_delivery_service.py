"""App 真实行为事件交付服务：
用与 GR5515 板端完全一致的 8900 端侧 C 模型（默认 train82 @ board）跑真实狗的 24h 原始 IMU，
自动把同一只狗的双项圈（轮换充电）合并成 1 个虚拟自制项圈，并按 0x09 协议格式输出 JSON / CSV。
"""
from __future__ import annotations

from datetime import date as _date, datetime, timedelta, timezone
import csv
import io
import json
import os
from pathlib import Path
import re
import time
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.services import edge_client
from app.services.dog_name_service import dog_index

TZ_CN = timezone(timedelta(hours=8))
CACHE_DIR = Path(settings.nas_root) / "_smart_label_meta" / "app_delivery"
_DAY_DIR_RE = re.compile(r"^(\d{4})_(\d{1,2})_(\d{1,2})_([A-Za-z0-9_-]+)$")
_IMU_FILE_RE = re.compile(r"_imu(\d+)_raw\.csv$", re.IGNORECASE)

# 0x09 协议类别映射（与 libpetbehavior.a 完全一致）
LABEL_TO_CLS: dict[str, int] = {
    "未佩戴": 0,
    "静止/休息": 1,
    "睡觉": 1,
    "休息": 1,
    "静止": 1,
    "活动": 2,
    "行走": 2,
    "奔跑": 2,
    "甩身体": 2,
    "甩头/抖身": 2,
    "甩动": 2,
    "抓挠": 3,
}
CLS_NAMES: dict[int, str] = {0: "未佩戴", 1: "静止/休息", 2: "活动", 3: "抓挠"}
# 双项圈重叠优先级：佩戴行为（抓挠 > 活动 > 静止）永远覆盖充电中的「未佩戴」
CLS_PRIORITY: dict[int, int] = {3: 4, 2: 3, 1: 2, 0: 1}


def _parse_ts_sec(ts_str: str | None) -> float | None:
    if not ts_str:
        return None
    s = str(ts_str).strip()
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S"):
        try:
            # edge_service / label_service timestamps from raw CSV are Beijing wall-clock
            dt = datetime.strptime(s[:26], fmt).replace(tzinfo=TZ_CN)
            return dt.timestamp()
        except ValueError:
            continue
    return None


def _day_dir_for(date_str: str, site: str) -> Path | None:
    raw_root = Path(settings.nas_root) / "data_raw"
    if not raw_root.is_dir():
        return None
    try:
        dt = _date.fromisoformat(date_str)
    except ValueError:
        return None
    # Try both unpadded (2026_12_7_bolangwang) and zero-padded (2026_12_07_bolangwang)
    for name in (f"{dt.year}_{dt.month}_{dt.day}_{site}", f"{dt.year}_{dt.month:02d}_{dt.day:02d}_{site}"):
        p = raw_root / name
        if p.is_dir():
            return p
    return None


async def list_available_days(db: AsyncSession, limit: int = 30, model: str = "v11_micro_kd61_b045") -> list[dict[str, Any]]:
    raw_root = Path(settings.nas_root) / "data_raw"
    if not raw_root.is_dir():
        return []
    idx = await dog_index(db)
    found: list[tuple[str, str, Path]] = []
    for entry in raw_root.iterdir():
        if not entry.is_dir():
            continue
        m = _DAY_DIR_RE.match(entry.name)
        if not m:
            continue
        y, mo, d, site = int(m.group(1)), int(m.group(2)), int(m.group(3)), m.group(4)
        try:
            date_iso = _date(y, mo, d).isoformat()
        except ValueError:
            continue
        found.append((date_iso, site, entry))
    found.sort(key=lambda x: (x[0], x[1]), reverse=True)

    out: list[dict[str, Any]] = []
    for date_iso, site, dpath in found[:limit]:
        dog_imus: dict[str, set[str]] = {}
        dog_csvs: dict[str, int] = {}
        csv_count = 0
        for f in dpath.iterdir():
            if not f.is_file():
                continue
            im = _IMU_FILE_RE.search(f.name)
            if not im:
                continue
            csv_count += 1
            imu_id = f"IMU{im.group(1)}"
            dog_name = idx.name(imu_id, site=site, date_str=date_iso) or imu_id
            dog_imus.setdefault(dog_name, set()).add(imu_id)
            dog_csvs[dog_name] = dog_csvs.get(dog_name, 0) + 1
        if csv_count == 0:
            continue
        # Check cached dogs for default config (train82 + bridge_short + ckpt)
        day_cached_all = (CACHE_DIR / f"{date_iso}_{site}_{model}_bridge_short_ckpt.json").exists()
        dogs_list = []
        cached_dogs = 0
        for dn, imus in sorted(dog_imus.items()):
            d_cached = day_cached_all or (CACHE_DIR / "dogs" / f"{date_iso}_{site}_{dn}_{model}_bridge_short_ckpt.json").exists()
            if d_cached:
                cached_dogs += 1
            dogs_list.append({
                "dog_name": dn,
                "imus": sorted(list(imus), key=lambda x: int(x[3:]) if x[3:].isdigit() else 0),
                "csv_count": dog_csvs.get(dn, 0),
                "cached": d_cached,
            })
        out.append({
            "date": date_iso,
            "site": site,
            "dir_name": dpath.name,
            "csv_count": csv_count,
            "cached_dogs": cached_dogs,
            "dogs": dogs_list,
        })
    return out



def _board_state_absorb(
    runs: list[dict[str, Any]],
    notworn_min_s: float = 120.0,
    active_min_s: float = 15.0,
    still_min_s: float = 30.0,
) -> list[dict[str, Any]]:
    """与 GR5515 板端 tm_post.c 完全一致的三级状态吸收（消除双项圈融合/整点切文件产生的短碎片）：
    Stage 1: 未佩戴(0) < 120s -> 静止/休息(1)，合并相邻同类段（<=1s）
    Stage 2: 活动(2) < 15s -> 静止/休息(1)，合并相邻同类段（<=1s）
    Stage 3: 静止/休息(1) < 30s -> 活动(2)，合并相邻同类段（<=1s）
    抓挠(3) 不受影响。
    """
    def _pass(items: list[dict[str, Any]], src_cls: int, dst_cls: int, min_s: float) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for it in items:
            r = dict(it)
            dur = r["end_s"] - r["start_s"]
            if min_s > 0 and r["cls"] == src_cls and dur < min_s:
                r["cls"] = dst_cls
            if out and out[-1]["cls"] == r["cls"] and r["start_s"] <= out[-1]["end_s"] + 1:
                m = out[-1]
                d1 = m["end_s"] - m["start_s"]
                d2 = r["end_s"] - r["start_s"]
                m["conf"] = (m["conf"] * d1 + r["conf"] * d2) / max(1, d1 + d2)
                m["end_s"] = max(m["end_s"], r["end_s"])
                if not r.get("interpolated") and m.get("interpolated"):
                    m["interpolated"] = False
                    if r.get("source_imu"):
                        m["source_imu"] = r["source_imu"]
            else:
                out.append(r)
        return out

    cur = _pass(runs, 0, 1, notworn_min_s)
    cur = _pass(cur, 2, 1, active_min_s)
    cur = _pass(cur, 1, 2, still_min_s)
    return cur


def _slice_0x09_segments(
    merged_runs: list[dict[str, Any]],
    slice_checkpoints: bool = True,
) -> list[dict[str, Any]]:
    """按 libpetbehavior.a 的 0x09 切段规则切分长稳态段：
    - 未佩戴：首段 120s，之后每 600s 切一段
    - 静止/休息：每 1800s 切一段
    - 单条最长 3600s
    """
    events: list[dict[str, Any]] = []
    seq = 0
    for run in merged_runs:
        cls = int(run["cls"])
        a = float(run["start_ts"])
        b = float(run["end_ts"])
        conf = int(round(run["conf"]))
        interp = bool(run.get("interpolated", False))
        src_imu = run.get("source_imu", "")
        if b - a < 0.5:
            continue

        if not slice_checkpoints:
            seq += 1
            events.append(_make_event(seq, a, b - a, cls, conf, interp, src_imu))
            continue

        cur = a
        first_nw = True
        while cur < b - 0.4:
            if cls == 0:
                step = 120.0 if first_nw else 600.0
                first_nw = False
            elif cls == 1:
                step = 1800.0
            else:
                step = 3600.0
            nxt = min(b, cur + step)
            if nxt - cur >= 0.5:
                seq += 1
                events.append(_make_event(seq, cur, nxt - cur, cls, conf, interp, src_imu))
            cur = nxt
    return events


def _make_event(seq: int, start_ts: float, dur_s: float, cls: int, conf: int, interpolated: bool, source_imu: str) -> dict[str, Any]:
    ts_int = int(round(start_ts))
    dt = datetime.fromtimestamp(ts_int, TZ_CN)
    return {
        "seq": seq,
        "start_ts": ts_int,
        "start_time": dt.isoformat(),
        "duration_s": round(dur_s, 1),
        "class_id": cls,
        "class_name": CLS_NAMES.get(cls, f"?{cls}"),
        "confidence": max(0, min(100, int(conf))),
        "flags": 1,  # bit0=1: Unix 秒已校时（与 BLE 0x09 协议一致）
        "interpolated": interpolated,
        "source_imu": source_imu,
    }


def _merge_dog_day(
    date_str: str,
    dog_name: str,
    imu_ids: list[str],
    raw_segments: list[dict[str, Any]],
    gap_mode: str = "bridge_short",
    slice_checkpoints: bool = True,
) -> dict[str, Any]:
    """把同一只狗的多个 WitMotion 项圈（轮换佩戴）合并成 1 个虚拟自制项圈的 24h 事件流。"""
    day_dt = datetime.fromisoformat(date_str).replace(tzinfo=TZ_CN)
    day_start = int(day_dt.timestamp())
    day_end = day_start + 86400

    # 1 秒栅格融合（86400 槽，极快且无浮点边界抖动）
    sec_cls = [-1] * 86400
    sec_conf = [0] * 86400
    sec_imu = [""] * 86400

    for sg in raw_segments:
        cls = int(sg["cls"])
        prio = CLS_PRIORITY.get(cls, 0)
        conf = int(sg["conf"])
        imu_id = str(sg.get("imu_id") or "")
        s0 = max(0, int(round(sg["start_ts"] - day_start)))
        s1 = min(86400, int(round(sg["end_ts"] - day_start)))
        for t in range(s0, s1):
            cur_c = sec_cls[t]
            if cur_c < 0 or prio > CLS_PRIORITY.get(cur_c, 0) or (prio == CLS_PRIORITY.get(cur_c, 0) and conf > sec_conf[t]):
                sec_cls[t] = cls
                sec_conf[t] = conf
                sec_imu[t] = imu_id

    covered_raw_s = sum(1 for c in sec_cls if c >= 0)

    # 提取原始连续段（含空洞）
    runs: list[dict[str, Any]] = []
    t = 0
    while t < 86400:
        c = sec_cls[t]
        j = t + 1
        conf_sum = sec_conf[t]
        while j < 86400 and sec_cls[j] == c:
            conf_sum += sec_conf[j]
            j += 1
        runs.append({
            "cls": c,  # -1 表示采集断档空洞
            "start_s": t,
            "end_s": j,
            "conf": (conf_sum / max(1, j - t)) if c >= 0 else 0,
            "interpolated": False,
            "source_imu": sec_imu[t] if c >= 0 else "",
        })
        t = j

    # 统计原始断档（仅计首尾有效数据之间的断档，或全天缺失）
    gaps: list[dict[str, Any]] = []
    for r in runs:
        if r["cls"] == -1:
            gaps.append({
                "start_ts": day_start + r["start_s"],
                "start_time": datetime.fromtimestamp(day_start + r["start_s"], TZ_CN).isoformat(),
                "duration_s": r["end_s"] - r["start_s"],
            })

    # 模拟板端连续运行的断档处理（绝不编造抓挠/活动，只桥接稳态）
    filled_runs: list[dict[str, Any]] = []
    for i, r in enumerate(runs):
        if r["cls"] >= 0:
            filled_runs.append(r)
            continue
        dur = r["end_s"] - r["start_s"]
        prev_r = runs[i - 1] if i > 0 else None
        next_r = runs[i + 1] if i + 1 < len(runs) else None
        bridged = False
        if gap_mode == "bridge_short" and dur <= 300 and prev_r and next_r and prev_r["cls"] in (0, 1) and prev_r["cls"] == next_r["cls"]:
            filled_runs.append({**r, "cls": prev_r["cls"], "conf": 100, "interpolated": True, "source_imu": "bridged"})
            bridged = True
        elif gap_mode == "smooth_demo":
            # 演示平滑：前后稳态衔接（若前后都是 0/1，取较稳态；首尾空洞不强填）
            if prev_r and next_r and prev_r["cls"] in (0, 1) and next_r["cls"] in (0, 1):
                fill_cls = prev_r["cls"] if prev_r["cls"] == next_r["cls"] else 1
                filled_runs.append({**r, "cls": fill_cls, "conf": 100, "interpolated": True, "source_imu": "bridged"})
                bridged = True
            elif prev_r and next_r and dur <= 180:
                filled_runs.append({**r, "cls": 1, "conf": 100, "interpolated": True, "source_imu": "bridged"})
                bridged = True
        if not bridged:
            pass  # strict 或超长断档：如实留空

    # 合并相邻同类段（保持 interpolated 标记区分或合并）
    merged: list[dict[str, Any]] = []
    for r in filled_runs:
        if (
            merged
            and merged[-1]["cls"] == r["cls"]
            and merged[-1]["end_s"] == r["start_s"]
            and merged[-1]["interpolated"] == r["interpolated"]
        ):
            m = merged[-1]
            d1 = m["end_s"] - m["start_s"]
            d2 = r["end_s"] - r["start_s"]
            m["conf"] = (m["conf"] * d1 + r["conf"] * d2) / max(1, d1 + d2)
            m["end_s"] = r["end_s"]
        else:
            merged.append(dict(r))

    # 双项圈融合后再走一遍板端同款三级状态吸收（120s 未佩戴 / 15s 活动 / 30s 静止）
    merged = _board_state_absorb(merged, notworn_min_s=120.0, active_min_s=15.0, still_min_s=30.0)

    # 转为绝对 Unix 时间并按 0x09 规则切段
    abs_runs = [
        {
            "cls": m["cls"],
            "start_ts": day_start + m["start_s"],
            "end_ts": day_start + m["end_s"],
            "conf": m["conf"],
            "interpolated": m["interpolated"],
            "source_imu": m["source_imu"],
        }
        for m in merged
    ]
    events = _slice_0x09_segments(abs_runs, slice_checkpoints=slice_checkpoints)

    # 汇总指标
    by_cls_s = {0: 0.0, 1: 0.0, 2: 0.0, 3: 0.0}
    scratch_cnt = 0
    for ev in events:
        by_cls_s[ev["class_id"]] = by_cls_s.get(ev["class_id"], 0.0) + ev["duration_s"]
        if ev["class_id"] == 3:
            scratch_cnt += 1

    return {
        "device_id": f"virtual_collar_{dog_name}",
        "dog_name": dog_name,
        "source_imus": imu_ids,
        "coverage": {
            "raw_covered_s": covered_raw_s,
            "raw_coverage_pct": round(100.0 * covered_raw_s / 86400.0, 1),
            "gap_count": len(gaps),
            "gap_total_s": sum(g["duration_s"] for g in gaps),
            "gaps": gaps[:20],
        },
        "summary": {
            "event_count": len(events),
            "scratch_count": scratch_cnt,
            "scratch_s": round(by_cls_s[3], 1),
            "active_s": round(by_cls_s[2], 1),
            "rest_s": round(by_cls_s[1], 1),
            "unworn_s": round(by_cls_s[0], 1),
        },
        "events": events,
    }


async def generate_delivery(
    db: AsyncSession,
    date_str: str,
    site: str,
    model: str = "train82",
    gap_mode: str = "bridge_short",
    dog_names: list[str] | None = None,
    slice_checkpoints: bool = True,
    force: bool = False,
) -> dict[str, Any]:
    dpath = _day_dir_for(date_str, site)
    if not dpath:
        raise ValueError(f"NAS 上找不到目录：{date_str} / {site}")

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    dog_cache_dir = CACHE_DIR / "dogs"
    dog_cache_dir.mkdir(parents=True, exist_ok=True)
    cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}"
    cache_file = CACHE_DIR / f"{date_str}_{site}_{cfg_suffix}.json"
    if not force and not dog_names and cache_file.exists():
        try:
            return json.loads(cache_file.read_text(encoding="utf-8"))
        except Exception:
            pass

    # If full-day cache exists and user requested a subset of dogs, serve instantly from cache!
    if not force and dog_names and cache_file.exists():
        try:
            full = json.loads(cache_file.read_text(encoding="utf-8"))
            want_set = set(dog_names)
            sub_dogs = [d for d in (full.get("dogs") or []) if d.get("dog_name") in want_set]
            if len(sub_dogs) == len(want_set):
                return {**full, "dogs": sub_dogs, "elapsed_s": 0.0}
        except Exception:
            pass

    idx = await dog_index(db)
    want_dogs = set(dog_names) if dog_names else None

    # 1. 收集当天所有目标狗及其 IMU CSV；已按狗缓存且非 force 的直接复用，避免重复推理
    dog_imus: dict[str, set[str]] = {}
    dog_files: dict[str, list[tuple[str, str]]] = {}  # dog_name -> [(imu_id, rel_path)]
    for f in sorted(dpath.iterdir()):
        if not f.is_file():
            continue
        im = _IMU_FILE_RE.search(f.name)
        if not im:
            continue
        imu_id = f"IMU{im.group(1)}"
        dog_name = idx.name(imu_id, site=site, date_str=date_str) or imu_id
        if want_dogs and dog_name not in want_dogs:
            continue
        dog_imus.setdefault(dog_name, set()).add(imu_id)
        dog_files.setdefault(dog_name, []).append((imu_id, f"data_raw/{dpath.name}/{f.name}"))

    if not dog_imus:
        raise ValueError(f"{date_str} ({site}) 没有找到匹配的 IMU 原始文件")

    cached_dog_map: dict[str, dict[str, Any]] = {}
    items: list[dict[str, Any]] = []
    item_meta: dict[str, tuple[str, str]] = {}

    for dn in sorted(dog_imus.keys()):
        dc_file = dog_cache_dir / f"{date_str}_{site}_{dn}_{cfg_suffix}.json"
        if not force and dc_file.exists():
            try:
                cached_dog_map[dn] = json.loads(dc_file.read_text(encoding="utf-8"))
                continue
            except Exception:
                pass
        for imu_id, rel_path in dog_files.get(dn) or []:
            sid = f"{dn}__{imu_id}__{Path(rel_path).name}"
            items.append({"sample_id": sid, "path": rel_path})
            item_meta[sid] = (dn, imu_id)

    # 2. 只对未缓存的狗批量调 8900 端侧 C 模型（mode="board"）
    t0 = time.time()
    dog_raw_segs: dict[str, list[dict[str, Any]]] = {dn: [] for dn in dog_imus if dn not in cached_dog_map}
    ok_files = 0
    err_files = 0

    if items:
        batch_res = await edge_client.infer_batch(items, model=model, post_mode="board")
        for entry in batch_res:
            sid = str(entry.get("sample_id") or "")
            meta = item_meta.get(sid)
            if not meta:
                continue
            dog_name, imu_id = meta
            if not entry.get("ok"):
                err_files += 1
                continue
            ok_files += 1
            res = entry.get("result") or {}
            segs_map = res.get("segments") or {}
            for lbl, sg_list in segs_map.items():
                cls = LABEL_TO_CLS.get(str(lbl).strip())
                if cls is None:
                    continue
                for sg in sg_list or []:
                    s_ts = _parse_ts_sec(sg.get("start_ts"))
                    e_ts = _parse_ts_sec(sg.get("end_ts"))
                    if s_ts is None or e_ts is None or e_ts <= s_ts:
                        continue
                    conf_raw = float(sg.get("conf_mean") or sg.get("conf") or sg.get("conf_max") or 1.0)
                    conf_pct = int(round(conf_raw * 100.0)) if conf_raw <= 1.0 else int(round(conf_raw))
                    dog_raw_segs[dog_name].append({
                        "cls": cls,
                        "start_ts": s_ts,
                        "end_ts": e_ts,
                        "conf": max(0, min(100, conf_pct)),
                        "imu_id": imu_id,
                    })
    elapsed_s = round(time.time() - t0, 2)

    # 3. 按狗合并双项圈并写入单狗缓存
    dogs_out: list[dict[str, Any]] = []
    for dn in sorted(dog_imus.keys()):
        if dn in cached_dog_map:
            dogs_out.append(cached_dog_map[dn])
            continue
        imus_sorted = sorted(list(dog_imus[dn]), key=lambda x: int(x[3:]) if x[3:].isdigit() else 0)
        dog_obj = _merge_dog_day(
            date_str=date_str,
            dog_name=dn,
            imu_ids=imus_sorted,
            raw_segments=dog_raw_segs.get(dn) or [],
            gap_mode=gap_mode,
            slice_checkpoints=slice_checkpoints,
        )
        dc_file = dog_cache_dir / f"{date_str}_{site}_{dn}_{cfg_suffix}.json"
        tmp_d = dc_file.with_suffix(".tmp")
        tmp_d.write_text(json.dumps(dog_obj, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp_d, dc_file)
        dogs_out.append(dog_obj)

    payload = {
        "schema_version": "0x09-app-delivery-v1",
        "date": date_str,
        "site": site,
        "model": f"edge:{model}@board",
        "gap_mode": gap_mode,
        "slice_checkpoints": slice_checkpoints,
        "generated_at": datetime.now(TZ_CN).isoformat(),
        "elapsed_s": elapsed_s,
        "source_files": {"total": len(items), "ok": ok_files, "error": err_files},
        "dogs": dogs_out,
    }

    if not want_dogs:
        tmp = cache_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, cache_file)

    return payload


def delivery_to_csv(payload: dict[str, Any], dog_name: str | None = None) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["date", "site", "device_id", "dog_name", "seq", "start_ts", "start_time", "duration_s", "class_id", "class_name", "confidence", "flags", "interpolated", "source_imu"])
    for d in payload.get("dogs") or []:
        if dog_name and d.get("dog_name") != dog_name:
            continue
        for ev in d.get("events") or []:
            w.writerow([
                payload.get("date"), payload.get("site"), d.get("device_id"), d.get("dog_name"),
                ev["seq"], ev["start_ts"], ev["start_time"], ev["duration_s"],
                ev["class_id"], ev["class_name"], ev["confidence"], ev["flags"],
                ev["interpolated"], ev["source_imu"],
            ])
    return buf.getvalue()


# ── 批量多日后台推理任务 & 批量导出 ───────────────────────────────────────
_BATCH_STATE: dict[str, Any] = {
    "running": False,
    "status": "idle",   # idle | running | done | error
    "total": 0,
    "done": 0,
    "current": "",
    "started_at": 0.0,
    "finished_at": 0.0,
    "errors": [],
    "params": {},
}


def get_batch_status() -> dict[str, Any]:
    return dict(_BATCH_STATE)


async def run_batch_generate_bg(
    start_date: str,
    end_date: str,
    site: str = "__all",
    model: str = "train82",
    gap_mode: str = "bridge_short",
    dog_names: list[str] | None = None,
    slice_checkpoints: bool = True,
    force: bool = False,
) -> None:
    from app.db.session import SessionLocal

    _BATCH_STATE.update({
        "running": True,
        "status": "running",
        "total": 0,
        "done": 0,
        "current": "正在扫描日期目录...",
        "started_at": round(time.time(), 1),
        "finished_at": 0.0,
        "errors": [],
        "params": {"start_date": start_date, "end_date": end_date, "site": site, "gap_mode": gap_mode},
    })
    try:
        async with SessionLocal() as db:
            all_days = await list_available_days(db, limit=90)
        targets = [
            d for d in all_days
            if start_date <= d["date"] <= end_date and (site == "__all" or d["site"] == site)
        ]
        targets.sort(key=lambda x: (x["date"], x["site"]))
        _BATCH_STATE["total"] = len(targets)
        if not targets:
            _BATCH_STATE.update({"running": False, "status": "done", "current": "所选日期范围内没有可用原始数据", "finished_at": round(time.time(), 1)})
            return

        for idx_i, item in enumerate(targets, 1):
            d_str, st_name = item["date"], item["site"]
            _BATCH_STATE["current"] = f"正在推理 {d_str} · {st_name} ({idx_i}/{len(targets)})..."
            try:
                async with SessionLocal() as db:
                    await generate_delivery(
                        db=db,
                        date_str=d_str,
                        site=st_name,
                        model=model,
                        gap_mode=gap_mode,
                        dog_names=dog_names,
                        slice_checkpoints=slice_checkpoints,
                        force=force,
                    )
            except Exception as exc:
                _BATCH_STATE["errors"].append(f"{d_str} {st_name}: {exc}")
            _BATCH_STATE["done"] = idx_i

        _BATCH_STATE.update({
            "running": False,
            "status": "done",
            "current": f"批量推理完成：{len(targets)} 个日期/场地（失败 {len(_BATCH_STATE['errors'])}）",
            "finished_at": round(time.time(), 1),
        })
    except Exception as exc:
        _BATCH_STATE.update({
            "running": False,
            "status": "error",
            "current": f"批量推理异常：{exc}",
            "finished_at": round(time.time(), 1),
        })


async def collect_batch_export(
    db: AsyncSession,
    start_date: str,
    end_date: str,
    site: str = "__all",
    model: str = "train82",
    gap_mode: str = "bridge_short",
    dog_names: list[str] | None = None,
    slice_checkpoints: bool = True,
) -> dict[str, Any]:
    """汇总指定日期范围内已缓存的所有日期/场地结果（若未缓存则提示先批量推理）。"""
    all_days = await list_available_days(db, limit=90)
    targets = [
        d for d in all_days
        if start_date <= d["date"] <= end_date and (site == "__all" or d["site"] == site)
    ]
    targets.sort(key=lambda x: (x["date"], x["site"]))
    if not targets:
        raise ValueError(f"{start_date} 到 {end_date} 范围内没有可用数据")

    want_dogs = set(dog_names) if dog_names else None
    cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}"
    dog_cache_dir = CACHE_DIR / "dogs"

    days_out: list[dict[str, Any]] = []
    missing_days: list[str] = []

    for item in targets:
        d_str, st_name = item["date"], item["site"]
        cache_file = CACHE_DIR / f"{d_str}_{st_name}_{cfg_suffix}.json"
        day_payload = None
        if cache_file.exists():
            try:
                day_payload = json.loads(cache_file.read_text(encoding="utf-8"))
            except Exception:
                day_payload = None
        if day_payload is None:
            # 尝试从单狗缓存拼装
            dogs_loaded = []
            for dg in item["dogs"]:
                dn = dg["dog_name"]
                if want_dogs and dn not in want_dogs:
                    continue
                dcf = dog_cache_dir / f"{d_str}_{st_name}_{dn}_{cfg_suffix}.json"
                if dcf.exists():
                    try:
                        dogs_loaded.append(json.loads(dcf.read_text(encoding="utf-8")))
                    except Exception:
                        pass
            if dogs_loaded:
                day_payload = {
                    "date": d_str,
                    "site": st_name,
                    "model": f"edge:{model}@board",
                    "gap_mode": gap_mode,
                    "slice_checkpoints": slice_checkpoints,
                    "dogs": dogs_loaded,
                }
        if day_payload is None:
            missing_days.append(f"{d_str}({st_name})")
            continue
        dogs_filtered = [
            {**d, "site": st_name}
            for d in (day_payload.get("dogs") or [])
            if (not want_dogs or d.get("dog_name") in want_dogs)
        ]
        if dogs_filtered:
            days_out.append({
                "date": d_str,
                "site": st_name,
                "dogs": dogs_filtered,
            })

    if not days_out:
        raise ValueError(f"所选日期范围尚未生成推理缓存（待生成：{', '.join(missing_days[:6])}），请先点击「批量端侧推理」")

    return {
        "schema_version": "0x09-app-delivery-batch-v1",
        "start_date": start_date,
        "end_date": end_date,
        "site": site,
        "model": f"edge:{model}@board",
        "gap_mode": gap_mode,
        "slice_checkpoints": slice_checkpoints,
        "generated_at": datetime.now(TZ_CN).isoformat(),
        "included_days": len(days_out),
        "missing_days": missing_days,
        "days": days_out,
    }


def batch_delivery_to_csv(batch_payload: dict[str, Any]) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["date", "site", "device_id", "dog_name", "seq", "start_ts", "start_time", "duration_s", "class_id", "class_name", "confidence", "flags", "interpolated", "source_imu"])
    for day in batch_payload.get("days") or []:
        d_str = day.get("date")
        st_name = day.get("site")
        for d in day.get("dogs") or []:
            for ev in d.get("events") or []:
                w.writerow([
                    d_str, st_name, d.get("device_id"), d.get("dog_name"),
                    ev["seq"], ev["start_ts"], ev["start_time"], ev["duration_s"],
                    ev["class_id"], ev["class_name"], ev["confidence"], ev["flags"],
                    ev["interpolated"], ev["source_imu"],
                ])
    return buf.getvalue()

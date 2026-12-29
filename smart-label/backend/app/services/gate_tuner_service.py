"""物理门控交互式调试 & 跨日防退化回归服务。

支持：
1. 从锁定盲测集（#23/#24/#31/#32）与任意日期项目（如 #377/#378）抽取抓挠候选段的 6 轴物理指标（磁盘缓存秒开）；
2. 持久化用户对每条片段的反馈标记（tp=真抓挠 / fp=误识别 / boundary=起止偏大）；
3. 读写「小型犬 / 中大型犬」双套线上物理门控参数（写入 NAS 共享文件，label_service 自动热加载，无需重启）。
"""

from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import numpy as np
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.services.class_eda_service import _parse_ts, _read_csv_slice
from app.services.model_test_service import task_segments

NAS = Path(settings.nas_root)
TUNER_DIR = NAS / ".gate_tuner"
FEEDBACK_PATH = TUNER_DIR / "feedback.json"
LIVE_GATE_PATH = TUNER_DIR / "live_gate.json"
CACHE_DIR = TUNER_DIR / "cache"
CACHE_VER = "v2"

IMU_RE = re.compile(r"imu(\d+)", re.IGNORECASE)

# 各场地小型犬 IMU 编号（影棚: bibi=1/2, 小满=7/8；深圳: 小白=9/10, 旺财=15/16）
SMALL_IMUS_BY_SITE = {
    "yingpeng": {1, 2, 7, 8},
    "shenzhen": {9, 10, 15, 16},
}

DEFAULT_SINGLE_GATE = {
    "enabled": True,
    "min_acc_rms": 0.08,
    "min_gyro_rms": 18.0,
    "walk_band_hi": 3.2,      # 2.6 或 3.2 Hz
    "max_walk_acc": 0.12,
    "min_sc_gyro": 0.25,
    "min_dom_gyro_hz": 3.0,
    "spec_logic": "or",       # "or"（严格：任一超标即拦） 或 "and"（宽松：步频高且主频低才拦）
    "trim_split": True,
    "max_dur_s": 120.0,
}

DEFAULT_LIVE_CONFIG = {
    "small": dict(DEFAULT_SINGLE_GATE),
    "medlarge": dict(DEFAULT_SINGLE_GATE),
    "updated_at": None,
}

SET_META = {
    23: ("#23 影棚小型犬", "srv:train103@viterbi_strict", "small"),
    24: ("#24 影棚中大型犬", "srv:train102@viterbi_strict", "medlarge"),
    31: ("#31 深圳小型犬", "srv:train103@viterbi_strict", "small"),
    32: ("#32 深圳中大型犬", "srv:train102@viterbi_strict", "medlarge"),
}


def infer_size_group(sample_code: str, csv_rel: str) -> str:
    low = (csv_rel or "").lower()
    m = IMU_RE.search(sample_code or "") or IMU_RE.search(low)
    imu_n = int(m.group(1)) if m else -1
    if "yingpeng" in low or ("bolangwang" not in low and "shenzhen" not in low and "sz" not in low and imu_n in {1, 2, 7, 8}):
        return "small" if imu_n in SMALL_IMUS_BY_SITE["yingpeng"] else "medlarge"
    if "shenzhen" in low or "_sz_" in low or "leinuo" in low:
        return "small" if imu_n in SMALL_IMUS_BY_SITE["shenzhen"] else "medlarge"
    return "medlarge"


def load_feedback() -> dict[str, dict[str, Any]]:
    if not FEEDBACK_PATH.is_file():
        return {}
    try:
        d = json.loads(FEEDBACK_PATH.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def save_feedback(item_key: str, verdict: str, note: str = "") -> dict[str, Any]:
    TUNER_DIR.mkdir(parents=True, exist_ok=True)
    fb = load_feedback()
    if verdict in ("", "clear", "none"):
        fb.pop(item_key, None)
    else:
        fb[item_key] = {
            "verdict": verdict,
            "note": note,
            "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        }
    FEEDBACK_PATH.write_text(json.dumps(fb, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"item_key": item_key, "verdict": verdict, "total_feedback": len(fb)}


def load_live_config() -> dict[str, Any]:
    if not LIVE_GATE_PATH.is_file():
        return json.loads(json.dumps(DEFAULT_LIVE_CONFIG))
    try:
        raw = json.loads(LIVE_GATE_PATH.read_text(encoding="utf-8"))
        out = json.loads(json.dumps(DEFAULT_LIVE_CONFIG))
        for grp in ("small", "medlarge"):
            if isinstance(raw.get(grp), dict):
                out[grp].update(raw[grp])
        out["updated_at"] = raw.get("updated_at")
        return out
    except Exception:
        return json.loads(json.dumps(DEFAULT_LIVE_CONFIG))


def save_live_config(cfg: dict[str, Any]) -> dict[str, Any]:
    TUNER_DIR.mkdir(parents=True, exist_ok=True)
    out = load_live_config()
    for grp in ("small", "medlarge"):
        if isinstance(cfg.get(grp), dict):
            g = cfg[grp]
            out[grp] = {
                "enabled": bool(g.get("enabled", True)),
                "min_acc_rms": round(float(g.get("min_acc_rms", 0.08)), 4),
                "min_gyro_rms": round(float(g.get("min_gyro_rms", 18.0)), 2),
                "walk_band_hi": float(g.get("walk_band_hi", 3.2)),
                "max_walk_acc": round(float(g.get("max_walk_acc", 0.12)), 4),
                "min_sc_gyro": round(float(g.get("min_sc_gyro", 0.25)), 4),
                "min_dom_gyro_hz": round(float(g.get("min_dom_gyro_hz", 3.0)), 2),
                "spec_logic": "and" if g.get("spec_logic") == "and" else "or",
                "trim_split": bool(g.get("trim_split", True)),
            }
    out["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    LIVE_GATE_PATH.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    return out


def _compute_seg_metrics(csv_path: Path, start_str: str, end_str: str) -> dict[str, float] | None:
    arr = _read_csv_slice(csv_path, start_str, end_str, pad_s=1.0)
    if arr is None:
        return None
    t0, t1 = _parse_ts(start_str), _parse_ts(end_str)
    if t0 is None or t1 is None or t1 <= t0:
        return None
    t = arr[:, 0]
    m = (t >= t0) & (t <= t1)
    if int(m.sum()) < 25:
        return None
    ti, ai, gi = t[m], arr[m, 1:4], arr[m, 4:7]
    diffs = np.diff(ti)
    pos = diffs[diffs > 0]
    dt = float(np.median(pos)) if len(pos) > 0 else 0.02
    fs = 1.0 / dt if (0.005 < dt < 0.1) else 50.0
    n = len(ti)
    win = np.hanning(n)
    freqs = np.fft.rfftfreq(n, d=1.0 / fs)
    psd_a = sum(np.abs(np.fft.rfft((ai[:, k] - ai[:, k].mean()) * win)) ** 2 for k in range(3))
    psd_g = sum(np.abs(np.fft.rfft((gi[:, k] - gi[:, k].mean()) * win)) ** 2 for k in range(3))
    tot_a = float(psd_a[(freqs >= 0.5) & (freqs <= 15.0)].sum()) + 1e-12
    tot_g = float(psd_g[(freqs >= 0.5) & (freqs <= 15.0)].sum()) + 1e-12

    m_f = (freqs >= 1.0) & (freqs <= 12.0)
    dom_a = float(freqs[m_f][int(np.argmax(psd_a[m_f]))]) if m_f.any() else 0.0
    dom_g = float(freqs[m_f][int(np.argmax(psd_g[m_f]))]) if m_f.any() else 0.0

    acc_rms = float(np.sqrt(np.mean((ai - ai.mean(axis=0)) ** 2)))
    gyro_rms = float(np.sqrt(np.mean((gi - gi.mean(axis=0)) ** 2)))

    return {
        "dur_s": round(t1 - t0, 2),
        "acc_rms": round(acc_rms, 4),
        "gyro_rms": round(gyro_rms, 2),
        "dom_f_acc": round(dom_a, 2),
        "dom_f_gyro": round(dom_g, 2),
        "r_wk_26": round(float(psd_a[(freqs >= 1.0) & (freqs <= 2.6)].sum() / tot_a), 4),
        "r_wk_32": round(float(psd_a[(freqs >= 1.0) & (freqs <= 3.2)].sum() / tot_a), 4),
        "r_sc_a": round(float(psd_a[(freqs >= 3.5) & (freqs <= 7.5)].sum() / tot_a), 4),
        "r_sc_g_32": round(float(psd_g[(freqs >= 3.2) & (freqs <= 7.5)].sum() / tot_g), 4),
        "r_sc_g_35": round(float(psd_g[(freqs >= 3.5) & (freqs <= 7.5)].sum() / tot_g), 4),
    }


def _overlap(a0: float, a1: float, b0: float, b1: float) -> float:
    return max(0.0, min(a1, b1) - max(a0, b0))


async def _load_set_items(db: AsyncSession, set_id: int, refresh: bool = False) -> list[dict[str, Any]]:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cpath = CACHE_DIR / f"set_{set_id}_{CACHE_VER}.json"
    if not refresh and cpath.is_file():
        try:
            return json.loads(cpath.read_text(encoding="utf-8"))
        except Exception:
            pass

    sname, mode, default_sz = SET_META.get(set_id, (f"盲测集 #{set_id}", "srv:train103@viterbi_strict", "small"))
    rows = (await db.execute(text("""
        SELECT it.id, it.task_id, it.sample_id, it.start_ms, it.end_ms, s.sample_code, s.imu_csv_path
        FROM model_test_items it JOIN samples s ON s.id = it.sample_id
        WHERE it.set_id = :sid
    """), {"sid": set_id})).mappings().all()
    if not rows:
        return []
    sids = list({r["sample_id"] for r in rows})
    tids = list({r["task_id"] for r in rows})
    gt_by_task = {}
    for tid in tids:
        segs = await task_segments(db, tid)
        gt_by_task[tid] = [(s["start_ms"] / 1000.0, s["end_ms"] / 1000.0) for s in segs if "抓挠" in (s.get("label") or "")]
    runs = (await db.execute(text(f"""
        SELECT sample_id, json_path FROM sample_inference_runs
        WHERE sample_id IN ({','.join(map(str, sids))}) AND model_tag='dl_cnn_best' AND mode=:md
    """), {"md": mode})).mappings().all()
    rmap = {r["sample_id"]: r["json_path"] for r in runs}

    out: list[dict[str, Any]] = []
    seen = set()
    for it in rows:
        jp = rmap.get(it["sample_id"])
        if not jp:
            continue
        p = Path(jp) if Path(jp).is_absolute() else NAS / jp
        if not p.is_file():
            continue
        d = json.loads(p.read_text(encoding="utf-8", errors="ignore"))
        wins = d.get("windows") or []
        t0_file = _parse_ts(wins[0].get("ts")) if wins else None
        raw = d.get("segments") or []
        if isinstance(raw, dict):
            raw = [{"label": k, **x} for k, v in raw.items() if isinstance(v, list) for x in v if isinstance(x, dict)]
        w0, w1 = (it["start_ms"] or 0) / 1000.0, (it["end_ms"] or 3600000) / 1000.0
        gts = [(max(a, w0), min(b, w1)) for a, b in gt_by_task.get(it["task_id"], []) if _overlap(a, b, w0, w1) > 0.5]
        csv_p = NAS / it["imu_csv_path"]
        for sg in raw:
            if not isinstance(sg, dict) or "抓挠" not in (sg.get("label") or ""):
                continue
            st_s, en_s = sg.get("start_ts"), sg.get("end_ts")
            ta, tb = _parse_ts(st_s), _parse_ts(en_s)
            if ta is None or tb is None or t0_file is None:
                continue
            a, b = ta - t0_file, tb - t0_file
            if _overlap(a, b, w0, w1) <= 0.5:
                continue
            dedup_k = (it["sample_id"], round(a, 1), round(b, 1))
            if dedup_k in seen:
                continue
            seen.add(dedup_k)
            is_tp = any(_overlap(a, b, ga, gb) > 0 for ga, gb in gts)
            ft = _compute_seg_metrics(csv_p, st_s, en_s)
            if not ft:
                continue
            out.append({
                "key": f"set:{set_id}:{it['sample_id']}:{int(a*10)}:{int(b*10)}",
                "source_id": f"set:{set_id}",
                "source_label": sname,
                "size_group": default_sz,
                "task_id": it["task_id"],
                "start_ms": int(max(0.0, a) * 1000),
                "sample_code": it["sample_code"],
                "start_ts": st_s,
                "end_ts": en_s,
                "conf": round(float(sg.get("conf_mean", sg.get("confidence", 0))), 3),
                "auto_truth": "tp" if is_tp else "fp",
                "metrics": ft,
            })
    cpath.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


async def _load_project_items(db: AsyncSession, project_id: int, studio_only: bool = True, refresh: bool = False) -> list[dict[str, Any]]:
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cpath = CACHE_DIR / f"proj_{project_id}_{int(studio_only)}_{CACHE_VER}.json"
    if not refresh and cpath.is_file():
        try:
            return json.loads(cpath.read_text(encoding="utf-8"))
        except Exception:
            pass

    proj = (await db.execute(text("SELECT id, name FROM projects WHERE id = :p"), {"p": project_id})).mappings().first()
    if not proj:
        return []
    pname = f"#{proj['id']} {proj['name'][:22]}"
    extra_where = "AND s.imu_csv_path LIKE '%yingpeng%'" if studio_only else ""
    rows = (await db.execute(text(f"""
        SELECT ali.id AS seg_id, ali.label_id, t.id AS task_id, s.sample_code, s.imu_csv_path,
               ali.start_time_ms, ali.end_time_ms, ali.ai_confidence
        FROM annotation_label_items ali
        JOIN annotation_records ar ON ar.id = ali.annotation_record_id
        JOIN tasks t ON t.id = ar.task_id
        JOIN samples s ON s.id = t.sample_id
        JOIN label_definitions ld ON ld.id = ali.label_id
        WHERE t.project_id = :pid AND ld.display_name LIKE '%抓挠%' {extra_where}
        ORDER BY s.sample_code, ali.start_time_ms
        LIMIT 200
    """), {"pid": project_id})).mappings().all()

    first_ts_cache: dict[Path, datetime] = {}
    out: list[dict[str, Any]] = []
    for r in rows:
        csv_p = NAS / r["imu_csv_path"]
        if not csv_p.is_file():
            continue
        if csv_p not in first_ts_cache:
            try:
                with open(csv_p, "r", encoding="utf-8", errors="ignore") as f:
                    f.readline()
                    first_ts_cache[csv_p] = datetime.strptime(f.readline().split(",")[0][:23], "%Y-%m-%d %H:%M:%S.%f")
            except Exception:
                continue
        d0 = first_ts_cache[csv_p]
        st_s = (d0 + timedelta(milliseconds=r["start_time_ms"])).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        en_s = (d0 + timedelta(milliseconds=r["end_time_ms"])).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        ft = _compute_seg_metrics(csv_p, st_s, en_s)
        if not ft:
            continue
        out.append({
            "key": f"proj:{project_id}:{r['sample_code']}:{r['start_time_ms']}",
            "source_id": f"proj:{project_id}",
            "source_label": pname,
            "size_group": infer_size_group(r["sample_code"], r["imu_csv_path"]),
            "task_id": r["task_id"],
            "seg_id": r["seg_id"],
            "label_id": r["label_id"],
            "start_ms": int(r["start_time_ms"] or 0),
            "sample_code": r["sample_code"],
            "start_ts": st_s,
            "end_ts": en_s,
            "conf": round(float(r["ai_confidence"] or 0), 3),
            "auto_truth": None,  # 待人工点选 ✅真抓挠 / ❌误报 / ↔起止偏大
            "metrics": ft,
        })
    cpath.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    return out


async def get_tuner_bundle(db: AsyncSession, sources: list[str], refresh: bool = False, studio_only: bool = True) -> dict[str, Any]:
    fb = load_feedback()
    all_items: list[dict[str, Any]] = []
    for src in sources:
        src = src.strip()
        if src.startswith("set:"):
            sid = int(src.split(":")[1])
            all_items.extend(await _load_set_items(db, sid, refresh=refresh))
        elif src.startswith("proj:"):
            pid = int(src.split(":")[1])
            all_items.extend(await _load_project_items(db, pid, studio_only=studio_only, refresh=refresh))

    for it in all_items:
        f = fb.get(it["key"])
        it["user_verdict"] = f["verdict"] if f else None
        it["truth"] = (f["verdict"] if f else None) or it.get("auto_truth")

    # Also return recent date projects for quick adding
    projs = (await db.execute(text("""
        SELECT id, name FROM projects
        WHERE name REGEXP '^202[0-9]-[0-9]{2}-[0-9]{2}'
        ORDER BY id DESC LIMIT 30
    """))).mappings().all()

    return {
        "items": all_items,
        "live_config": load_live_config(),
        "recent_projects": [{"id": p["id"], "name": p["name"]} for p in projs],
    }


async def get_task_gate_metrics(db: AsyncSession, task_id: int) -> dict[str, Any]:
    """为单个工作台任务实时提取所有抓挠片段的 6 轴物理指标，供工作台内一键门控预览。"""
    trow = (await db.execute(text("""
        SELECT t.id, s.sample_code, s.imu_csv_path
        FROM tasks t JOIN samples s ON s.id = t.sample_id
        WHERE t.id = :tid
    """), {"tid": task_id})).mappings().first()
    if not trow:
        return {"size_group": "medlarge", "live_config": load_live_config(), "metrics": {}}
    csv_p = NAS / trow["imu_csv_path"]
    sz = infer_size_group(trow["sample_code"], trow["imu_csv_path"])
    if not csv_p.is_file():
        return {"size_group": sz, "live_config": load_live_config(), "metrics": {}}

    rows = (await db.execute(text("""
        SELECT ali.id AS seg_id, ali.start_time_ms, ali.end_time_ms
        FROM annotation_label_items ali
        JOIN annotation_records ar ON ar.id = ali.annotation_record_id
        JOIN label_definitions ld ON ld.id = ali.label_id
        WHERE ar.task_id = :tid AND ld.display_name LIKE '%抓挠%'
        ORDER BY ali.start_time_ms
    """), {"tid": task_id})).mappings().all()
    if not rows:
        return {"size_group": sz, "live_config": load_live_config(), "metrics": {}}

    try:
        with open(csv_p, "r", encoding="utf-8", errors="ignore") as f:
            f.readline()
            d0 = datetime.strptime(f.readline().split(",")[0][:23], "%Y-%m-%d %H:%M:%S.%f")
    except Exception:
        return {"size_group": sz, "live_config": load_live_config(), "metrics": {}}

    metrics_map: dict[str, Any] = {}
    for r in rows:
        st_s = (d0 + timedelta(milliseconds=int(r["start_time_ms"] or 0))).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        en_s = (d0 + timedelta(milliseconds=int(r["end_time_ms"] or 0))).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
        ft = _compute_seg_metrics(csv_p, st_s, en_s)
        if ft:
            metrics_map[str(r["seg_id"])] = ft
    return {
        "size_group": sz,
        "live_config": load_live_config(),
        "metrics": metrics_map,
    }

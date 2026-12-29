"""类别物理特性 & 频谱 EDA（探索性数据分析）服务。

从训练数据集（data_train/<name>/merged_tmp.json）按类别分层抽样，直接读取原始 6 轴 IMU CSV，
计算各类别的时域强度、频域主频、频带能量占比、窄带纯度、自相关周期性、起止姿态偏移，
以及 0.5–15 Hz 平均加速度/陀螺仪功率谱曲线，帮助算法调优与业务团队建立对传感器信号的直观认知。
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import random
from collections import defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any

import numpy as np

from app.core.config import settings

CACHE_DIR = Path("/tmp/class_eda_cache")
CACHE_VERSION = "v2"

# 频率网格：0.50 Hz ~ 15.00 Hz，步长 0.25 Hz（59 个点）
FREQ_GRID = np.round(np.arange(0.5, 15.01, 0.25), 2)

# 标准类别映射与展示顺序
CANONICAL_ORDER = [
    "抓挠", "活动", "静止/休息", "甩头/抖身",
    "舔", "啃", "进食", "饮水", "吠叫", "未佩戴",
]

LABEL_REMAP = {
    "未佩戴": "未佩戴",
    "静止/休息": "静止/休息",
    "睡觉": "静止/休息",
    "活动": "活动",
    "行走": "活动",
    "奔跑": "活动",
    "跳跃": "活动",
    "嗅闻": "活动",
    "蹭": "活动",
    "蹭擦身体": "活动",
    "人狗互动": "活动",
    "日常洗护": "活动",
    "伸懒腰": "活动",
    "喘气": "活动",
    "抓挠": "抓挠",
    "甩头/抖身": "甩头/抖身",
    "甩身体": "甩头/抖身",
    "进食": "进食",
    "饮水": "饮水",
    "舔": "舔",
    "舔身体": "舔",
    "啃": "啃",
    "啃身体": "啃",
    "啃咬物体": "啃",
    "吠叫": "吠叫",
}

FEATURE_META = [
    {"key": "dur_s", "label": "持续时长", "unit": "s", "desc": "单段动作的持续时间"},
    {"key": "acc_rms", "label": "加速度强度(RMS)", "unit": "g", "desc": "去重力后的三轴动态加速度均方根，反映动作幅度"},
    {"key": "gyro_rms", "label": "陀螺仪强度(RMS)", "unit": "°/s", "desc": "三轴角速度均方根，反映颈部旋转剧烈程度"},
    {"key": "g_a_ratio", "label": "陀螺/加速度比", "unit": "°/s/g", "desc": "旋转 vs 平动比例，区分纯颈部扭动与身体平移冲击"},
    {"key": "dom_f_acc", "label": "加速度主频", "unit": "Hz", "desc": "加速度功率谱峰值频率（1–12Hz）"},
    {"key": "dom_f_gyro", "label": "陀螺仪主频", "unit": "Hz", "desc": "角速度功率谱峰值频率（1–12Hz），抓挠通常 4–6Hz、走路 1.5–3Hz"},
    {"key": "r_low_a", "label": "低频姿态带(0.5–1Hz)", "unit": "%", "scale": 100, "desc": "缓慢翻身、抬头、重心转移能量占比"},
    {"key": "r_wk_a", "label": "步频带(1.0–3.2Hz)", "unit": "%", "scale": 100, "desc": "行走/小跑/蹦跳的躯干起伏步频能量占比（真抓挠几乎为 0）"},
    {"key": "r_sc_a", "label": "抓挠带(3.5–7.5Hz)", "unit": "%", "scale": 100, "desc": "后腿抓挠典型频带加速度能量占比"},
    {"key": "r_hi_a", "label": "高频抖动带(7.5–15Hz)", "unit": "%", "scale": 100, "desc": "甩头/剧烈抖身/啃咬微颤高频能量占比"},
    {"key": "r_sc_g", "label": "陀螺抓挠带(3.5–7.5Hz)", "unit": "%", "scale": 100, "desc": "陀螺仪在抓挠频带的能量占比，抗走路误报最关键指标"},
    {"key": "narrow_a", "label": "窄带节律纯度", "unit": "%", "scale": 100, "desc": "主频 ±0.6Hz 内能量集中度，越高说明节律越规律"},
    {"key": "ac_peak", "label": "周期自相关峰值", "unit": "", "desc": "0.14–0.30s(3.3–7.1Hz) 滞后自相关峰值，衡量重复抓挠周期性"},
    {"key": "g_shift", "label": "起止姿态倾角变化", "unit": "°", "desc": "动作前后重力方向夹角，反映是否发生站起/卧下姿态切换"},
    {"key": "kurt", "label": "冲击尖峰度(峰度)", "unit": "", "desc": "波形尖锐程度，蹦跳/甩头/单次撞击通常显著偏高"},
]


def _canonical_label(raw_labels: list[str]) -> str | None:
    for lb in raw_labels:
        s = str(lb or "").strip()
        if not s:
            continue
        if s in LABEL_REMAP:
            return LABEL_REMAP[s]
        base = s.split("-")[0].strip()
        if base in LABEL_REMAP:
            return LABEL_REMAP[base]
    return None


def _parse_ts(s: str | None) -> float | None:
    if not s:
        return None
    s = s.strip()[:23]
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(s, fmt).timestamp()
        except ValueError:
            pass
    return None


def _seek_csv_offset(path: Path, target_str: str) -> int:
    """按字节二分跳到目标时间戳字符串附近（比顺序扫 14MB CSV 快 50 倍）。"""
    size = path.stat().st_size
    if size <= 16384:
        return 0
    lo, hi = 0, size
    with open(path, "rb") as fb:
        for _ in range(18):
            mid = (lo + hi) // 2
            fb.seek(mid)
            if mid > 0:
                fb.readline()
            line = fb.readline()
            if not line:
                hi = mid
                continue
            ts = line[:23].decode("utf-8", "ignore")
            if ts < target_str:
                lo = mid
            else:
                hi = mid
    return max(0, lo - 4096)


def _read_csv_slice(csv_path: Path, start_str: str, end_str: str, pad_s: float = 1.5) -> np.ndarray | None:
    t0 = _parse_ts(start_str)
    t1 = _parse_ts(end_str)
    if t0 is None or t1 is None or t1 <= t0:
        return None
    # Construct padded string bounds in the same local-time clock (no TZ shift!)
    dt0 = datetime.fromtimestamp(t0 - pad_s)
    dt1 = datetime.fromtimestamp(t1 + pad_s)
    # Match exact wall-clock formatting without timezone offset error
    # Instead of fromtimestamp (which depends on container TZ), use timedelta from parsed naive datetime:
    from datetime import timedelta
    d_start = None
    d_end = None
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
        if d_start is None:
            try:
                d_start = datetime.strptime(start_str.strip()[:23], fmt)
            except ValueError:
                pass
        if d_end is None:
            try:
                d_end = datetime.strptime(end_str.strip()[:23], fmt)
            except ValueError:
                pass
    if d_start is None or d_end is None:
        return None
    s0 = (d_start - timedelta(seconds=pad_s)).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
    s1 = (d_end + timedelta(seconds=pad_s)).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]

    try:
        off = _seek_csv_offset(csv_path, s0)
        rows = []
        with open(csv_path, "rb", buffering=1 << 18) as fb:
            fb.seek(off)
            fb.readline()
            for raw in fb:
                line = raw.decode("utf-8", "ignore")
                ts = line[:23]
                if ts < s0:
                    continue
                if ts > s1:
                    break
                parts = line.rstrip("\r\n").split(",")
                if len(parts) < 7:
                    continue
                t = _parse_ts(parts[0])
                if t is None:
                    continue
                try:
                    rows.append((
                        t,
                        float(parts[1]), float(parts[2]), float(parts[3]),
                        float(parts[4]), float(parts[5]), float(parts[6]),
                    ))
                except ValueError:
                    continue
    except OSError:
        return None
    if len(rows) < 25:
        return None
    return np.array(rows, dtype=np.float64)


def _extract_features(arr: np.ndarray, t0: float, t1: float) -> tuple[dict[str, float], np.ndarray, np.ndarray] | None:
    t = arr[:, 0]
    acc = arr[:, 1:4]
    gyro = arr[:, 4:7]
    m = (t >= t0) & (t <= t1)
    if int(m.sum()) < 25:
        return None
    ti, ai, gi = t[m], acc[m], gyro[m]
    # Limit very long segments (e.g. 10-min rest) to center 20s for fast & clean FFT
    if len(ti) > 1000:
        mid = len(ti) // 2
        ti = ti[mid - 500: mid + 500]
        ai = ai[mid - 500: mid + 500]
        gi = gi[mid - 500: mid + 500]

    diffs = np.diff(ti)
    pos_diffs = diffs[diffs > 0]
    dt = float(np.median(pos_diffs)) if len(pos_diffs) > 0 else 0.02
    fs = 1.0 / dt if (0.004 <= dt <= 0.12) else 50.0
    n = len(ti)
    win = np.hanning(n)
    freqs = np.fft.rfftfreq(n, d=1.0 / fs)

    psd_a = sum(np.abs(np.fft.rfft((ai[:, k] - ai[:, k].mean()) * win)) ** 2 for k in range(3))
    psd_g = sum(np.abs(np.fft.rfft((gi[:, k] - gi[:, k].mean()) * win)) ** 2 for k in range(3))

    def band_ratio(psd: np.ndarray, f0: float, f1: float) -> float:
        tot = float(psd[(freqs >= 0.5) & (freqs <= 15.0)].sum()) + 1e-12
        return float(psd[(freqs >= f0) & (freqs <= f1)].sum() / tot)

    m_f = (freqs >= 1.0) & (freqs <= 12.0)
    dom_f_acc = float(freqs[m_f][int(np.argmax(psd_a[m_f]))]) if m_f.any() else 0.0
    dom_f_gyro = float(freqs[m_f][int(np.argmax(psd_g[m_f]))]) if m_f.any() else 0.0

    narrow_a = band_ratio(psd_a, max(0.5, dom_f_acc - 0.6), dom_f_acc + 0.6)
    r_low_a = band_ratio(psd_a, 0.5, 1.0)
    r_wk_a = band_ratio(psd_a, 1.0, 3.2)
    r_sc_a = band_ratio(psd_a, 3.5, 7.5)
    r_hi_a = band_ratio(psd_a, 7.5, 15.0)
    r_sc_g = band_ratio(psd_g, 3.5, 7.5)

    # Autocorrelation peak in 0.14–0.30s
    best_ac = 0.0
    l0, l1 = int(0.14 * fs), min(n - 1, int(0.30 * fs))
    if l1 > l0:
        for k in range(3):
            x = ai[:, k] - ai[:, k].mean()
            v = float(np.dot(x, x))
            if v < 1e-9:
                continue
            ac = np.correlate(x, x, mode="full")[n - 1:] / v
            best_ac = max(best_ac, float(ac[l0:l1].max()))

    # Pre/post gravity shift
    g_shift = 0.0
    m_pre = (t >= t0 - 1.5) & (t < t0)
    m_post = (t > t1) & (t <= t1 + 1.5)
    if int(m_pre.sum()) >= 8 and int(m_post.sum()) >= 8:
        v1, v2 = acc[m_pre].mean(axis=0), acc[m_post].mean(axis=0)
        n1, n2 = float(np.linalg.norm(v1)), float(np.linalg.norm(v2))
        if n1 > 0.2 and n2 > 0.2:
            g_shift = math.degrees(math.acos(float(np.clip(np.dot(v1, v2) / (n1 * n2), -1.0, 1.0))))

    acc_rms = float(np.sqrt(np.mean((ai - ai.mean(axis=0)) ** 2)))
    gyro_rms = float(np.sqrt(np.mean((gi - gi.mean(axis=0)) ** 2)))
    g_a_ratio = gyro_rms / (acc_rms + 1e-4)

    amag = np.linalg.norm(ai, axis=1)
    amag = amag - amag.mean()
    kurt = float(np.mean((amag / (amag.std() + 1e-9)) ** 4))

    # Normalized PSD interpolated onto FREQ_GRID (unit area over 0.5–15Hz)
    pa_interp = np.interp(FREQ_GRID, freqs, psd_a, left=0.0, right=0.0)
    pg_interp = np.interp(FREQ_GRID, freqs, psd_g, left=0.0, right=0.0)
    pa_sum = float(pa_interp.sum())
    pg_sum = float(pg_interp.sum())
    if pa_sum > 1e-12:
        pa_interp = pa_interp / pa_sum
    if pg_sum > 1e-12:
        pg_interp = pg_interp / pg_sum

    feats = {
        "dur_s": round(t1 - t0, 2),
        "acc_rms": acc_rms,
        "gyro_rms": gyro_rms,
        "g_a_ratio": min(g_a_ratio, 2000.0),
        "dom_f_acc": dom_f_acc,
        "dom_f_gyro": dom_f_gyro,
        "r_low_a": r_low_a,
        "r_wk_a": r_wk_a,
        "r_sc_a": r_sc_a,
        "r_hi_a": r_hi_a,
        "r_sc_g": r_sc_g,
        "narrow_a": narrow_a,
        "ac_peak": best_ac,
        "g_shift": g_shift,
        "kurt": min(kurt, 50.0),
    }
    return feats, pa_interp, pg_interp


def compute_class_eda(
    dataset_names: list[str],
    max_per_class: int = 60,
    refresh: bool = False,
) -> dict[str, Any]:
    clean_names = sorted({n.strip() for n in dataset_names if n.strip()})
    if not clean_names:
        raise ValueError("请至少选择一个训练数据集")
    max_per_class = max(10, min(int(max_per_class or 60), 150))

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    ckey = hashlib.md5(f"{CACHE_VERSION}|{'|'.join(clean_names)}|{max_per_class}".encode()).hexdigest()[:16]
    cpath = CACHE_DIR / f"eda_{ckey}.json"
    if not refresh and cpath.is_file():
        try:
            return json.loads(cpath.read_text(encoding="utf-8"))
        except Exception:
            pass

    nas = Path(settings.nas_root)
    by_class: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for ds in clean_names:
        mp = nas / "data_train" / ds / "merged_tmp.json"
        if not mp.is_file():
            continue
        try:
            items = json.loads(mp.read_text(encoding="utf-8", errors="ignore"))
        except Exception:
            continue
        if not isinstance(items, list):
            continue
        for item in items:
            if not isinstance(item, dict):
                continue
            tid = item.get("id")
            data = item.get("data") or {}
            csv_rel = data.get("csv")
            code = data.get("sample_code") or ""
            if not csv_rel:
                continue
            for ann in (item.get("annotations") or []):
                for r in (ann.get("result") or []):
                    val = r.get("value") or {}
                    lbs = val.get("timeserieslabels") or []
                    cls = _canonical_label(lbs)
                    if not cls:
                        continue
                    st, en = val.get("start"), val.get("end")
                    t0, t1 = _parse_ts(st), _parse_ts(en)
                    if t0 is None or t1 is None or t1 - t0 < 0.8:
                        continue
                    by_class[cls].append({
                        "dataset": ds,
                        "task_id": tid,
                        "sample_code": code,
                        "csv_rel": csv_rel,
                        "start": st,
                        "end": en,
                        "t0": t0,
                        "t1": t1,
                    })

    rng = random.Random(42)
    class_results: list[dict[str, Any]] = []
    ordered_classes = [c for c in CANONICAL_ORDER if c in by_class] + [
        c for c in sorted(by_class) if c not in CANONICAL_ORDER
    ]

    for cls in ordered_classes:
        pool = by_class[cls]
        total_n = len(pool)
        sample_list = rng.sample(pool, min(total_n, max_per_class))
        feat_rows: list[tuple[dict[str, float], dict[str, Any]]] = []
        pa_list: list[np.ndarray] = []
        pg_list: list[np.ndarray] = []
        for seg in sample_list:
            csv_path = Path(seg["csv_rel"]) if Path(seg["csv_rel"]).is_absolute() else (nas / seg["csv_rel"])
            if not csv_path.is_file():
                continue
            arr = _read_csv_slice(csv_path, seg["start"], seg["end"])
            if arr is None:
                continue
            ext = _extract_features(arr, seg["t0"], seg["t1"])
            if ext is None:
                continue
            feats, pa, pg = ext
            feat_rows.append((feats, seg))
            pa_list.append(pa)
            pg_list.append(pg)

        if not feat_rows:
            continue

        stats: dict[str, dict[str, float]] = {}
        for fm in FEATURE_META:
            k = fm["key"]
            vals = np.array([fr[0][k] for fr in feat_rows], dtype=np.float64)
            stats[k] = {
                "med": round(float(np.median(vals)), 4),
                "p25": round(float(np.percentile(vals, 25)), 4),
                "p75": round(float(np.percentile(vals, 75)), 4),
                "mean": round(float(np.mean(vals)), 4),
                "std": round(float(np.std(vals)), 4),
            }

        # Pick 3 typical examples closest to median (acc_rms + dom_f_acc)
        med_acc = stats["acc_rms"]["med"]
        med_f = stats["dom_f_acc"]["med"]
        scored = sorted(
            feat_rows,
            key=lambda x: abs(x[0]["acc_rms"] - med_acc) / (med_acc + 0.05) + abs(x[0]["dom_f_acc"] - med_f) / 3.0,
        )
        examples = [
            {
                "task_id": seg["task_id"],
                "sample_code": seg["sample_code"],
                "dataset": seg["dataset"],
                "start": seg["start"],
                "end": seg["end"],
                "dur_s": ft["dur_s"],
                "acc_rms": round(ft["acc_rms"], 3),
                "gyro_rms": round(ft["gyro_rms"], 1),
                "dom_f_acc": round(ft["dom_f_acc"], 2),
                "dom_f_gyro": round(ft["dom_f_gyro"], 2),
                "r_wk_a": round(ft["r_wk_a"] * 100, 1),
                "r_sc_g": round(ft["r_sc_g"] * 100, 1),
            }
            for ft, seg in scored[:3]
        ]

        psd_acc_mean = np.mean(np.stack(pa_list, axis=0), axis=0)
        psd_gyro_mean = np.mean(np.stack(pg_list, axis=0), axis=0)
        points = [
            {
                "task_id": seg["task_id"],
                "sample_code": seg["sample_code"],
                "start": seg["start"],
                "end": seg["end"],
                **{k: round(float(v), 4) for k, v in ft.items()},
            }
            for ft, seg in feat_rows
        ]
        class_results.append({
            "label": cls,
            "total_segments": total_n,
            "sampled_segments": len(feat_rows),
            "stats": stats,
            "psd_acc": [round(float(x), 5) for x in psd_acc_mean],
            "psd_gyro": [round(float(x), 5) for x in psd_gyro_mean],
            "examples": examples,
            "points": points,
        })

    out = {
        "datasets": clean_names,
        "max_per_class": max_per_class,
        "freq_grid": [float(x) for x in FREQ_GRID],
        "feature_meta": FEATURE_META,
        "classes": class_results,
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }
    try:
        cpath.write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass
    return out

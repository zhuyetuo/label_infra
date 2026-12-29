"""
Karimjee et al. (2024, Royal Society Open Science) 标准化犬类活动强度指标 MXACC 计算服务：
  - M2ACC  (g): 全天最活跃 2 分钟的加速度阈值（爆发力 / 疾跑 / 剧烈玩耍）
  - M30ACC (g): 全天最活跃 30 分钟的加速度阈值（每日中高强度运动质量）
  - M60ACC (g): 全天最活跃 60 分钟的加速度阈值（全天日常精神活力）

纯 3 轴加速度 ENMO (Euclidean Norm Minus One) 5 秒 epoch 计算，无硬件成本、跨体型可比。
"""
from __future__ import annotations

import json
import os
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

SUITE_DIR = Path(os.environ.get("NAS_ROOT", "/home/toky/ai_data")) / ".skin_suite"
MXACC_CACHE_PATH = SUITE_DIR / "mxacc_daily_cache.json"


def _csv_5s_enmo(csv_full_path: str) -> list[float] | None:
    """从单个 1 小时 CSV 提取 5 秒 epoch ENMO 数组（单位 g）。"""
    try:
        df = pd.read_csv(
            csv_full_path,
            usecols=lambda c: c.lower() in ("acc_x", "acc_y", "acc_z"),
            engine="c",
        )
    except Exception:
        return None
    if len(df) < 100:
        return None
    cols = {c.lower(): c for c in df.columns}
    if not all(k in cols for k in ("acc_x", "acc_y", "acc_z")):
        return None
    arr = df[[cols["acc_x"], cols["acc_y"], cols["acc_z"]]].to_numpy(dtype=np.float32, copy=False)
    if not np.isfinite(arr).all():
        arr = np.nan_to_num(arr, nan=0.0, posinf=0.0, neginf=0.0)
    # 估算采样率（1 小时 CSV 常见 50Hz ~ 180k 行，16Hz ~ 57k 行）
    est_hz = max(10.0, min(100.0, len(arr) / 3600.0))
    step = max(20, int(round(est_hz * 5.0)))  # 5 秒 epoch
    n_ep = len(arr) // step
    if n_ep < 1:
        return None
    mag = np.sqrt(np.sum(arr[: n_ep * step] ** 2, axis=1))
    # ENMO = max(0, |a| - 1g)
    enmo = np.maximum(0.0, mag - 1.0).reshape(n_ep, step).mean(axis=1)
    return enmo.tolist()


def compute_mxacc_from_enmo(enmo_5s: list[float] | np.ndarray) -> dict[str, float]:
    """给定某只狗一整天所有 5 秒 ENMO 值，计算 M2ACC / M30ACC / M60ACC（单位 g）。"""
    if len(enmo_5s) == 0:
        return {"m2_acc": 0.0, "m30_acc": 0.0, "m60_acc": 0.0}
    arr = np.sort(np.asarray(enmo_5s, dtype=np.float32))[::-1]
    n = len(arr)
    # 5 秒/epoch -> 12 epochs/min -> 2min=24, 30min=360, 60min=720
    m2 = float(arr[min(23, n - 1)]) if n >= 12 else 0.0
    m30 = float(arr[min(359, n - 1)]) if n >= 120 else 0.0
    m60 = float(arr[min(719, n - 1)]) if n >= 240 else 0.0
    return {
        "m2_acc": round(m2, 3),
        "m30_acc": round(m30, 3),
        "m60_acc": round(m60, 3),
    }


def load_mxacc_cache() -> dict[str, dict[str, float]]:
    if not MXACC_CACHE_PATH.exists():
        return {}
    try:
        return json.loads(MXACC_CACHE_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_mxacc_cache(cache: dict[str, dict[str, float]]) -> None:
    SUITE_DIR.mkdir(parents=True, exist_ok=True)
    MXACC_CACHE_PATH.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")


def batch_compute_dog_days(
    dog_day_csvs: dict[str, list[str]],
    workers: int = 8,
) -> dict[str, dict[str, float]]:
    """批量计算缺失的 (dog_name|date_str) -> {m2_acc, m30_acc, m60_acc} 并写入缓存。"""
    cache = load_mxacc_cache()
    missing_keys = [k for k in dog_day_csvs if k not in cache]
    if not missing_keys:
        return cache

    # Flatten unique CSV paths
    all_csvs = sorted({p for k in missing_keys for p in dog_day_csvs[k]})
    csv_map: dict[str, list[float]] = {}
    with ProcessPoolExecutor(max_workers=max(1, workers)) as ex:
        for p, vals in zip(all_csvs, ex.map(_csv_5s_enmo, all_csvs, chunksize=16)):
            if vals:
                csv_map[p] = vals

    for k in missing_keys:
        enmo_all: list[float] = []
        for p in dog_day_csvs[k]:
            v = csv_map.get(p)
            if v:
                enmo_all.extend(v)
        cache[k] = compute_mxacc_from_enmo(enmo_all)

    save_mxacc_cache(cache)
    return cache


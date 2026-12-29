"""千犬 × 365 天皮肤评估真实模型压力模拟器 & 模拟数据合理性审阅服务。

核心设计：
1. 从真实狗场兽医真值数据（S0 / S1 / S2）提取 16 维特征的经验分布（保留特征间真实相关性）；
2. 按 8 种主流+极端犬只画像生成 N 只狗 × D 天（支持 1000 只 × 365 天 = 36.5 万狗·天）的连续时间序列，
   叠加个体差异、时间自相关、单日玩耍/洗澡噪声、断联丢包，并严格重算跨天时序特征（ema3、个人基线倍率、断联桥接连抓天数）；
3. 直接调用平台已注册的真实 ML 模型（XGB / GBDT / RF / 三模型融合）与 PM 规则版批量推理 + 防单日抖动 + 推送策略统计；
4. 输出「模拟 vs 真实分布合理性审阅表」与「任意单狗 365 天逐日抽查」，方便人工校验模拟是否逼真并随时调参。
"""
from __future__ import annotations

import pickle
import time
import uuid
from collections import OrderedDict
from typing import Any

import numpy as np
from sqlalchemy.ext.asyncio import AsyncSession

from app.services.skin_suite_service import (
    FEATURE_NAMES,
    POP_HEALTHY_RATE,
    SUITE_DIR,
    _predict_clf,
    build_pool,
    list_models,
)

FKEYS = [k for k, _ in FEATURE_NAMES]
FIDX = {k: i for i, k in enumerate(FKEYS)}

ARCHETYPES: list[dict[str, Any]] = [
    {"id": "healthy", "name": "照顾极好·全年健康犬", "short": "全年健康", "desc": "全年 S0，仅偶发洗澡/草地疯玩单日尖峰"},
    {"id": "seasonal", "name": "换季过敏·波浪复发犬", "short": "波浪复发", "desc": "平时 S0，年内出现 2–4 轮 S1（3~21 天）后恢复"},
    {"id": "acute_cure", "name": "突发重度→用药治愈犬", "short": "突发治愈", "desc": "正常数月 → 突发 S1→S2（10~25 天）→ 治愈回 S0"},
    {"id": "sick_start", "name": "带病入库·首戴即 S2", "short": "首戴即病", "desc": "Day 1 起即重度 S2（25~50 天）→ 治疗逐步恢复 S0"},
    {"id": "oscillate", "name": "极端敏感·S0/S1高频拉锯", "short": "高频拉锯", "desc": "全年在 S0/S1 边缘反复横跳，测试防抖与防轰炸"},
    {"id": "disconnect", "name": "佛系主人·高频断联犬", "short": "高频断联", "desc": "约 30% 天数忘充电/未戴（<4h），中途夹杂 S1/S2"},
    {"id": "itchy_healthy", "name": "天生爱挠健康犬(高基线)", "short": "高基线健康", "desc": "无皮肤病但日常抓挠基线偏高（如小白/雷诺）"},
    {"id": "chronic_s2", "name": "极端·全年重度未治疗", "short": "全年重度", "desc": "持续 S2 超过 80% 天数，测试重度召回与防疲劳"},
]

MIX_PRESETS: dict[str, dict[str, float]] = {
    "normal": {
        "healthy": 0.42, "seasonal": 0.20, "acute_cure": 0.10, "sick_start": 0.06,
        "oscillate": 0.07, "disconnect": 0.06, "itchy_healthy": 0.06, "chronic_s2": 0.03,
    },
    "stress": {
        "healthy": 0.15, "seasonal": 0.18, "acute_cure": 0.14, "sick_start": 0.12,
        "oscillate": 0.15, "disconnect": 0.10, "itchy_healthy": 0.10, "chronic_s2": 0.06,
    },
    "balanced": {a["id"]: 1.0 / len(ARCHETYPES) for a in ARCHETYPES},
}

REVIEW_FEATS = [
    ("scratch_per_h", "每小时抓挠次数", "/h"),
    ("deep_night_rate", "凌晨深睡抓挠(0~5点)", "/h"),
    ("zn_rate", "夜间抓挠频率", "/h"),
    ("rest_interrupted_rate", "静息态抓挠打断", "/h"),
    ("avg_dur_sec", "单次平均抓挠时长", "秒"),
    ("wear_ratio", "有效佩戴覆盖率", ""),
]

# In-memory LRU cache of last 3 runs for interactive dog-level audit
_SIM_CACHE: OrderedDict[str, dict[str, Any]] = OrderedDict()
_MAX_CACHE = 3


def _put_cache(sim_id: str, payload: dict[str, Any]) -> None:
    _SIM_CACHE[sim_id] = payload
    _SIM_CACHE.move_to_end(sim_id)
    while len(_SIM_CACHE) > _MAX_CACHE:
        _SIM_CACHE.popitem(last=False)


def _gen_dog_trajectory(arch_id: str, n_days: int, rng: np.random.Generator, disc_rate: float) -> tuple[np.ndarray, np.ndarray]:
    gt = np.zeros(n_days, dtype=np.int8)
    off = rng.random(n_days) < disc_rate

    if arch_id == "healthy":
        pass
    elif arch_id == "seasonal":
        n_ep = int(rng.integers(2, 5))
        starts = sorted(rng.integers(15, max(16, n_days - 25), size=n_ep).tolist())
        for st in starts:
            dur = int(rng.integers(4, 22))
            gt[st : min(n_days, st + dur)] = 1
    elif arch_id == "acute_cure":
        n_ep = int(rng.integers(1, 3))
        for _ in range(n_ep):
            st = int(rng.integers(20, max(21, n_days - 35)))
            pre = int(rng.integers(3, 7))
            s2d = int(rng.integers(10, 26))
            post = int(rng.integers(3, 8))
            gt[st : min(n_days, st + pre)] = 1
            gt[min(n_days, st + pre) : min(n_days, st + pre + s2d)] = 2
            gt[min(n_days, st + pre + s2d) : min(n_days, st + pre + s2d + post)] = 1
    elif arch_id == "sick_start":
        s2d = int(rng.integers(25, min(65, max(26, n_days // 2))))
        s1d = int(rng.integers(8, 20))
        gt[:s2d] = 2
        gt[s2d : min(n_days, s2d + s1d)] = 1
    elif arch_id == "oscillate":
        pos = int(rng.integers(7, 16))
        while pos < n_days - 4:
            dur = int(rng.integers(2, 6))
            gt[pos : min(n_days, pos + dur)] = 1
            pos += dur + int(rng.integers(3, 9))
    elif arch_id == "disconnect":
        # ~30% disconnect days including weekend drops & 1 week outage
        off = rng.random(n_days) < max(0.28, disc_rate * 3.0)
        out_st = int(rng.integers(30, max(31, n_days - 20)))
        off[out_st : min(n_days, out_st + int(rng.integers(5, 11)))] = True
        st = int(rng.integers(40, max(41, n_days - 35)))
        gt[st : min(n_days, st + int(rng.integers(14, 26)))] = 2
        gt[min(n_days, st + 26) : min(n_days, st + 33)] = 1
    elif arch_id == "itchy_healthy":
        pass
    elif arch_id == "chronic_s2":
        gt[:] = 2
        # Occasional brief slight dip to S1
        if n_days > 60:
            st = int(rng.integers(30, n_days - 20))
            gt[st : st + int(rng.integers(5, 14))] = 1

    return gt, off


def _vec_anti_jitter(preds_2d: np.ndarray, off_2d: np.ndarray, confirm_days: int = 2) -> np.ndarray:
    """Vectorized causal anti-jitter over shape (N, D). Returns int8 array (-1 for off)."""
    N, D = preds_2d.shape
    out = np.full((N, D), -1, dtype=np.int8)
    if confirm_days <= 1:
        out[~off_2d] = preds_2d[~off_2d]
        return out

    cur = np.full(N, -1, dtype=np.int8)
    pend = np.full(N, -1, dtype=np.int8)
    pcnt = np.zeros(N, dtype=np.int16)

    for d in range(D):
        valid = ~off_2d[:, d]
        r = preds_2d[:, d]
        # First valid day initializes state
        init_m = valid & (cur == -1)
        cur[init_m] = r[init_m]
        pend[init_m] = -1
        pcnt[init_m] = 0

        act = valid & (~init_m)
        same = act & (r == cur)
        pend[same] = -1
        pcnt[same] = 0

        diff = act & (r != cur)
        same_p = diff & (r == pend)
        new_p = diff & (r != pend)
        pcnt[same_p] += 1
        pend[new_p] = r[new_p]
        pcnt[new_p] = 1

        switch = diff & (pcnt >= confirm_days)
        cur[switch] = r[switch]
        pend[switch] = -1
        pcnt[switch] = 0

        out[valid, d] = cur[valid]
    return out


def _sim_push_stats(app_2d: np.ndarray, off_2d: np.ndarray, cool_days: int = 7, s2_rep: int = 3) -> np.ndarray:
    """Count annual Push notifications per dog (shape N,) under Option A tiered push policy."""
    N, D = app_2d.shape
    pushes = np.zeros(N, dtype=np.int32)
    for i in range(N):
        valid_days = 0
        in_ep = False
        last_alert = -999
        last_s2 = -999
        s0_streak = 0
        off_streak = 0
        prev_s = -1
        cnt = 0
        for d in range(D):
            if off_2d[i, d]:
                off_streak += 1
                if off_streak == 2:
                    cnt += 1
                continue
            off_streak = 0
            valid_days += 1
            s = int(app_2d[i, d])
            if valid_days < 3:
                continue
            if valid_days == 3:
                cnt += 1  # 首出报告
                if s > 0:
                    in_ep = True
                    last_alert = d
                    if s == 2:
                        last_s2 = d
                prev_s = s
                continue
            fired = False
            if s != prev_s:
                if s == 2:
                    if (not in_ep) or prev_s == 1 or (d - last_alert >= cool_days):
                        cnt += 1
                        last_alert = d
                        last_s2 = d
                        fired = True
                    in_ep = True
                    s0_streak = 0
                elif s == 1:
                    if (not in_ep) and (d - last_alert >= cool_days):
                        cnt += 1
                        last_alert = d
                        fired = True
                    in_ep = True
                    s0_streak = 0
                elif s == 0:
                    s0_streak = 1
            if not fired:
                if valid_days == 7:
                    cnt += 1
                elif s == 0:
                    if in_ep:
                        s0_streak += 1
                        if s0_streak >= 3:
                            in_ep = False
                            cnt += 1
                    elif d % 7 == 0:
                        cnt += 1
                elif s == 2 and (d - last_s2 >= s2_rep):
                    cnt += 1
                    last_s2 = d
            prev_s = s
        pushes[i] = cnt
    return pushes


def _metrics_from_arrays(y_true: np.ndarray, y_pred: np.ndarray) -> dict[str, Any]:
    n = int(len(y_true))
    if n == 0:
        return {"n": 0, "accuracy": 0.0, "macro_f1": 0.0, "s0_fp_rate": 0.0, "s1_recall": 0.0, "s2_recall": 0.0, "cm": [[0]*3 for _ in range(3)]}
    cm = np.zeros((3, 3), dtype=np.int64)
    for t in (0, 1, 2):
        mt = y_true == t
        for p in (0, 1, 2):
            cm[t, p] = int(np.sum(mt & (y_pred == p)))
    acc = float(np.trace(cm) / n) * 100.0
    f1s = []
    recalls = []
    for c in (0, 1, 2):
        tp = cm[c, c]
        fp = int(cm[:, c].sum() - tp)
        fn = int(cm[c, :].sum() - tp)
        prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        rec = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        recalls.append(rec * 100.0)
        if cm[c, :].sum() > 0:
            f1s.append((2 * prec * rec / (prec + rec) * 100.0) if (prec + rec) > 0 else 0.0)
    s0_tot = int(cm[0, :].sum())
    s0_fp = float((cm[0, 1] + cm[0, 2]) / s0_tot * 100.0) if s0_tot > 0 else 0.0
    return {
        "n": n,
        "accuracy": round(acc, 2),
        "macro_f1": round(float(np.mean(f1s)) if f1s else 0.0, 2),
        "s0_fp_rate": round(s0_fp, 2),
        "s1_recall": round(recalls[1], 2),
        "s2_recall": round(recalls[2], 2),
        "cm": cm.tolist(),
    }


def _pm_rule_predict_2d(X3d: np.ndarray, off_2d: np.ndarray) -> np.ndarray:
    """Fast vectorized proxy PM rule baseline aligned with _proxy_tier_from_rate."""
    rate = X3d[:, :, FIDX["scratch_per_h"]]
    dur_h = X3d[:, :, FIDX["dur_sec_per_h"]]
    wear_h = X3d[:, :, FIDX["wear_ratio"]] * 24.0
    ev = rate * np.maximum(wear_h, 1.0)
    dur_min = dur_h * np.maximum(wear_h, 1.0) / 60.0
    pred = np.zeros(rate.shape, dtype=np.int8)
    s1 = (rate >= 1.2) | (dur_min >= 3.0) | (ev >= 24.0)
    s2 = (rate >= 2.8) | (dur_min >= 8.0) | (ev >= 60.0)
    pred[s1] = 1
    pred[s2] = 2
    pred[off_2d] = -1
    return pred


async def run_simulation(
    db: AsyncSession,
    source: str,
    model_ids: list[str],
    n_dogs: int = 1000,
    n_days: int = 365,
    mix_preset: str = "normal",
    custom_mix: dict[str, float] | None = None,
    noise_scale: float = 0.15,
    dog_heterogeneity: float = 0.25,
    disconnect_rate: float = 0.04,
    s1_blur: float = 0.15,
    anti_jitter_days: int = 2,
    seed: int = 42,
) -> dict[str, Any]:
    t0 = time.perf_counter()
    n_dogs = max(20, min(2000, int(n_dogs)))
    n_days = max(30, min(365, int(n_days)))

    # 1. Extract empirical feature pools from real vet-verified dog-days
    pool = await build_pool(db, source=source)
    rows = pool["rows"]
    real_by_g: dict[int, list[list[float]]] = {0: [], 1: [], 2: []}
    grade_map = {"S0": 0, "S1": 1, "S2": 2}
    for r in rows:
        vg = r.get("vet_grade")
        if vg not in grade_map:
            continue
        if r.get("quality_tier") not in ("green", "yellow"):
            continue
        f = r.get("features") or {}
        real_by_g[grade_map[vg]].append([float(f.get(k, 0.0) or 0.0) for k in FKEYS])

    emp: dict[int, np.ndarray] = {}
    for g in (0, 1, 2):
        if len(real_by_g[g]) >= 3:
            emp[g] = np.array(real_by_g[g], dtype=np.float32)
        else:
            # Fallback interpolation if a grade is empty
            emp[g] = np.zeros((5, len(FKEYS)), dtype=np.float32)

    rng = np.random.default_rng(int(seed))

    # 2. Assign archetypes
    mix = dict(MIX_PRESETS.get(mix_preset) or MIX_PRESETS["normal"])
    if custom_mix:
        for k, v in custom_mix.items():
            if k in mix and v >= 0:
                mix[k] = float(v)
    arch_ids = [a["id"] for a in ARCHETYPES]
    probs = np.array([max(0.0, mix.get(a, 0.0)) for a in arch_ids], dtype=np.float64)
    if probs.sum() <= 0:
        probs = np.ones(len(arch_ids)) / len(arch_ids)
    else:
        probs /= probs.sum()
    dog_arch_idx = rng.choice(len(arch_ids), size=n_dogs, p=probs)
    dog_arch = [arch_ids[i] for i in dog_arch_idx]

    # 3. Generate trajectories & correlated 16-dim feature tensor (N, D, 16)
    gt_2d = np.zeros((n_dogs, n_days), dtype=np.int8)
    off_2d = np.zeros((n_dogs, n_days), dtype=bool)
    for i in range(n_dogs):
        gt_2d[i], off_2d[i] = _gen_dog_trajectory(dog_arch[i], n_days, rng, float(disconnect_rate))

    X3d = np.zeros((n_dogs, n_days, len(FKEYS)), dtype=np.float32)
    for g in (0, 1, 2):
        mask = gt_2d == g
        cnt = int(mask.sum())
        if cnt == 0:
            continue
        src_mat = emp[g]
        pick = rng.integers(0, len(src_mat), size=cnt)
        vals = src_mat[pick].copy()
        # Optional S1 boundary blur (blend small fraction with S0/S2 neighbors)
        if g == 1 and s1_blur > 0 and len(emp[0]) > 0 and len(emp[2]) > 0:
            bmask = rng.random(cnt) < min(0.5, float(s1_blur))
            if bmask.any():
                half = rng.random(int(bmask.sum())) < 0.5
                p0 = emp[0][rng.integers(0, len(emp[0]), size=int(half.sum()))]
                p2 = emp[2][rng.integers(0, len(emp[2]), size=int((~half).sum()))]
                sub = vals[bmask]
                sub[half] = 0.65 * sub[half] + 0.35 * p0
                sub[~half] = 0.65 * sub[~half] + 0.35 * p2
                vals[bmask] = sub
        X3d[mask] = vals

    # Apply individual dog heterogeneity (multiplicative on intensity/rate features)
    rate_cols = [
        FIDX["scratch_per_h"], FIDX["dur_sec_per_h"], FIDX["sec_per_day"],
        FIDX["cluster_per_h"], FIDX["zn_rate"], FIDX["deep_night_rate"], FIDX["rest_interrupted_rate"],
    ]
    dog_mult = rng.lognormal(mean=0.0, sigma=max(0.0, float(dog_heterogeneity)), size=(n_dogs, 1)).astype(np.float32)
    dog_mult = np.clip(dog_mult, 0.45, 2.4)
    # High-baseline healthy dogs (e.g. 小白/雷诺) naturally scratch ~2.1x normal S0
    for i, aid in enumerate(dog_arch):
        if aid == "itchy_healthy":
            dog_mult[i, 0] = float(rng.uniform(1.8, 2.8))

    # Day-level noise + occasional bath/play spikes
    day_noise = rng.lognormal(mean=0.0, sigma=max(0.0, float(noise_scale)), size=(n_dogs, n_days, 1)).astype(np.float32)
    day_noise = np.clip(day_noise, 0.4, 2.8)
    # Random bath/play spike on 2% of S0 days (daytime spike: raises scratch_per_h more than deep_night)
    spike_m = (gt_2d == 0) & (rng.random((n_dogs, n_days)) < 0.02)

    for c in rate_cols:
        X3d[:, :, c] = X3d[:, :, c] * dog_mult * day_noise[:, :, 0]

    # Temporal AR(1) smoothing within consecutive days so dog trajectory is coherent
    for d in range(1, n_days):
        same_g = gt_2d[:, d] == gt_2d[:, d - 1]
        X3d[same_g, d, :] = 0.62 * X3d[same_g, d, :] + 0.38 * X3d[same_g, d - 1, :]

    if spike_m.any():
        X3d[spike_m, FIDX["scratch_per_h"]] *= 2.6
        X3d[spike_m, FIDX["dur_sec_per_h"]] *= 2.2
        X3d[spike_m, FIDX["sec_per_day"]] *= 2.2
        X3d[spike_m, FIDX["night_ratio"]] *= 0.55

    # Recompute exact sequential features across days (ema3, rel_count_ratio, rel_pop_ratio, persistence_bridged, wear_ratio)
    wear_col = FIDX["wear_ratio"]
    X3d[off_2d, wear_col] = rng.uniform(0.0, 0.14, size=int(off_2d.sum())).astype(np.float32)
    X3d[~off_2d, wear_col] = np.clip(X3d[~off_2d, wear_col], 0.50, 1.0)

    r_col = FIDX["scratch_per_h"]
    ema_col = FIDX["ema3_scratch_per_h"]
    rel_c_col = FIDX["rel_count_ratio"]
    rel_p_col = FIDX["rel_pop_ratio"]
    pers_col = FIDX["persistence_bridged"]

    X3d[:, :, rel_p_col] = np.clip(X3d[:, :, r_col] / POP_HEALTHY_RATE, 0.0, 30.0)
    # Sequential loop over D (vectorized over N -> ~15ms for N=1000, D=365!)
    ema = X3d[:, 0, r_col].copy()
    streak = np.zeros(n_dogs, dtype=np.float32)
    run_sum = np.zeros(n_dogs, dtype=np.float32)
    run_cnt = np.zeros(n_dogs, dtype=np.float32)
    for d in range(n_days):
        valid = ~off_2d[:, d]
        rate_d = X3d[:, d, r_col]
        if d == 0:
            ema[valid] = rate_d[valid]
        else:
            ema[valid] = 0.5 * rate_d[valid] + 0.5 * ema[valid]
        X3d[:, d, ema_col] = ema

        # Running individual baseline (causal: past valid days; fallback POP_HEALTHY_RATE for first 3 days)
        base = np.where(run_cnt >= 3, run_sum / np.maximum(run_cnt, 1.0), POP_HEALTHY_RATE)
        base_safe = np.maximum(base, 0.08)
        X3d[:, d, rel_c_col] = np.clip(rate_d / base_safe, 0.0, 20.0)
        # Update running baseline (prefer calmer days so sick spikes don't corrupt baseline)
        calm_upd = valid & (rate_d <= base * 2.5)
        run_sum[calm_upd] += rate_d[calm_upd]
        run_cnt[calm_upd] += 1.0
        # For dogs that start sick, still accumulate mild baseline
        init_upd = valid & (run_cnt < 3) & (~calm_upd)
        run_sum[init_upd] += rate_d[init_upd]
        run_cnt[init_upd] += 1.0

        # Bridged persistence streak (disconnect days don't break streak!)
        high_d = valid & ((rate_d >= POP_HEALTHY_RATE * 1.8) | (rate_d >= base_safe * 1.8))
        low_d = valid & (~high_d)
        streak[high_d] += 1.0
        streak[low_d] = 0.0
        X3d[:, d, pers_col] = streak

    X3d = np.nan_to_num(X3d, nan=0.0, posinf=30.0, neginf=0.0)

    # 4. Calibration & Sanity Review: real vet distribution vs simulated distribution
    calibration_review = []
    for g_idx, g_lbl in [(0, "S0"), (1, "S1"), (2, "S2")]:
        real_m = emp[g_idx]
        sim_m = X3d[(gt_2d == g_idx) & (~off_2d)]
        feat_cmp = []
        for fk, fname, unit in REVIEW_FEATS:
            ci = FIDX[fk]
            r_vals = real_m[:, ci] if len(real_m) else np.zeros(1)
            s_vals = sim_m[:, ci] if len(sim_m) else np.zeros(1)
            rm, sm = float(np.mean(r_vals)), float(np.mean(s_vals))
            rp50, sp50 = float(np.percentile(r_vals, 50)), float(np.percentile(s_vals, 50))
            rp90, sp90 = float(np.percentile(r_vals, 90)), float(np.percentile(s_vals, 90))
            diff_pct = ((sm - rm) / max(abs(rm), 1e-4)) * 100.0
            status = "合理" if abs(diff_pct) <= 25.0 else ("偏高" if diff_pct > 0 else "偏低")
            feat_cmp.append({
                "key": fk, "name": fname, "unit": unit,
                "real_mean": round(rm, 3), "sim_mean": round(sm, 3),
                "real_p50": round(rp50, 3), "sim_p50": round(sp50, 3),
                "real_p90": round(rp90, 3), "sim_p90": round(sp90, 3),
                "diff_pct": round(diff_pct, 1), "status": status,
            })
        calibration_review.append({
            "grade": g_lbl,
            "real_n": int(len(real_m)),
            "sim_n": int(len(sim_m)),
            "features": feat_cmp,
        })

    # 5. Evaluate real models + PM rule baseline
    all_models = {m["id"]: m for m in list_models()}
    eval_ids = ["pm_rule"] + [mid for mid in model_ids if mid in all_models]
    if len(eval_ids) == 1:
        # Auto-pick top 2 latest models if user didn't specify
        for m in list_models()[:2]:
            eval_ids.append(m["id"])

    X_flat = X3d.reshape(n_dogs * n_days, len(FKEYS))
    valid_mask_2d = ~off_2d
    y_true_valid = gt_2d[valid_mask_2d]

    model_leaderboard = []
    archetype_breakdown: dict[str, list[dict[str, Any]]] = {a["id"]: [] for a in ARCHETYPES}
    preds_app_by_model: dict[str, np.ndarray] = {}
    preds_raw_by_model: dict[str, np.ndarray] = {}

    for mid in eval_ids:
        if mid == "pm_rule":
            m_name = "PM 规则版 (基线)"
            raw_2d = _pm_rule_predict_2d(X3d, off_2d)
        else:
            meta = all_models[mid]
            m_name = meta.get("name") or mid
            pkl_path = SUITE_DIR / f"{mid}.pkl"
            if not pkl_path.exists():
                continue
            with open(pkl_path, "rb") as f:
                bundle = pickle.load(f)
            clf = bundle["clf"]
            classes = [int(c) for c in bundle["classes"]]
            fkeys = bundle.get("feature_keys") or FKEYS
            if fkeys == FKEYS:
                X_use = X_flat
            else:
                col_idx = [FIDX[k] for k in fkeys]
                X_use = X_flat[:, col_idx]
            preds_flat, _ = _predict_clf(clf, classes, X_use)
            raw_2d = preds_flat.astype(np.int8).reshape(n_dogs, n_days)
            raw_2d[off_2d] = -1

        app_2d = _vec_anti_jitter(raw_2d, off_2d, confirm_days=int(anti_jitter_days))
        preds_raw_by_model[mid] = raw_2d
        preds_app_by_model[mid] = app_2d

        met = _metrics_from_arrays(y_true_valid, app_2d[valid_mask_2d])
        raw_met = _metrics_from_arrays(y_true_valid, raw_2d[valid_mask_2d])

        # Jitter rate (transitions among consecutive valid days)
        trans = 0
        pairs = 0
        for d in range(1, n_days):
            both = valid_mask_2d[:, d] & valid_mask_2d[:, d - 1]
            pairs += int(both.sum())
            trans += int((app_2d[both, d] != app_2d[both, d - 1]).sum())
        jitter_pct = round(trans / max(pairs, 1) * 100.0, 2)

        # Average FP days per pure healthy dog
        healthy_idx = [i for i, a in enumerate(dog_arch) if a == "healthy"]
        if healthy_idx:
            h_app = app_2d[healthy_idx]
            h_val = valid_mask_2d[healthy_idx]
            avg_h_fp_days = round(float(((h_app > 0) & h_val).sum()) / len(healthy_idx), 1)
        else:
            avg_h_fp_days = 0.0

        pushes_per_dog = _sim_push_stats(app_2d, off_2d)
        avg_pushes = round(float(np.mean(pushes_per_dog)), 1)

        model_leaderboard.append({
            "model_id": mid,
            "name": m_name,
            "accuracy": met["accuracy"],
            "raw_accuracy": raw_met["accuracy"],
            "macro_f1": met["macro_f1"],
            "s0_fp_rate": met["s0_fp_rate"],
            "s1_recall": met["s1_recall"],
            "s2_recall": met["s2_recall"],
            "jitter_rate_pct": jitter_pct,
            "avg_healthy_fp_days": avg_h_fp_days,
            "avg_pushes_per_year": avg_pushes,
            "cm": met["cm"],
        })

        # Per-archetype breakdown
        for a in ARCHETYPES:
            aid = a["id"]
            idxs = [i for i, x in enumerate(dog_arch) if x == aid]
            if not idxs:
                continue
            sub_v = valid_mask_2d[idxs]
            sub_m = _metrics_from_arrays(gt_2d[idxs][sub_v], app_2d[idxs][sub_v])
            archetype_breakdown[aid].append({
                "model_id": mid,
                "name": m_name,
                "n_dogs": len(idxs),
                "accuracy": sub_m["accuracy"],
                "s0_fp_rate": sub_m["s0_fp_rate"],
                "s2_recall": sub_m["s2_recall"],
                "avg_pushes": round(float(np.mean(pushes_per_dog[idxs])), 1),
            })

    # 6. Build sample_dogs list (surface worst-error dogs + representative dogs from each archetype)
    primary_mid = eval_ids[1] if len(eval_ids) > 1 else eval_ids[0]
    prim_app = preds_app_by_model[primary_mid]
    dog_summaries = []
    for i in range(n_dogs):
        v = valid_mask_2d[i]
        nv = int(v.sum())
        err = int((prim_app[i, v] != gt_2d[i, v]).sum()) if nv > 0 else 0
        acc_i = round((1.0 - err / max(nv, 1)) * 100.0, 1)
        dog_summaries.append({
            "dog_idx": i,
            "dog_code": f"SIM_{i+1:04d}",
            "archetype": dog_arch[i],
            "archetype_name": next(a["short"] for a in ARCHETYPES if a["id"] == dog_arch[i]),
            "dog_mult": round(float(dog_mult[i, 0]), 2),
            "valid_days": nv,
            "s0_days": int((gt_2d[i, v] == 0).sum()),
            "s1_days": int((gt_2d[i, v] == 1).sum()),
            "s2_days": int((gt_2d[i, v] == 2).sum()),
            "primary_acc": acc_i,
            "err_days": err,
        })

    # Pick up to 80 dogs: top 16 hardest + 8 per archetype
    picked_idx: set[int] = set()
    sample_dogs = []
    for ds in sorted(dog_summaries, key=lambda x: x["primary_acc"])[:16]:
        picked_idx.add(ds["dog_idx"])
        sample_dogs.append({**ds, "tag": "高误差重点审阅"})
    for a in ARCHETYPES:
        cnt = 0
        for ds in dog_summaries:
            if ds["archetype"] == a["id"] and ds["dog_idx"] not in picked_idx:
                picked_idx.add(ds["dog_idx"])
                sample_dogs.append({**ds, "tag": "画像抽样"})
                cnt += 1
                if cnt >= 8:
                    break

    sim_id = f"sim_{uuid.uuid4().hex[:8]}"
    _put_cache(sim_id, {
        "n_dogs": n_dogs,
        "n_days": n_days,
        "dog_arch": dog_arch,
        "dog_mult": dog_mult[:, 0],
        "gt_2d": gt_2d,
        "off_2d": off_2d,
        "X3d": X3d,
        "preds_app": preds_app_by_model,
        "preds_raw": preds_raw_by_model,
        "model_names": {r["model_id"]: r["name"] for r in model_leaderboard},
    })

    elapsed_ms = int((time.perf_counter() - t0) * 1000)
    return {
        "sim_id": sim_id,
        "elapsed_ms": elapsed_ms,
        "n_dogs": n_dogs,
        "n_days": n_days,
        "total_dog_days": n_dogs * n_days,
        "valid_dog_days": int(valid_mask_2d.sum()),
        "source": source,
        "archetypes": ARCHETYPES,
        "archetype_counts": {a["id"]: int(sum(1 for x in dog_arch if x == a["id"])) for a in ARCHETYPES},
        "calibration_review": calibration_review,
        "model_leaderboard": model_leaderboard,
        "archetype_breakdown": archetype_breakdown,
        "sample_dogs": sample_dogs,
    }


def get_sim_dog_detail(sim_id: str, dog_idx: int) -> dict[str, Any] | None:
    cache = _SIM_CACHE.get(sim_id)
    if not cache:
        return None
    if dog_idx < 0 or dog_idx >= cache["n_dogs"]:
        return None
    n_days = cache["n_days"]
    gt = cache["gt_2d"][dog_idx]
    off = cache["off_2d"][dog_idx]
    X = cache["X3d"][dog_idx]
    lbls = ["S0", "S1", "S2"]
    days = []
    for d in range(n_days):
        is_off = bool(off[d])
        row: dict[str, Any] = {
            "day": d + 1,
            "gt": lbls[int(gt[d])],
            "off": is_off,
            "wear_h": round(float(X[d, FIDX["wear_ratio"]]) * 24.0, 1),
            "scratch_per_h": round(float(X[d, FIDX["scratch_per_h"]]), 2),
            "deep_night_rate": round(float(X[d, FIDX["deep_night_rate"]]), 2),
            "zn_rate": round(float(X[d, FIDX["zn_rate"]]), 2),
            "rest_int_rate": round(float(X[d, FIDX["rest_interrupted_rate"]]), 2),
            "avg_dur_sec": round(float(X[d, FIDX["avg_dur_sec"]]), 1),
            "ema3": round(float(X[d, FIDX["ema3_scratch_per_h"]]), 2),
            "rel_count": round(float(X[d, FIDX["rel_count_ratio"]]), 2),
            "preds": {},
        }
        for mid, arr in cache["preds_app"].items():
            v = int(arr[dog_idx, d])
            row["preds"][mid] = "断联" if v < 0 else lbls[v]
        days.append(row)

    aid = cache["dog_arch"][dog_idx]
    return {
        "sim_id": sim_id,
        "dog_idx": dog_idx,
        "dog_code": f"SIM_{dog_idx+1:04d}",
        "archetype": aid,
        "archetype_name": next(a["name"] for a in ARCHETYPES if a["id"] == aid),
        "dog_mult": round(float(cache["dog_mult"][dog_idx]), 2),
        "model_names": cache["model_names"],
        "days": days,
    }


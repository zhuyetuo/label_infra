"""皮肤评估专项（纯项圈上线模式 + 抗蓝牙断联门控 + 抗上游抓挠误/漏报 + 按真实狗防泄漏）。

核心原则：
1. 纯项圈上线模式（IMU-Only）为一等公民：不依赖问诊问答、不依赖兽医照片评级即可训练与上线评估；
2. 按真实物理狗（dog_name）统一归并：把 IMU1 / IMU2 / IMU1+IMU2 合并到同一只狗，防跨项圈数据泄漏，统一基线与连抓天数；
3. 抗蓝牙断联：按有效佩戴小时做速率归一化；三档质量门控（绿>=12h / 黄4-12h单向预警且不污染基线 / 红<4h跳过）；
4. 抗上游抓挠误报/漏报：引入 3 天滑动平滑频率、单次平均时长、簇发占比；支持「AI特征 → 人工精标档位」噪声校准训练。
"""
from __future__ import annotations

import json
import os
import pickle
import re
import uuid
from collections import Counter
from datetime import date as _date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.skin_daily import SkinDailyStat

SUITE_DIR = Path(os.environ.get("NAS_ROOT", "/home/toky/ai_data")) / ".skin_suite"
MODELS_META = SUITE_DIR / "models.json"
TESTSETS_META = SUITE_DIR / "test_sets.json"

TIER_MAP = {"S0": 0, "S1": 1, "S2": 2}
IDX_TIER = {0: "S0", 1: "S1", 2: "S2"}
C_TO_PROXY = {"C0": "S0", "C1": "S1", "C2": "S2", "C3": "S2"}

POP_HEALTHY_RATE = 0.65  # 健康狗群体先验基线（次/小时，对齐 Whistle 口径与本平台实测健康犬分布）

FEATURE_NAMES = [
    ("scratch_per_h", "每小时抓挠次数"),
    ("ema3_scratch_per_h", "3天平滑抓挠频率"),
    ("dur_sec_per_h", "每小时抓挠秒数"),
    ("avg_dur_sec", "单次平均抓挠时长"),
    ("max_dur_sec", "单次最长抓挠(秒)"),
    ("cluster_per_h", "每小时簇发次数"),
    ("burst_ratio", "簇发占比"),
    ("night_ratio", "夜间抓挠占比"),
    ("zn_rate", "夜间抓挠频率"),
    ("rel_count_ratio", "相对个人自身倍率"),
    ("persistence_bridged", "断联桥接连抓天数"),
    ("wear_ratio", "有效佩戴覆盖率"),
    ("rel_pop_ratio", "相对健康群体倍率"),
    ("sec_per_day", "每日抓挠总秒数(Whistle口径)"),
    ("deep_night_rate", "凌晨深睡抓挠(0~5点)"),
    ("rest_interrupted_rate", "静息态打断抓挠"),
    ("m2_acc", "爆发活力 M2ACC (g)"),
    ("m30_acc", "运动活力 M30ACC (g)"),
    ("m60_acc", "日常活力 M60ACC (g)"),
]


def _ensure_dir() -> None:
    SUITE_DIR.mkdir(parents=True, exist_ok=True)


def _read_json(path: Path, default: Any) -> Any:
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return default


def _write_json(path: Path, data: Any) -> None:
    _ensure_dir()
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    invalidate_skin_suite_cache()


def _loads(raw: Any) -> dict:
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else {}
    except Exception:
        return {}


_SHENZHEN_IMU_MAP: dict[str, str] = {
    "IMU9": "小白(雷诺)", "IMU10": "小白(雷诺)",
    "IMU11": "板凳", "IMU12": "板凳",
    "IMU13": "秃子", "IMU14": "秃子",
    "IMU15": "旺财", "IMU16": "旺财",
    "IMU17": "年糕", "IMU18": "年糕",
    "IMU19": "闪电", "IMU20": "闪电",
}

_BOLANGWANG_IMU_MAP: dict[str, str] = {
    "IMU9": "奥迪", "IMU10": "奥迪",
    "IMU11": "小七", "IMU12": "小七",
    "IMU13": "平安", "IMU14": "平安",
    "IMU15": "久久", "IMU16": "久久",
    "IMU17": "旺财1", "IMU18": "旺财1",
    "IMU19": "小白(博朗旺)", "IMU20": "小白(博朗旺)",
}


def canonical_dog_name(imu: str, dog_map: dict[str, str], ci: dict | None = None, date_str: str | None = None) -> str:
    """将 IMU1 / IMU2 / IMU1+IMU2 按日期与场地统一映射到真实物理狗名：
    - 2026-10-15 及之前 IMU9~IMU20 属于深圳雷诺狗场 6 只狗（小白(雷诺)/板凳/秃子/旺财/年糕/闪电）
    - 2026-10-16 之后优先按 dogs 表的佩戴起止日期匹配（如 11-27 及以前 IMU15/16=久久，11-28 起=富贵），
      再走当前活跃 dog_map，最后回退 _BOLANGWANG_IMU_MAP
    """
    parts = [p.strip().upper() for p in str(imu or "").split("+") if p.strip()]
    if date_str and str(date_str) <= "2026-10-15":
        for p in parts:
            if p in _SHENZHEN_IMU_MAP:
                return _SHENZHEN_IMU_MAP[p]
    if date_str:
        try:
            from app.services.dog_name_service import dated_dog_name_for_imu
            for p in parts:
                dnm = dated_dog_name_for_imu(p, str(date_str))
                if dnm:
                    return "小白(博朗旺)" if dnm == "小白" else dnm
        except Exception:
            pass
    if imu in dog_map and dog_map[imu]:
        nm = dog_map[imu]
        return "小白(博朗旺)" if nm == "小白" else nm
    for p in parts:
        if p in dog_map and dog_map[p]:
            nm = dog_map[p]
            return "小白(博朗旺)" if nm == "小白" else nm
    if date_str and str(date_str) > "2026-10-15":
        for p in parts:
            if p in _BOLANGWANG_IMU_MAP:
                return _BOLANGWANG_IMU_MAP[p]
    if ci and ci.get("dog_name"):
        return str(ci["dog_name"]).strip()
    return str(imu).strip()


def quality_tier_of(wear_h: float) -> str:
    if wear_h >= 16.0:
        return "green"
    if wear_h >= 4.0:
        return "yellow"
    return "red"


def list_test_sets() -> list[dict]:
    return _read_json(TESTSETS_META, [])


def save_test_set(name: str, dog_imus: list[str], is_healthy_control: bool = False, note: str = "") -> dict:
    sets = list_test_sets()
    ts = {
        "id": uuid.uuid4().hex[:8],
        "name": name.strip() or "未命名测试集",
        "dog_imus": sorted({x.strip() for x in dog_imus if x and x.strip()}),
        "is_healthy_control": bool(is_healthy_control),
        "note": note.strip(),
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
    }
    sets.insert(0, ts)
    _write_json(TESTSETS_META, sets)
    return ts


def delete_test_set(set_id: str) -> bool:
    sets = list_test_sets()
    nxt = [s for s in sets if s.get("id") != set_id]
    if len(nxt) == len(sets):
        return False
    _write_json(TESTSETS_META, nxt)
    return True


def _locked_test_dogs() -> set[str]:
    out: set[str] = set()
    for s in list_test_sets():
        out.update(s.get("dog_imus") or [])
    return out


def list_models() -> list[dict]:
    return _read_json(MODELS_META, [])


def update_model_note(model_id: str, note: str) -> dict | None:
    ms = list_models()
    for m in ms:
        if m.get("id") == model_id:
            m["note"] = note.strip()
            _write_json(MODELS_META, ms)
            return m
    return None


def activate_model(model_id: str) -> dict | None:
    ms = list_models()
    found = None
    for m in ms:
        m["active"] = (m.get("id") == model_id)
        if m["active"]:
            found = m
    if found:
        _write_json(MODELS_META, ms)
    return found


def delete_model(model_id: str) -> bool:
    ms = list_models()
    nxt = [m for m in ms if m.get("id") != model_id]
    if len(nxt) == len(ms):
        return False
    _write_json(MODELS_META, nxt)
    pkl = SUITE_DIR / f"{model_id}.pkl"
    if pkl.exists():
        pkl.unlink(missing_ok=True)
    return True


_VET_DOG_ALIASES: list[tuple[str, str]] = [
    ("卡斯罗旺财", "旺财1"),
    ("拳师犬小白", "小白1"),
    ("拳师犬富贵", "富贵"),
    ("富贵", "富贵"),
    ("小黄", "小黄"),
    ("大黑", "大黑"),
    ("东德牧羊犬奥迪", "奥迪"),
    ("拉布拉多小七", "小七"),
    ("拳师犬平安", "平安"),
    ("拳师犬久久", "久久"),
    ("杜小满", "小满"),
    ("小满", "小满"),
    ("bibi", "bibi"),
    ("bali", "巴利"),
    ("巴利", "巴利"),
    ("lulu", "lulu"),
    ("法斗旺财", "旺财"),
    ("比熊小白", "小白(雷诺)"),
    ("板凳", "板凳"),
    ("秃子", "秃子"),
    ("年糕", "年糕"),
    ("闪电", "闪电"),
]


def _match_vet_dog(dog_folder: str) -> str:
    low = str(dog_folder or "").strip().lower()
    if low in ("小白(博朗旺)", "小白（博朗旺）"):
        return "小白1"
    for pat, target in _VET_DOG_ALIASES:
        if pat in low:
            return target
    return str(dog_folder or "").strip()


def _parse_folder_date(folder: str) -> str | None:
    s = str(folder or "")
    m = re.search(r"(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    m2 = re.search(r"(\d{4})(\d{2})(\d{2})", s)
    if m2:
        return f"{m2.group(1)}-{m2.group(2)}-{m2.group(3)}"
    return None


async def _load_vet_grades(db: AsyncSession) -> dict[tuple[str, str], str]:
    """直接从 skin_photo_ratings 读取全部兽医照片评级，按(物理狗, 日期)多数投票归并。"""
    votes: dict[tuple[str, str], list[str]] = {}
    try:
        rows = (
            await db.execute(
                text("SELECT folder, dog_folder, grade FROM skin_photo_ratings WHERE album = 'skin' AND grade IN ('S0','S1','S2')")
            )
        ).all()
    except Exception:
        return {}
    for folder, dog_folder, grade in rows:
        d_str = _parse_folder_date(folder)
        if not d_str:
            continue
        dname = _match_vet_dog(dog_folder)
        votes.setdefault((dname, d_str), []).append(str(grade))

    out: dict[tuple[str, str], str] = {}
    sev = {"S0": 0, "S1": 1, "S2": 2}
    for k, gs in votes.items():
        cnt = Counter(gs)
        # Majority vote; tie-break by higher severity
        best = sorted(cnt.items(), key=lambda x: (x[1], sev.get(x[0], 0)), reverse=True)[0][0]
        out[k] = best
    return out


async def _load_dog_profiles(db: AsyncSession) -> dict[str, dict]:
    """从 dogs 表读取每只狗的体型、场地、入库时皮肤评估及品种。"""
    out: dict[str, dict] = {}
    try:
        rows = (
            await db.execute(
                text(
                    "SELECT name, size, site, intake_skin_level, intake_skin_note, skin_level, breed "
                    "FROM dogs WHERE name IS NOT NULL"
                )
            )
        ).all()
    except Exception:
        return out
    for name, size, site, intake_lvl, intake_note, skin_lvl, breed in rows:
        k = str(name).strip()
        if not k:
            continue
        cur = {
            "dog_size": str(size or "").strip() or "未填",
            "dog_site": str(site or "").strip() or "未知场地",
            "intake_skin_level": str(intake_lvl or "").strip() or "未填",
            "intake_skin_note": str(intake_note or "").strip(),
            "skin_level": str(skin_lvl or "").strip() or "",
            "dog_breed": str(breed or "").strip() or "",
        }
        # Distinguish duplicate dog names across kennels (e.g. 小白 in 深圳雷诺 vs 佛山博朗旺)
        if k == "小白":
            if "雷诺" in cur["dog_site"]:
                out["小白(雷诺)"] = cur
            elif "博朗旺" in cur["dog_site"]:
                out["小白(博朗旺)"] = cur
        prev = out.get(k)
        if prev is None or (prev["dog_site"] == "未知场地" and cur["dog_site"] != "未知场地") or (
            prev["intake_skin_level"] == "未填" and cur["intake_skin_level"] != "未填"
        ):
            out[k] = cur
    return out



import time as _time
_POOL_CACHE: dict[str, tuple[float, dict]] = {}
_DAILY_CACHE: dict[tuple[str, str, bool], tuple[float, dict]] = {}
_CACHE_TTL_S = 60.0


def invalidate_skin_suite_cache() -> None:
    _POOL_CACHE.clear()
    _DAILY_CACHE.clear()

async def build_pool(db: AsyncSession, source: str = "ai") -> dict:
    _now_c = _time.monotonic()
    _hit_c = _POOL_CACHE.get(source)
    if _hit_c and (_now_c - _hit_c[0]) < _CACHE_TTL_S:
        return _hit_c[1]
    """构建按真实物理狗归并的、抗蓝牙断联 & 抗上游误漏报的狗×天评估数据池。
    source 支持: "ai" | "human" | "snap:<snap_id>"（任意服务端/端侧行为模型快照）。"""
    from app.services.dog_name_service import imu_dog_map
    from app.services.skin_snapshot_service import load_snapshot_rows

    is_snap = str(source).startswith("snap:")
    dog_map = await imu_dog_map()
    dog_profiles = await _load_dog_profiles(db)

    # Fetch human rows so AI / snapshot pools know the human-corrected tier (for noise-calibrated training & evaluation!)
    human_tier_by_key: dict[tuple[str, str], str] = {}
    if source != "human":
        h_rows = (
            await db.execute(select(SkinDailyStat).where(SkinDailyStat.source == "human"))
        ).scalars().all()
        for hr in h_rows:
            dstr_h = str(hr.stat_date)
            hdog = canonical_dog_name(hr.imu, dog_map, _loads(hr.c_inputs), date_str=dstr_h)
            human_tier_by_key[(hdog, dstr_h)] = C_TO_PROXY.get(str(hr.c_tier or "C0"), "S0")

    vet_by_key = await _load_vet_grades(db)

    locked = _locked_test_dogs()

    # Build unified per-dog chronological raw entries: (date_str, imu, ai_mode, wear_h, ev_cnt, dur_min, max_dur, cluster, night_cnt, zn, pm_c_val, pm_c_tier, proxy_s)
    by_dog_raw: dict[str, list[dict]] = {}
    if is_snap:
        snap_id = source[5:]
        for sr in load_snapshot_rows(snap_id):
            dstr_s = str(sr["date"])
            imu_s = str(sr.get("imu") or sr.get("dog_name") or "")
            if imu_s.upper() == "UNKNOWN" or str(sr.get("dog_name", "")).upper() == "UNKNOWN":
                continue
            dname = canonical_dog_name(imu_s, dog_map, date_str=dstr_s)
            by_dog_raw.setdefault(dname, []).append({
                "date": dstr_s,
                "imu": str(sr.get("imu") or dname),
                "ai_mode": str(sr.get("ai_mode") or source),
                "wear_h": max(0.0, min(24.0, float(sr.get("wear_hours") or 0.0))),
                "ev_cnt": float(sr.get("event_count") or 0.0),
                "dur_min": float(sr.get("duration_min") or 0.0),
                "max_dur": float(sr.get("max_dur_sec") or 0.0),
                "cluster": float(sr.get("cluster_count") or 0.0),
                "night_cnt": float(sr.get("night_event_count") or 0.0),
                "zn": float(sr.get("zn") or 0.0),
                **({"deep_night": float(sr["deep_night_event_count"])} if sr.get("deep_night_event_count") is not None else {}),
                **({"rest_int": float(sr["rest_interrupted_count"])} if sr.get("rest_interrupted_count") is not None else {}),
                "pm_c_val": None,
                "pm_c_tier": sr.get("proxy_tier") or "S0",
                "proxy_s": sr.get("proxy_tier") or "S0",
            })
    else:
        rows_db = (
            await db.execute(
                select(SkinDailyStat)
                .where(SkinDailyStat.source == source)
                .order_by(SkinDailyStat.imu, SkinDailyStat.stat_date)
            )
        ).scalars().all()
        by_dog_date: dict[tuple[str, str], SkinDailyStat] = {}
        for r in rows_db:
            ci = _loads(r.c_inputs)
            dstr_r = str(r.stat_date)
            dname = canonical_dog_name(r.imu, dog_map, ci, date_str=dstr_r)
            key = (dname, dstr_r)
            prev = by_dog_date.get(key)
            if prev is None or (r.wear_seconds or 0.0) > (prev.wear_seconds or 0.0):
                by_dog_date[key] = r
        for (dname, d_str), r in by_dog_date.items():
            st = _loads(r.stats)
            ci = _loads(r.c_inputs)
            wear_h = float(st.get("valid_wear_hours") if st.get("valid_wear_hours") is not None else (r.wear_seconds or 0.0) / 3600.0)
            pm_c = str(r.c_tier or "C0")
            by_dog_raw.setdefault(dname, []).append({
                "date": d_str,
                "imu": r.imu,
                "ai_mode": r.ai_mode or "",
                "wear_h": max(0.0, min(24.0, wear_h)),
                "ev_cnt": float(st.get("event_count") or ci.get("today_count") or 0.0),
                "dur_min": float(st.get("total_duration_min") or ci.get("today_duration_min") or 0.0),
                "max_dur": float(st.get("max_event_duration_sec") or 0.0),
                "cluster": float(st.get("cluster_count") or ci.get("cluster_count") or 0.0),
                "night_cnt": float(st.get("night_event_count") or ci.get("zn") or 0.0),
                "zn": float(ci.get("zn") or st.get("zn") or 0.0),
                "pm_c_val": r.c_value,
                "pm_c_tier": pm_c,
                "proxy_s": C_TO_PROXY.get(pm_c, "S0"),
            })

    items: list[dict] = []
    dog_imus_seen: dict[str, set[str]] = {}
    from app.services.mxacc_service import load_mxacc_cache
    mxacc_pool_cache = load_mxacc_cache()
    for dname, grp in sorted(by_dog_raw.items()):
        grp.sort(key=lambda x: x["date"])
        parsed_grp = []
        for g in grp:
            dog_imus_seen.setdefault(dname, set()).add(g["imu"])
            wear_h = g["wear_h"]
            qt = quality_tier_of(wear_h)
            rate = g["ev_cnt"] / max(wear_h, 1.0) if wear_h > 0 else 0.0
            parsed_grp.append((g, wear_h, qt, rate))

        # Causal 30-day rolling personal baseline + collar-adaptation guard + gap-aware streak
        green_hist: list[tuple[_date, float]] = []
        all_green_idx = 0
        streak = 0
        ema3 = POP_HEALTHY_RATE
        prev_active_dt: _date | None = None

        for (g, wear_h, qt, rate) in parsed_grp:
            d_str = g["date"]
            try:
                dt_cur = _date.fromisoformat(d_str)
            except Exception:
                dt_cur = None

            # Update 30-day rolling green-day history (causal: only <= today)
            if qt == "green":
                all_green_idx += 1
                if dt_cur is not None:
                    green_hist.append((dt_cur, rate))
            if dt_cur is not None:
                green_hist = [(d0, r0) for (d0, r0) in green_hist if 0 <= (dt_cur - d0).days <= 30]

            # Collar-adaptation guard: if >=5 green days and Day 1-2 > 1.5x later median, strip Day 1-2 spikes
            rates_30d = [r0 for _, r0 in green_hist]
            if len(rates_30d) >= 5:
                later_med = float(np.median(rates_30d[2:]))
                cleaned = [r0 for i0, r0 in enumerate(rates_30d) if not (i0 < 2 and r0 > max(later_med * 1.5, 0.8))]
                if cleaned:
                    rates_30d = cleaned

            n_g30 = len(rates_30d)
            if n_g30 == 0:
                base_rate = POP_HEALTHY_RATE
            elif n_g30 < 7:
                # Empirical Bayes shrinkage toward population healthy prior during Day 1-6
                med_self = float(np.median(rates_30d))
                base_rate = (n_g30 * med_self + 2.0 * POP_HEALTHY_RATE) / (n_g30 + 2.0)
            else:
                base_rate = float(np.median(rates_30d))
            base_rate_safe = max(base_rate, 0.08)

            # Intermittent wear gap handling: <=2 days bridge, >=3 days reset streak & EMA
            gap_days = (dt_cur - prev_active_dt).days if (dt_cur and prev_active_dt) else 1
            if gap_days >= 3:
                streak = 0
                ema3 = rate if qt != "red" else base_rate

            rel_ratio = rate / base_rate_safe
            if qt == "green":
                ema3 = 0.5 * rate + 0.5 * ema3
                if rel_ratio >= 1.6 or rate >= 0.8:
                    streak += 1
                else:
                    streak = 0
                if dt_cur is not None:
                    prev_active_dt = dt_cur
            elif qt == "yellow":
                ema3 = 0.3 * rate + 0.7 * ema3
                if rel_ratio >= 1.8 or rate >= 1.0:
                    streak += 1
                if dt_cur is not None:
                    prev_active_dt = dt_cur

            if all_green_idx <= 2:
                lifecycle_stage = f"适应期({all_green_idx}/2)"
            elif n_g30 < 3:
                lifecycle_stage = f"累计中({n_g30}/3)"
            elif n_g30 < 5:
                lifecycle_stage = f"初版基线({n_g30}天)"
            elif n_g30 < 7:
                lifecycle_stage = f"进阶基线({n_g30}天)"
            else:
                lifecycle_stage = f"精准基线({n_g30}天)"

            missing_h = round(max(0.0, 24.0 - wear_h), 2)
            ev_cnt = g["ev_cnt"]
            dur_min = g["dur_min"]
            avg_dur = (dur_min * 60.0) / max(ev_cnt, 1.0) if ev_cnt > 0 else 0.0
            burst_ratio = min(1.0, g["cluster"] / max(ev_cnt, 1.0)) if ev_cnt > 0 else 0.0

            dur_sec_h = (dur_min * 60.0) / max(wear_h, 1.0)
            feats = {
                "scratch_per_h": round(rate, 4),
                "ema3_scratch_per_h": round(ema3, 4),
                "dur_sec_per_h": round(dur_sec_h, 3),
                "avg_dur_sec": round(avg_dur, 2),
                "max_dur_sec": round(g["max_dur"], 2),
                "cluster_per_h": round(g["cluster"] / max(wear_h, 1.0), 4),
                "burst_ratio": round(burst_ratio, 4),
                "night_ratio": round(g["night_cnt"] / max(ev_cnt, 1.0), 4),
                "zn_rate": round(g["zn"] / max(wear_h * 0.4, 1.0), 4),
                "rel_count_ratio": round(min(rel_ratio, 20.0), 3),
                "persistence_bridged": float(streak),
                "wear_ratio": round(wear_h / 24.0, 4),
                "rel_pop_ratio": round(min(rate / POP_HEALTHY_RATE, 30.0), 3),
                "sec_per_day": round(dur_sec_h * 24.0, 1),
                "deep_night_rate": round(float(g.get("deep_night", g["night_cnt"] * 0.6)) / max(wear_h * 0.21, 1.0), 4),
                "rest_interrupted_rate": round(float(g.get("rest_int", g["night_cnt"] * 0.5)) / max(wear_h, 1.0), 4),
            }
            d_str = g["date"]
            _mx = mxacc_pool_cache.get(f"{dname}|{d_str}") or {}
            feats["m2_acc"] = round(float(_mx.get("m2_acc") or 0.0), 3)
            feats["m30_acc"] = round(float(_mx.get("m30_acc") or 0.0), 3)
            feats["m60_acc"] = round(float(_mx.get("m60_acc") or 0.0), 3)
            vet_g = vet_by_key.get((dname, d_str))
            if not vet_g:
                # ±1 day alignment fallback (skin disease severity persists across adjacent days)
                try:
                    dt_cur = _date.fromisoformat(d_str)
                    vet_g = (
                        vet_by_key.get((dname, (dt_cur - timedelta(days=1)).isoformat()))
                        or vet_by_key.get((dname, (dt_cur + timedelta(days=1)).isoformat()))
                    )
                except Exception:
                    pass
            # Recalibrate snapshot proxy tier relative to dog's own green-day baseline (prevents 95% FP on high-recall models!)
            if is_snap:
                if (rel_ratio >= 2.2 and rate >= 1.5 and dur_min >= 2.5) or (rate >= 3.0 and dur_min >= 4.0):
                    proxy_s = "S2"
                elif (rel_ratio >= 1.5 and rate >= 0.8) or (rate >= 1.6 and dur_min >= 1.5):
                    proxy_s = "S1"
                else:
                    proxy_s = "S0"
            else:
                proxy_s = g["proxy_s"]
            human_s = human_tier_by_key.get((dname, d_str)) if source != "human" else proxy_s
            is_locked = (dname in locked) or (g["imu"] in locked)
            prof = dog_profiles.get(dname) or {}
            items.append({
                "key": f"{dname}::{d_str}",
                "date": d_str,
                "imu": g["imu"],
                "dog_id": dname,
                "dog_name": dname,
                "dog_size": prof.get("dog_size", "未填"),
                "dog_site": prof.get("dog_site", "未知场地"),
                "intake_skin_level": prof.get("intake_skin_level", "未填"),
                "intake_skin_note": prof.get("intake_skin_note", ""),
                "dog_breed": prof.get("dog_breed", ""),
                "source": source,
                "ai_mode": g["ai_mode"],
                "wear_hours": round(wear_h, 2),
                "missing_hours": missing_h,
                "quality_tier": qt,
                "event_count": int(round(ev_cnt)),
                "rest_interrupted_count": int(round(float(g.get("rest_int", 0)))),
                "duration_min": round(dur_min, 2),
                "pm_c_value": g["pm_c_val"],
                "pm_c_tier": g["pm_c_tier"],
                "proxy_tier": proxy_s,
                "human_tier": human_s,
                "vet_grade": vet_g,
                "green_base_rate": round(base_rate, 3),
                "valid_days_30d": n_g30,
                "dog_green_idx": all_green_idx,
                "lifecycle_stage": lifecycle_stage,
                "in_test_set": is_locked,
                "features": feats,
            })

    items.sort(key=lambda x: (x["date"], x["dog_name"]), reverse=True)
    summary = {
        "total_rows": len(items),
        "unique_dogs": len(by_dog_raw),
        "green_days": sum(1 for x in items if x["quality_tier"] == "green"),
        "yellow_days": sum(1 for x in items if x["quality_tier"] == "yellow"),
        "red_days": sum(1 for x in items if x["quality_tier"] == "red"),
        "vet_labeled_days": sum(1 for x in items if x["vet_grade"]),
        "human_calibrated_days": sum(1 for x in items if x["human_tier"]),
        "test_locked_dogs": sum(1 for d in by_dog_raw if d in locked),
        "tier_counts_proxy": {t: sum(1 for x in items if x["proxy_tier"] == t) for t in ("S0", "S1", "S2")},
        "tier_counts_vet": {t: sum(1 for x in items if x["vet_grade"] == t) for t in ("S0", "S1", "S2")},
        "all_dogs": sorted(
            [
                {
                    "imu": dname,
                    "dog_name": f"{dname} ({(dog_profiles.get(dname) or {}).get('dog_size', '?')}·{(dog_profiles.get(dname) or {}).get('dog_site', '?')}·入库:{(dog_profiles.get(dname) or {}).get('intake_skin_level', '?')})",
                    "dog_size": (dog_profiles.get(dname) or {}).get("dog_size", "未填"),
                    "dog_breed": (dog_profiles.get(dname) or {}).get("dog_breed", ""),
                    "dog_site": (dog_profiles.get(dname) or {}).get("dog_site", "未知场地"),
                    "intake_skin_level": (dog_profiles.get(dname) or {}).get("intake_skin_level", "未填"),
                    "n_days": len(v),
                    "in_test": dname in locked,
                }
                for dname, v in by_dog_raw.items()
            ],
            key=lambda d: d["imu"],
        ),
    }
    _res_pool = {"summary": summary, "rows": items, "feature_names": [{"key": k, "label": lbl} for k, lbl in FEATURE_NAMES]}
    _POOL_CACHE[source] = (_time.monotonic(), _res_pool)
    return _res_pool


def _feat_matrix(rows: list[dict], feature_keys: list[str] | None = None) -> np.ndarray:
    keys = feature_keys or [k for k, _ in FEATURE_NAMES]
    return np.array([[float(r["features"].get(k, 0.0)) for k in keys] for r in rows], dtype=np.float32)


def _metrics_3cls(y_true: np.ndarray, y_pred: np.ndarray) -> dict:
    cm = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    for t, p in zip(y_true.tolist(), y_pred.tolist()):
        if 0 <= t < 3 and 0 <= p < 3:
            cm[t][p] += 1
    f1s = []
    for c in range(3):
        tp = cm[c][c]
        fp = sum(cm[r][c] for r in range(3) if r != c)
        fn = sum(cm[c][k] for k in range(3) if k != c)
        if tp + fn > 0 or tp + fp > 0:
            f1s.append(2 * tp / max(2 * tp + fp + fn, 1))
    s2_tot = sum(cm[2])
    s2_rec = cm[2][2] / s2_tot if s2_tot > 0 else None
    s0_tot = sum(cm[0])
    s0_fp = (cm[0][1] + cm[0][2]) / s0_tot if s0_tot > 0 else None
    acc = sum(cm[i][i] for i in range(3)) / max(len(y_true), 1)
    return {
        "n": int(len(y_true)),
        "accuracy": round(acc * 100, 2),
        "macro_f1": round(float(np.mean(f1s)) * 100, 2) if f1s else 0.0,
        "s2_recall": round(s2_rec * 100, 2) if s2_rec is not None else None,
        "s0_fp_rate": round(s0_fp * 100, 2) if s0_fp is not None else None,
        "confusion_matrix": cm,
    }


def _make_clf(algo: str):
    from sklearn.ensemble import GradientBoostingClassifier, RandomForestClassifier
    from sklearn.linear_model import LogisticRegression
    from sklearn.naive_bayes import GaussianNB
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    from app.services.skin_bhm import HierarchicalNBAnomaly, HierarchicalOrderedLogistic

    if algo == "bhm_ord":
        return HierarchicalOrderedLogistic(sigma_beta=1.0, sigma_alpha=0.8)
    if algo == "bhm_nb":
        return HierarchicalNBAnomaly(dispersion=2.5)
    if algo == "ens":
        from sklearn.ensemble import VotingClassifier
        return VotingClassifier(
            estimators=[
                ("xgb", _make_clf("xgb")),
                ("gbdt", _make_clf("gbdt")),
                ("rf", _make_clf("rf")),
            ],
            voting="soft",
            weights=[1.0, 1.2, 1.0],
        )
    if algo == "rf":
        return RandomForestClassifier(n_estimators=140, max_depth=6, class_weight="balanced", random_state=42)
    if algo == "logreg":
        return make_pipeline(StandardScaler(), LogisticRegression(max_iter=500, class_weight="balanced"))
    if algo == "nb":
        return make_pipeline(StandardScaler(), GaussianNB(var_smoothing=1e-2))
    if algo == "xgb":
        try:
            from xgboost import XGBClassifier
            return XGBClassifier(
                n_estimators=100,
                max_depth=3,
                learning_rate=0.05,
                subsample=0.85,
                colsample_bytree=0.85,
                reg_alpha=0.5,
                reg_lambda=2.0,
                eval_metric="mlogloss",
                random_state=42,
                n_jobs=2,
            )
        except ImportError:
            from sklearn.ensemble import HistGradientBoostingClassifier
            return HistGradientBoostingClassifier(max_iter=100, max_depth=3, learning_rate=0.05, l2_regularization=2.0, random_state=42)
    return GradientBoostingClassifier(n_estimators=100, max_depth=3, learning_rate=0.05, subsample=0.85, random_state=42)


def _fit_clf(clf, X: np.ndarray, y: np.ndarray, sw: np.ndarray | None = None, groups: np.ndarray | None = None):
    """Fit classifier safely even when y has non-contiguous class IDs (e.g. [0, 2] for XGBoost) or BHM with groups."""
    from app.services.skin_bhm import HierarchicalNBAnomaly, HierarchicalOrderedLogistic

    if isinstance(clf, (HierarchicalOrderedLogistic, HierarchicalNBAnomaly)):
        clf.fit(X, y, groups=groups, sample_weight=sw)
        return clf, list(clf.classes_)

    uniq = sorted(set(y.tolist()))
    remap = {c: i for i, c in enumerate(uniq)}
    y_enc = np.array([remap[int(v)] for v in y], dtype=np.int64)
    try:
        if sw is not None:
            clf.fit(X, y_enc, sample_weight=sw)
        else:
            clf.fit(X, y_enc)
    except (TypeError, ValueError):
        clf.fit(X, y_enc)
    return clf, uniq


def _predict_clf(clf, classes: list[int], X: np.ndarray, groups: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray | None]:
    from app.services.skin_bhm import HierarchicalNBAnomaly, HierarchicalOrderedLogistic

    if isinstance(clf, (HierarchicalOrderedLogistic, HierarchicalNBAnomaly)):
        preds = clf.predict(X, groups=groups)
        probas = clf.predict_proba(X, groups=groups)
        return preds, probas

    raw_p = clf.predict(X)
    preds = np.array([classes[int(i)] if 0 <= int(i) < len(classes) else int(i) for i in raw_p], dtype=np.int64)
    probas = clf.predict_proba(X) if hasattr(clf, "predict_proba") else None
    return preds, probas


async def train_skin_model(
    db: AsyncSession,
    name: str = "",
    source: str = "ai",
    input_mode: str = "imu_only",
    label_source: str = "human_calibrated",
    quality_filter: str = "green_yellow",
    algo: str = "gbdt",
    note: str = "",
) -> dict:
    """按真实物理狗严格隔离测试集，训练纯项圈抗断联/抗误漏报皮肤评估模型并做按狗 GroupKFold 交叉验证。"""
    from sklearn.model_selection import GroupKFold

    pool = await build_pool(db, source=source)
    rows = pool["rows"]

    allowed_qt = {"green"} if quality_filter == "green_only" else {"green", "yellow"}
    train_rows = []
    y_list = []
    w_list = []
    for r in rows:
        if r["in_test_set"]:
            continue
        if r["quality_tier"] not in allowed_qt:
            continue
        if label_source == "vet_only":
            lbl = r["vet_grade"]
        elif label_source == "vet_plus_proxy":
            lbl = r["vet_grade"] or r["human_tier"] or r["proxy_tier"]
        elif label_source == "human_calibrated":
            lbl = r["human_tier"]
        else:
            lbl = r["proxy_tier"]
        if lbl not in TIER_MAP:
            continue
        train_rows.append(r)
        y_list.append(TIER_MAP[lbl])
        w_list.append(1.0 if r["quality_tier"] == "green" else max(0.35, r["wear_hours"] / 12.0))

    if len(train_rows) < 12:
        raise ValueError(f"可用训练样本不足（仅 {len(train_rows)} 条），请放宽质量过滤或切换标签来源。")

    X = _feat_matrix(train_rows)
    y = np.array(y_list, dtype=np.int64)
    sw = np.array(w_list, dtype=np.float32)
    # Group strictly by canonical physical dog_name (never raw imu!)
    groups = np.array([r["dog_name"] for r in train_rows])
    uniq_cls = sorted(set(y.tolist()))
    if len(uniq_cls) < 2:
        raise ValueError(f"训练集中只有 1 个类别（{uniq_cls}），无法训练分类器。")

    n_dogs = len(set(groups.tolist()))
    n_splits = min(5, n_dogs)
    cv_metrics = None
    if n_splits >= 2:
        gkf = GroupKFold(n_splits=n_splits)
        oof = np.zeros_like(y)
        for tr_i, va_i in gkf.split(X, y, groups):
            if len(set(y[tr_i].tolist())) < 2:
                oof[va_i] = int(np.bincount(y[tr_i]).argmax())
                continue
            clf_cv = _make_clf(algo)
            clf_cv, cv_cls = _fit_clf(clf_cv, X[tr_i], y[tr_i], sw[tr_i], groups=groups[tr_i])
            oof[va_i], _ = _predict_clf(clf_cv, cv_cls, X[va_i], groups=groups[va_i])
        cv_metrics = _metrics_3cls(y, oof)

    clf = _make_clf(algo)
    clf, fitted_classes = _fit_clf(clf, X, y, sw, groups=groups)

    imp_list = []
    raw_imp = None
    if hasattr(clf, "estimators_") and not hasattr(clf, "feature_importances_"):
        imps = [e.feature_importances_ for e in clf.estimators_ if hasattr(e, "feature_importances_")]
        if imps:
            raw_imp = np.mean(imps, axis=0)
    elif hasattr(clf, "feature_importances_"):
        raw_imp = clf.feature_importances_
    elif hasattr(clf, "named_steps") and "logisticregression" in clf.named_steps:
        raw_imp = np.abs(clf.named_steps["logisticregression"].coef_).mean(axis=0)
    elif hasattr(clf, "named_steps") and "gaussiannb" in clf.named_steps:
        nb = clf.named_steps["gaussiannb"]
        if hasattr(nb, "theta_") and nb.theta_.shape[0] >= 2:
            raw_imp = np.std(nb.theta_, axis=0)
    if raw_imp is not None:
        s_imp = float(np.sum(raw_imp)) or 1.0
        for (k, lbl), v in zip(FEATURE_NAMES, raw_imp):
            imp_list.append({"key": k, "label": lbl, "importance": round(float(v) / s_imp * 100, 1)})
        imp_list.sort(key=lambda x: x["importance"], reverse=True)

    mid = f"skin_{datetime.now(timezone.utc).strftime('%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}"
    _ensure_dir()
    with open(SUITE_DIR / f"{mid}.pkl", "wb") as f:
        pickle.dump({"clf": clf, "classes": fitted_classes, "feature_keys": [k for k, _ in FEATURE_NAMES]}, f)

    meta = {
        "id": mid,
        "name": name.strip() or f"纯项圈-{algo.upper()}-{label_source}",
        "input_mode": input_mode,
        "label_source": label_source,
        "quality_filter": quality_filter,
        "upstream_source": source,
        "algo": algo,
        "n_samples": len(train_rows),
        "n_dogs": n_dogs,
        "n_vet_samples": sum(1 for r in train_rows if r["vet_grade"]),
        "cv_method": f"按物理狗 {n_splits} 折 GroupKFold" if n_splits >= 2 else "样本狗数不足",
        "cv_metrics": cv_metrics,
        "feature_importances": imp_list,
        "note": note.strip(),
        "active": False,
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
    }
    ms = list_models()
    if not any(m.get("active") for m in ms):
        meta["active"] = True
    ms.insert(0, meta)
    _write_json(MODELS_META, ms)
    return meta


def _predict_with_gate(model_id: str, rows: list[dict], drop_pct: int = 0, noise_pct: int = 0, seed: int = 42) -> list[dict]:
    """Run PM rule or trained ML model with 3-tier anti-disconnect gate + optional BLE drop & scratch FP/FN stress."""
    rng = np.random.default_rng(seed)
    sim_rows = []
    for r in rows:
        if drop_pct <= 0 and noise_pct <= 0:
            sim_rows.append(r)
            continue
        keep = max(0.05, 1.0 - drop_pct / 100.0)
        wh = r["wear_hours"] * keep
        qt = quality_tier_of(wh)
        ev = float(rng.binomial(max(0, int(r["event_count"])), min(1.0, keep)))
        if noise_pct > 0:
            fn_keep = max(0.5, 1.0 - noise_pct / 100.0)
            ev = float(rng.binomial(max(0, int(round(ev))), fn_keep))
            fp_extra = float(rng.poisson(max(0.0, (noise_pct / 100.0) * max(ev, 2.0) * 0.5)))
            ev += fp_extra
        rate = ev / max(wh, 1.0) if wh > 0 else 0.0
        base_safe = max(r["green_base_rate"], 0.08)
        f = dict(r["features"])
        f["scratch_per_h"] = round(rate, 4)
        f["ema3_scratch_per_h"] = round(0.5 * rate + 0.5 * f.get("ema3_scratch_per_h", rate), 4)
        f["rel_count_ratio"] = round(min(rate / base_safe, 20.0), 3)
        f["wear_ratio"] = round(wh / 24.0, 4)
        nr = dict(r)
        nr["wear_hours"] = round(wh, 2)
        nr["quality_tier"] = qt
        nr["features"] = f
        sim_rows.append(nr)

    if model_id == "pm_rule":
        out = []
        for r in sim_rows:
            if r["quality_tier"] == "red":
                out.append({"status": "断联跳过", "tier": None, "proba": None})
                continue
            tier = r["proxy_tier"]
            if r["quality_tier"] == "yellow" and tier == "S0":
                out.append({"status": "数据不足", "tier": None, "proba": None})
            else:
                out.append({"status": "ok", "tier": tier, "proba": None})
        return out

    pkl_path = SUITE_DIR / f"{model_id}.pkl"
    if not pkl_path.exists():
        return [{"status": "模型文件缺失", "tier": None, "proba": None} for _ in sim_rows]
    with open(pkl_path, "rb") as f:
        bundle = pickle.load(f)
    clf = bundle["clf"]
    classes = [int(c) for c in bundle["classes"]]
    fkeys = bundle.get("feature_keys") or [k for k, _ in FEATURE_NAMES]
    X = _feat_matrix(sim_rows, fkeys)
    g_arr = np.array([r["dog_name"] for r in sim_rows])
    preds, probas = _predict_clf(clf, classes, X, groups=g_arr)

    out = []
    for idx, r in enumerate(sim_rows):
        if r["quality_tier"] == "red":
            out.append({"status": "断联跳过", "tier": None, "proba": None})
            continue
        p_cls = int(preds[idx])
        tier = IDX_TIER.get(p_cls, "S0")
        p_vec = [0.0, 0.0, 0.0]
        if probas is not None:
            for ci, c_val in enumerate(classes):
                if 0 <= c_val < 3 and ci < probas.shape[1]:
                    p_vec[c_val] = round(float(probas[idx][ci]), 3)
        if r["quality_tier"] == "yellow" and tier == "S0":
            out.append({"status": "数据不足", "tier": None, "proba": p_vec})
        else:
            out.append({"status": "ok", "tier": tier, "proba": p_vec})
    return out


def _apply_anti_jitter(rows_chrono: list[dict], preds: list[dict]) -> list[dict]:
    """轻量级单日防抖平滑：
    1) 孤立单日尖峰（前一天S0、后一天S0，仅当天跳到S2）降档到 S1，过滤上游抓挠偶发误报；
    2) 孤立单日掉坑（前一天S2、后一天S2，仅当天掉到S0）桥接到 S1，过滤上游漏报/半断联。"""
    out = [dict(p) for p in preds]
    n = len(out)
    for i in range(1, n - 1):
        if rows_chrono[i]["dog_name"] != rows_chrono[i - 1]["dog_name"]:
            continue
        if rows_chrono[i]["dog_name"] != rows_chrono[i + 1]["dog_name"]:
            continue
        t_prev, t_cur, t_next = preds[i - 1]["tier"], preds[i]["tier"], preds[i + 1]["tier"]
        if t_prev == "S0" and t_next == "S0" and t_cur == "S2":
            out[i]["tier"] = "S1"
        elif t_prev == "S2" and t_next == "S2" and t_cur == "S0":
            out[i]["tier"] = "S1"
    return out


async def evaluate_models(
    db: AsyncSession,
    model_ids: list[str],
    source: str = "ai",
    test_set_id: str | None = None,
    disconnect_drop_pct: int = 0,
    upstream_noise_pct: int = 0,
    anti_jitter: bool = True,
) -> dict:
    """无真值影子回放 + 抗断联/抗上游噪声双压测 + 防单日抖动平滑 + 兽医/人工真值评测。"""
    pool = await build_pool(db, source=source)
    rows = pool["rows"]

    tset = None
    if test_set_id:
        tset = next((s for s in list_test_sets() if s["id"] == test_set_id), None)
        if tset:
            allow = set(tset.get("dog_imus") or [])
            rows = [r for r in rows if (r["dog_name"] in allow or r["imu"] in allow)]

    rows_chrono = sorted(rows, key=lambda x: (x["dog_name"], x["date"]))
    all_models_meta = {m["id"]: m for m in list_models()}

    eval_ids = ["pm_rule"] + [mid for mid in model_ids if mid != "pm_rule"]
    preds_clean = {mid: _predict_with_gate(mid, rows_chrono, 0, 0) for mid in eval_ids}
    preds_drop = (
        {mid: _predict_with_gate(mid, rows_chrono, disconnect_drop_pct, upstream_noise_pct) for mid in eval_ids}
        if (disconnect_drop_pct > 0 or upstream_noise_pct > 0)
        else {}
    )
    if anti_jitter:
        for mid in eval_ids:
            if mid != "pm_rule":
                preds_clean[mid] = _apply_anti_jitter(rows_chrono, preds_clean[mid])
                if mid in preds_drop:
                    preds_drop[mid] = _apply_anti_jitter(rows_chrono, preds_drop[mid])

    pm_preds = preds_clean["pm_rule"]
    is_healthy = bool(tset and tset.get("is_healthy_control"))

    model_reports = []
    for mid in eval_ids:
        ps = preds_clean[mid]
        n_skip = sum(1 for p in ps if p["status"] == "断联跳过")
        n_insuf = sum(1 for p in ps if p["status"] == "数据不足")
        valid = [p for p in ps if p["tier"] is not None]
        n_valid = len(valid)
        n_alert = sum(1 for p in valid if p["tier"] in ("S1", "S2"))
        n_s2 = sum(1 for p in valid if p["tier"] == "S2")

        # Day-to-day jitter per physical dog
        flips = 0
        pairs = 0
        for i in range(1, len(rows_chrono)):
            if rows_chrono[i]["dog_name"] == rows_chrono[i - 1]["dog_name"]:
                t1, t2 = ps[i - 1]["tier"], ps[i]["tier"]
                if t1 is not None and t2 is not None:
                    pairs += 1
                    if t1 != t2:
                        flips += 1

        agree_n = agree_tot = 0
        for i in range(len(rows_chrono)):
            if ps[i]["tier"] is not None and pm_preds[i]["tier"] is not None:
                agree_tot += 1
                if ps[i]["tier"] == pm_preds[i]["tier"]:
                    agree_n += 1

        dc_cons = None
        if disconnect_drop_pct > 0 or upstream_noise_pct > 0:
            dp = preds_drop[mid]
            c_ok = c_tot = 0
            for i in range(len(rows_chrono)):
                if ps[i]["tier"] is not None and dp[i]["tier"] is not None:
                    c_tot += 1
                    if ps[i]["tier"] == dp[i]["tier"]:
                        c_ok += 1
            dc_cons = round(c_ok / c_tot * 100, 1) if c_tot > 0 else None

        # Vet GT (preferred) or Human-verified GT (fallback when vet=0 so user sees real anti-FP/FN gain!)
        gt_y, gt_p = [], []
        gt_label_type = "vet"
        for i, r in enumerate(rows_chrono):
            if r["vet_grade"] in TIER_MAP and ps[i]["tier"] in TIER_MAP:
                gt_y.append(TIER_MAP[r["vet_grade"]])
                gt_p.append(TIER_MAP[ps[i]["tier"]])
        if not gt_y and source != "human":
            gt_label_type = "human"
            for i, r in enumerate(rows_chrono):
                if r.get("human_tier") in TIER_MAP and ps[i]["tier"] in TIER_MAP:
                    gt_y.append(TIER_MAP[r["human_tier"]])
                    gt_p.append(TIER_MAP[ps[i]["tier"]])
        gt_metrics = _metrics_3cls(np.array(gt_y), np.array(gt_p)) if gt_y else None
        if gt_metrics:
            gt_metrics["label_type"] = gt_label_type

        meta = all_models_meta.get(mid)
        model_reports.append({
            "model_id": mid,
            "name": "PM 规则版 (基线)" if mid == "pm_rule" else (meta["name"] if meta else mid),
            "algo": "rule" if mid == "pm_rule" else (meta.get("algo") if meta else ""),
            "note": "PM 规则版 C 档映射（无问答）" if mid == "pm_rule" else (meta.get("note", "") if meta else ""),
            "n_total": len(rows_chrono),
            "n_valid": n_valid,
            "n_skipped_disconnect": n_skip,
            "n_insufficient_data": n_insuf,
            "alert_rate_pct": round(n_alert / n_valid * 100, 1) if n_valid else 0.0,
            "s2_rate_pct": round(n_s2 / n_valid * 100, 1) if n_valid else 0.0,
            "jitter_rate_pct": round(flips / pairs * 100, 1) if pairs else 0.0,
            "pm_agree_pct": round(agree_n / agree_tot * 100, 1) if agree_tot else 100.0,
            "healthy_fp_days": n_alert if is_healthy else None,
            "disconnect_consistency_pct": dc_cons,
            "gt_metrics": gt_metrics,
        })

    disagreements = []
    cmp_id = next((m for m in eval_ids if m != "pm_rule"), None)
    if cmp_id:
        cp = preds_clean[cmp_id]
        for i, r in enumerate(rows_chrono):
            pt, mt = pm_preds[i]["tier"], cp[i]["tier"]
            if pt is not None and mt is not None and pt != mt:
                disagreements.append({
                    "date": r["date"],
                    "imu": r["dog_name"],
                    "dog_name": r["dog_name"],
                    "wear_hours": r["wear_hours"],
                    "missing_hours": r["missing_hours"],
                    "quality_tier": r["quality_tier"],
                    "event_count": r["event_count"],
            "rest_interrupted_count": int(r.get("rest_interrupted_count") or 0),
                    "scratch_per_h": r["features"]["scratch_per_h"],
                    "rel_count_ratio": r["features"]["rel_count_ratio"],
                    "pm_tier": pt,
                    "ml_tier": mt,
                    "ml_proba": cp[i]["proba"],
                    "vet_grade": r["vet_grade"] or r.get("human_tier"),
                })
        disagreements.sort(key=lambda x: (x["date"], x["dog_name"]), reverse=True)

    timelines: dict[str, dict] = {}
    for i, r in enumerate(rows_chrono):
        dname = r["dog_name"]
        if dname not in timelines:
            timelines[dname] = {"imu": dname, "dog_name": dname, "days": []}
        timelines[dname]["days"].append({
            "date": r["date"],
            "wear_hours": r["wear_hours"],
            "missing_hours": r["missing_hours"],
            "quality_tier": r["quality_tier"],
            "event_count": r["event_count"],
            "scratch_dur_sec": round(float(r["features"].get("dur_sec_per_h", 0.0)) * float(r["wear_hours"] or 0.0), 1),
            "scratch_per_h": r["features"]["scratch_per_h"],
            "rel_count_ratio": r["features"]["rel_count_ratio"],
            "vet_grade": r["vet_grade"] or r.get("human_tier"),
            "preds": {mid: preds_clean[mid][i]["tier"] or preds_clean[mid][i]["status"] for mid in eval_ids},
        })

    return {
        "test_set": tset,
        "source": source,
        "disconnect_drop_pct": disconnect_drop_pct,
        "upstream_noise_pct": upstream_noise_pct,
        "n_rows": len(rows_chrono),
        "n_dogs": len(timelines),
        "reports": model_reports,
        "disagreements": disagreements[:100],
        "timelines": sorted(timelines.values(), key=lambda x: len(x["days"]), reverse=True),
    }


_PLAIN_FEAT_META: dict[str, tuple[str, float, float]] = {
    # key: (plain_label, ref_center, ref_scale)
    "scratch_per_h": ("抓挠频率", 0.6, 0.8),
    "ema3_scratch_per_h": ("近3天均频", 0.6, 0.7),
    "dur_sec_per_h": ("抓挠总时长", 6.0, 10.0),
    "avg_dur_sec": ("单次抓挠时长", 5.0, 3.0),
    "max_dur_sec": ("最长单次抓挠", 10.0, 8.0),
    "cluster_per_h": ("成簇连抓", 0.15, 0.25),
    "burst_ratio": ("连抓占比", 0.2, 0.25),
    "night_ratio": ("夜间占比", 0.3, 0.25),
    "zn_rate": ("夜间频率", 0.4, 0.6),
    "rel_count_ratio": ("较自身基线", 1.1, 0.8),
    "persistence_bridged": ("连抓天数", 1.0, 2.0),
    "wear_ratio": ("佩戴覆盖", 0.8, 0.2),
    "rel_pop_ratio": ("较健康群体", 1.0, 1.2),
    "sec_per_day": ("每日总时长", 100.0, 100.0),
    "deep_night_rate": ("凌晨深睡抓挠", 0.3, 0.5),
    "rest_interrupted_rate": ("静息态打断", 0.25, 0.4),
}


def _fmt_feat_val(k: str, v: float) -> str:
    if k in ("scratch_per_h", "ema3_scratch_per_h", "cluster_per_h", "zn_rate"):
        return f"{v:.1f}/h"
    if k == "dur_sec_per_h":
        return f"{v:.0f}秒/h"
    if k == "sec_per_day":
        return f"{v:.0f}秒/天"
    if k in ("avg_dur_sec", "max_dur_sec"):
        return f"{v:.1f}秒"
    if k in ("burst_ratio", "night_ratio", "wear_ratio"):
        return f"{int(round(v * 100))}%"
    if k in ("rel_count_ratio", "rel_pop_ratio"):
        return f"{v:.1f}倍"
    if k == "persistence_bridged":
        return f"{int(round(v))}天"
    return f"{v:.2f}"


def _build_feature_contribs(r: dict, bundle: dict | None, model_meta: dict | None) -> list[dict]:
    """计算该条狗×天记录中，各特征维度对模型判断结果的影响度（含方向：推高异常 vs 拉低异常）。"""
    f = r["features"]
    fkeys = (bundle.get("feature_keys") if bundle else None) or [k for k, _ in FEATURE_NAMES]
    scores: list[tuple[str, float, float]] = []  # (key, signed_score, raw_val)

    clf = bundle.get("clf") if bundle else None
    if clf is not None and hasattr(clf, "beta_") and hasattr(clf, "mean_") and hasattr(clf, "std_") and clf.beta_ is not None:
        x_vec = np.array([float(f.get(k, 0.0)) for k in fkeys], dtype=np.float64)
        z = (x_vec - clf.mean_) / np.where(clf.std_ == 0, 1.0, clf.std_)
        contrib = z * clf.beta_
        for idx, k in enumerate(fkeys):
            scores.append((k, float(contrib[idx]), float(x_vec[idx])))
    else:
        imp_map: dict[str, float] = {}
        if model_meta and model_meta.get("feature_importances"):
            for item in model_meta["feature_importances"]:
                imp_map[item["key"]] = float(item.get("importance") or 0.0)
        for k in fkeys:
            val = float(f.get(k, 0.0))
            _, center, scale = _PLAIN_FEAT_META.get(k, (k, 0.0, 1.0))
            z = float(np.clip((val - center) / max(scale, 1e-6), -3.0, 3.0))
            w = max(imp_map.get(k, 5.0), 1.0) / 100.0
            scores.append((k, z * w, val))

    # Sort by absolute impact descending
    scores.sort(key=lambda x: abs(x[1]), reverse=True)
    tot_abs = sum(abs(s[1]) for s in scores[:6]) or 1.0
    out = []
    for k, sc, raw_v in scores[:5]:
        if abs(sc) < 1e-4:
            continue
        lbl = _PLAIN_FEAT_META.get(k, (k, 0.0, 1.0))[0]
        pct = max(5, min(100, int(round(abs(sc) / tot_abs * 100))))
        out.append({
            "key": k,
            "label": lbl,
            "value_str": _fmt_feat_val(k, raw_v),
            "direction": "up" if sc > 0 else "down",
            "pct": pct,
        })
    return out


def _build_day_reasons(
    r: dict,
    pred_label: str,
    raw_label: str,
    model_meta: dict | None,
    bundle: dict | None,
) -> tuple[str, list[str]]:
    """为每一只狗每一天的评估结果生成简短直白的大白话原因。"""
    f = r["features"]
    wh = float(r["wear_hours"])
    ev = int(r["event_count"])
    rate = float(f.get("scratch_per_h", 0.0))
    ema3 = float(f.get("ema3_scratch_per_h", rate))
    dur_h = float(f.get("dur_sec_per_h", 0.0))
    avg_dur = float(f.get("avg_dur_sec", 0.0))
    cl_h = float(f.get("cluster_per_h", 0.0))
    rel = float(f.get("rel_count_ratio", 0.0))
    pers = int(round(float(f.get("persistence_bridged", 0.0))))
    night = float(f.get("night_ratio", 0.0))

    if pred_label == "断联跳过":
        msg = f"佩戴仅 {wh:.1f}h（<4h 断联阈值），跳过评估"
        return msg, [msg]
    if pred_label == "数据不足":
        msg = f"佩戴 {wh:.1f}h（需 ≥16h 才算完整数据），当前抓挠 {ev}次 未达预警线，暂标数据不足"
        return msg, [msg]

    reasons: list[str] = []
    is_alert = pred_label in ("S1", "S2")

    # 个体历史倾向（仅在明显偏高时用大白话提示）
    dog_high = False
    if bundle and bundle.get("clf") is not None:
        clf = bundle["clf"]
        dog_a = float((getattr(clf, "dog_alpha_", {}) or {}).get(r["dog_name"], 0.0)) * 0.5
        if dog_a >= 0.35:
            dog_high = True

    if is_alert:
        if rel >= 1.6 and ev >= 8:
            reasons.append(f"抓挠明显变多：{ev}次（比平时高 {rel:.1f}倍）")
        elif rate >= 1.5:
            reasons.append(f"抓挠频繁：{ev}次（约 {rate:.1f}次/小时）")
        else:
            reasons.append(f"抓挠 {ev}次（近3天均 {ema3:.1f}次/小时）")

        if cl_h >= 0.35:
            reasons.append("一阵一阵连着抓")
        if dur_h >= 18.0 or avg_dur >= 8.0:
            reasons.append(f"单次抓得久（平均 {avg_dur:.1f}秒）" if avg_dur >= 5.0 else "抓挠总时长偏高")
        if night >= 0.45 and ev >= 5:
            reasons.append(f"夜里抓得多（占 {int(round(night * 100))}%）")
        if pers >= 2:
            reasons.append(f"已连续 {pers} 天偏多")
        if dog_high and len(reasons) < 3:
            reasons.append("这只狗平时就爱抓")
    else:
        if ev == 0:
            reasons.append("全天几乎没抓，皮肤正常")
        elif rel > 0 and rel <= 1.25:
            reasons.append(f"抓挠少（{ev}次，和平时差不多），正常")
        else:
            reasons.append(f"抓挠偏少（{ev}次，{rate:.1f}次/小时），整体正常")
        if night >= 0.55 and ev >= 5:
            reasons.append(f"少量集中在夜里（{int(round(night * 100))}%）")

    if raw_label and raw_label != pred_label:
        reasons.append(f"防单日抖动：保持 {pred_label}")

    if int(r.get("dog_green_idx") or 99) <= 2 and is_alert:
        reasons.append("前2天新项圈适应期，建议继续观察")

    summary = "，".join(reasons[:3])
    return summary, reasons


async def get_daily_results(
    db: AsyncSession,
    source: str = "ai",
    model_id: str | None = None,
    anti_jitter: bool = True,
) -> dict:
    """直接返回每只狗每一天的模型推理评估结果与可解释原因（打开即看，无需先点评测）。"""
    _dk = (str(source), str(model_id or ""), bool(anti_jitter))
    _dhit = _DAILY_CACHE.get(_dk)
    if _dhit and (_time.monotonic() - _dhit[0]) < _CACHE_TTL_S:
        return _dhit[1]
    ms = list_models()
    chosen = None
    if model_id:
        chosen = next((m for m in ms if m["id"] == model_id), None)
    if not chosen and ms:
        chosen = next((m for m in ms if m.get("active")), ms[0])

    mid = chosen["id"] if chosen else "pm_rule"
    pool = await build_pool(db, source=source)
    rows_chrono = sorted(pool["rows"], key=lambda x: (x["dog_name"], x["date"]))

    pm_preds = _predict_with_gate("pm_rule", rows_chrono, 0, 0)
    ml_raw = _predict_with_gate(mid, rows_chrono, 0, 0) if mid != "pm_rule" else pm_preds
    ml_preds = _apply_anti_jitter(rows_chrono, ml_raw) if (anti_jitter and mid != "pm_rule") else ml_raw

    bundle = None
    if mid != "pm_rule":
        pkl_path = SUITE_DIR / f"{mid}.pkl"
        if pkl_path.exists():
            try:
                with open(pkl_path, "rb") as f:
                    bundle = pickle.load(f)
            except Exception:
                bundle = None

    from app.services.mxacc_service import load_mxacc_cache
    mxacc_cache = load_mxacc_cache()
    daily_rows = []
    tier_counts = {"S0": 0, "S1": 0, "S2": 0, "数据不足": 0, "断联跳过": 0}
    for i, r in enumerate(rows_chrono):
        mp = ml_preds[i]
        mr = ml_raw[i]
        pp = pm_preds[i]
        pred_label = mp["tier"] or mp["status"]
        raw_label = mr["tier"] or mr["status"]
        if pred_label in tier_counts:
            tier_counts[pred_label] += 1
        reason_summary, reasons = _build_day_reasons(r, pred_label, raw_label, chosen, bundle)
        top_features = _build_feature_contribs(r, bundle, chosen) if pred_label not in ("断联跳过", "数据不足") else []
        daily_rows.append({
            "key": r["key"],
            "date": r["date"],
            "dog_name": r["dog_name"],
            "imu": r["imu"],
            "dog_size": r.get("dog_size", "未填"),
            "dog_breed": r.get("dog_breed", ""),
            "dog_site": r.get("dog_site", "未知场地"),
            "intake_skin_level": r.get("intake_skin_level", "未填"),
            "intake_skin_note": r.get("intake_skin_note", ""),
            "wear_hours": r["wear_hours"],
            "missing_hours": r["missing_hours"],
            "quality_tier": r["quality_tier"],
            "event_count": r["event_count"],
            "scratch_dur_sec": round(float(r["features"].get("dur_sec_per_h", 0.0)) * float(r["wear_hours"] or 0.0), 1),
            "scratch_per_h": r["features"]["scratch_per_h"],
            "ema3_scratch_per_h": r["features"]["ema3_scratch_per_h"],
            "rel_count_ratio": r["features"]["rel_count_ratio"],
            "pm_tier": pp["tier"] or pp["status"],
            "ml_tier": pred_label,
            "ml_proba": mp["proba"],
            "reason_summary": reason_summary,
            "reasons": reasons,
            "top_features": top_features,
            "lifecycle_stage": r.get("lifecycle_stage", ""),
            "valid_days_30d": r.get("valid_days_30d", 0),
            "vet_grade": r["vet_grade"],
            "human_tier": r.get("human_tier"),
            "m2_acc": (mxacc_cache.get(f"{r['dog_name']}|{r['date']}") or {}).get("m2_acc"),
            "m30_acc": (mxacc_cache.get(f"{r['dog_name']}|{r['date']}") or {}).get("m30_acc"),
            "m60_acc": (mxacc_cache.get(f"{r['dog_name']}|{r['date']}") or {}).get("m60_acc"),
        })

    daily_rows.sort(key=lambda x: (x["date"], x["dog_name"]), reverse=True)
    dogs = sorted({r["dog_name"] for r in daily_rows})
    _res_daily = {
        "source": source,
        "model": chosen,
        "anti_jitter": anti_jitter,
        "total_rows": len(daily_rows),
        "n_dogs": len(dogs),
        "dogs": dogs,
        "tier_counts": tier_counts,
        "rows": daily_rows,
    }
    _DAILY_CACHE[_dk] = (_time.monotonic(), _res_daily)
    return _res_daily


async def get_day_scratches(
    db: AsyncSession,
    dog_name: str,
    stat_date: str,
    source: str | None = None,
) -> dict:
    """查询某只狗某一天的具体抓挠片段与关联视频/标注任务。
    同时返回标注库历史片段（db_segments）以及当前选中行为模型快照对应的推理片段（model_segments，与当日统计次数 1:1 对齐）。"""
    import datetime as _dt
    from app.models.annotation import AnnotationLabelItem, AnnotationRecord
    from app.models.label import LabelDefinition
    from app.models.media_file import MediaFile
    from app.models.sample import Sample
    from app.models.task import Task
    from app.services import edge_client, label_tree
    from app.services.dog_name_service import imu_dog_map
    from app.services.skin_snapshot_service import list_snapshots

    dog_map = await imu_dog_map()
    d_obj = _dt.date.fromisoformat(stat_date)
    day_start_hour = 0
    if source and str(source).startswith("snap:"):
        sid_q = str(source).split(":", 1)[1]
        for sn in list_snapshots():
            if sn.get("id") == sid_q:
                day_start_hour = int(sn.get("day_start_hour") or 0)
                break

    date_filter = (
        Sample.session_date.in_([d_obj, d_obj + _dt.timedelta(days=1)])
        if day_start_hour > 0
        else (Sample.session_date == d_obj)
    )
    # LEFT JOIN Task so samples without labeling tasks (e.g. studio yingpeng videos) are still included!
    sample_rows = (
        await db.execute(
            select(
                Sample.id,
                Sample.sample_code,
                Sample.video_duration_sec,
                Sample.video_cam1_path,
                Sample.imu_csv_path,
                Sample.ai_label_path,
                Task.id,
                Task.status,
                Sample.session_date,
            )
            .outerjoin(Task, Task.sample_id == Sample.id)
            .where(date_filter)
            .order_by(Sample.session_date, Sample.sample_code, Task.id.desc())
        )
    ).all()

    imu_re = re.compile(r"_imu(\d+)$", re.IGNORECASE)
    time_re = re.compile(r"_(\d{8})_(\d{2})(\d{2})(\d{2})")

    # Keep 1 entry per sample_id, while tracking all associated task_ids so we pick the best annotated task
    matched: list[dict] = []
    by_sid: dict[int, dict] = {}
    all_tids_by_sid: dict[int, list[int]] = {}
    cam1_paths: set[str] = set()
    for sid, code, vdur, vcam1, imu_csv, ai_path, tid, status, s_date in sample_rows:
        sid_i = int(sid)
        if sid_i in by_sid:
            if tid is not None:
                all_tids_by_sid[sid_i].append(int(tid))
            continue
        m = imu_re.search(str(code or ""))
        if not m:
            continue
        tm = time_re.search(str(code or ""))
        if day_start_hour > 0 and tm:
            hh = int(tm.group(2))
            if s_date == d_obj and hh < day_start_hour:
                continue
            if s_date > d_obj and hh >= day_start_hour:
                continue
        imu = f"IMU{m.group(1)}"
        dname = canonical_dog_name(imu, dog_map, date_str=stat_date)
        if dname != dog_name:
            continue
        if vcam1:
            cam1_paths.add(str(vcam1))
        time_str = f"{tm.group(2)}:{tm.group(3)}:{tm.group(4)}" if tm else ""
        if day_start_hour > 0 and s_date > d_obj and time_str:
            time_str = f"次日 {time_str}"
        base_dt = None
        if tm:
            try:
                base_dt = _dt.datetime.strptime(f"{tm.group(1)}_{tm.group(2)}{tm.group(3)}{tm.group(4)}", "%Y%m%d_%H%M%S")
            except Exception:
                base_dt = None
        item = {
            "sample_id": sid_i,
            "task_id": int(tid) if tid is not None else None,
            "status": str(status.value if hasattr(status, "value") else status) if status is not None else "未建任务",
            "sample_code": str(code),
            "imu": imu,
            "time_str": time_str,
            "video_duration_sec": float(vdur or 0.0),
            "has_video": bool(vcam1),
            "video_cam1_path": str(vcam1) if vcam1 else None,
            "imu_csv_path": str(imu_csv) if imu_csv else None,
            "base_dt": base_dt,
            "video_file_id": None,
            "ai_label_path": str(ai_path) if ai_path else None,
            "scratch_count": 0,
            "confirmed_count": 0,
            "segments": [],
            "db_segments": [],
            "model_segments": [],
        }
        by_sid[sid_i] = item
        all_tids_by_sid[sid_i] = [int(tid)] if tid is not None else []
        matched.append(item)

    if not matched:
        return {
            "dog_name": dog_name,
            "date": stat_date,
            "source": source or "",
            "model_spec": "",
            "model_label": "",
            "total_tasks": 0,
            "total_segments": 0,
            "total_model_segments": 0,
            "total_db_segments": 0,
            "tasks": [],
        }

    # Resolve MediaFile IDs for direct <video> playback when task_id is None
    if cam1_paths:
        mf_rows = (
            await db.execute(
                select(MediaFile.relative_path, MediaFile.id).where(MediaFile.relative_path.in_(list(cam1_paths)))
            )
        ).all()
        mf_map = {str(p): int(mid) for p, mid in mf_rows}
        for item in matched:
            if item["video_cam1_path"] in mf_map:
                item["video_file_id"] = mf_map[item["video_cam1_path"]]

    scratch_label_ids = await label_tree.expand_ids(
        db,
        set(
            (
                await db.execute(
                    select(LabelDefinition.id).where(
                        (LabelDefinition.display_name == "抓挠") | (LabelDefinition.code == "抓挠")
                    )
                )
            ).scalars().all()
        ),
    )

    all_tids = [t for ts in all_tids_by_sid.values() for t in ts]
    if scratch_label_ids and all_tids:
        rec_rows = (
            await db.execute(
                select(AnnotationRecord.id, AnnotationRecord.task_id)
                .where(AnnotationRecord.task_id.in_(all_tids))
                .order_by(AnnotationRecord.round_no.desc(), AnnotationRecord.id.desc())
            )
        ).all()
        latest_rec_by_tid: dict[int, int] = {}
        for rid, tid in rec_rows:
            if int(tid) not in latest_rec_by_tid:
                latest_rec_by_tid[int(tid)] = int(rid)

        rec_ids = list(latest_rec_by_tid.values())
        segs_by_tid: dict[int, list[dict]] = {}
        if rec_ids:
            seg_rows = (
                await db.execute(
                    select(
                        AnnotationRecord.task_id,
                        AnnotationLabelItem.start_time_ms,
                        AnnotationLabelItem.end_time_ms,
                        AnnotationLabelItem.source_type,
                        AnnotationLabelItem.ai_confidence,
                        AnnotationLabelItem.ai_confirmed,
                        AnnotationLabelItem.uncertain,
                    )
                    .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
                    .where(
                        AnnotationLabelItem.annotation_record_id.in_(rec_ids),
                        AnnotationLabelItem.label_id.in_(scratch_label_ids),
                    )
                    .order_by(AnnotationLabelItem.start_time_ms)
                )
            ).all()

            for tid, s_ms, e_ms, src_t, conf, confirmed, uncertain in seg_rows:
                s_sec = round(float(s_ms) / 1000.0, 1)
                e_sec = round(float(e_ms) / 1000.0, 1)
                dur = round(max(0.0, e_sec - s_sec), 1)
                src_str = str(src_t.value if hasattr(src_t, "value") else src_t)
                segs_by_tid.setdefault(int(tid), []).append({
                    "start_sec": s_sec,
                    "end_sec": e_sec,
                    "duration_sec": dur,
                    "source_type": src_str,
                    "confidence": round(float(conf), 2) if conf is not None else None,
                    "ai_confirmed": bool(confirmed),
                    "uncertain": bool(uncertain),
                })

        # For each sample, pick the task that has the most scratch segments (falling back to latest task_id)
        for sid_i, item in by_sid.items():
            tids = all_tids_by_sid.get(sid_i) or []
            if not tids:
                continue
            best_tid = max(tids, key=lambda t: (len(segs_by_tid.get(t, [])), t))
            item["task_id"] = best_tid
            db_segs = segs_by_tid.get(best_tid, [])
            item["db_segments"] = db_segs
            item["confirmed_count"] = sum(
                1 for s in db_segs if s["ai_confirmed"] or str(s["source_type"]).upper() == "HUMAN"
            )

    # If a behavior snapshot source is selected (snap:<id>), fetch exact model segments (cached on disk per day)
    model_spec = ""
    model_label = ""
    if source and str(source).startswith("snap:"):
        sid_snap = str(source)[5:]
        for sn in list_snapshots():
            if sn.get("id") == sid_snap:
                model_spec = str(sn.get("behavior_spec") or "")
                model_label = str(sn.get("name") or model_spec)
                break

    if model_spec:
        cache_dir = SUITE_DIR / "day_seg_cache"
        cache_dir.mkdir(parents=True, exist_ok=True)
        safe_spec = re.sub(r"[^A-Za-z0-9_.-]+", "_", model_spec)
        safe_dog = re.sub(r"[^A-Za-z0-9_\u4e00-\u9fff-]+", "_", dog_name)
        cache_file = cache_dir / f"{safe_spec}__{safe_dog}__{stat_date}.json"
        cached_map: dict[str, list[dict]] | None = None
        if cache_file.exists():
            try:
                cached_map = json.loads(cache_file.read_text(encoding="utf-8"))
            except Exception:
                cached_map = None

        if cached_map is None:
            def _parse_ts_local(v: Any) -> _dt.datetime | None:
                if not v:
                    return None
                s = str(v).strip().replace("T", " ")
                for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
                    try:
                        return _dt.datetime.strptime(s, fmt)
                    except Exception:
                        pass
                return None

            items_to_run = [
                {"sample_id": it["sample_id"], "path": it["imu_csv_path"]}
                for it in matched
                if it.get("imu_csv_path")
            ]
            cached_map = {}
            if items_to_run:
                try:
                    res_list = await edge_client.dispatch_batch(items_to_run, model_spec)
                    for r in res_list:
                        if not r.get("ok") or not r.get("result"):
                            continue
                        sid_k = int(r.get("sample_id"))
                        it = by_sid.get(sid_k)
                        if not it:
                            continue
                        res = r["result"]
                        wins = res.get("windows") or []
                        t0 = _parse_ts_local(wins[0].get("ts")) if wins else None
                        if t0 is None:
                            t0 = it.get("base_dt")
                        segs_out: list[dict] = []
                        for seg in (res.get("segments") or {}).get("抓挠") or []:
                            a = _parse_ts_local(seg.get("start_ts"))
                            b = _parse_ts_local(seg.get("end_ts"))
                            if not (a and b and b > a):
                                continue
                            dur = round((b - a).total_seconds(), 1)
                            s_sec = round(max(0.0, (a - t0).total_seconds()), 1) if t0 else 0.0
                            e_sec = round(s_sec + dur, 1)
                            conf_v = seg.get("confidence", seg.get("conf"))
                            segs_out.append({
                                "start_sec": s_sec,
                                "end_sec": e_sec,
                                "duration_sec": dur,
                                "source_type": "MODEL",
                                "confidence": round(float(conf_v), 2) if conf_v is not None else None,
                                "ai_confirmed": False,
                                "uncertain": False,
                            })
                        cached_map[str(sid_k)] = segs_out
                    cache_file.write_text(json.dumps(cached_map, ensure_ascii=False), encoding="utf-8")
                except Exception:
                    cached_map = {}

        for it in matched:
            it["model_segments"] = cached_map.get(str(it["sample_id"]), [])

    # Default segments to model_segments when model_spec is active, otherwise db_segments
    for x in matched:
        x["segments"] = x["model_segments"] if model_spec else x["db_segments"]
        x["scratch_count"] = len(x["segments"])
        x.pop("video_cam1_path", None)
        x.pop("imu_csv_path", None)
        x.pop("base_dt", None)
        x.pop("ai_label_path", None)

    matched.sort(key=lambda x: (0 if x["scratch_count"] > 0 else 1, x["sample_code"]))
    total_model = sum(len(x["model_segments"]) for x in matched)
    total_db = sum(len(x["db_segments"]) for x in matched)
    return {
        "dog_name": dog_name,
        "date": stat_date,
        "source": source or "",
        "model_spec": model_spec,
        "model_label": model_label,
        "total_tasks": len(matched),
        "total_segments": total_model if model_spec else total_db,
        "total_model_segments": total_model,
        "total_db_segments": total_db,
        "tasks": matched,
    }


async def get_day_hourly(db: AsyncSession, dog_name: str, stat_date: str) -> dict:
    """查询某只狗某一天 24 个小时（00~23时）和 4 个时段（凌晨/上午/下午/晚间）的抓挠次数、抓挠时长与佩戴时长。"""
    import datetime as _dt
    from sqlalchemy import text as _sql_text
    from app.services.dog_name_service import imu_dog_map

    dog_map = await imu_dog_map()
    d_obj = _dt.date.fromisoformat(stat_date)

    rows = (
        await db.execute(
            _sql_text("""
                SELECT s.id, s.sample_code, s.video_duration_sec,
                       r.id AS run_id, r.mode, r.label_counts, r.label_seconds, r.missing_seconds
                FROM samples s
                LEFT JOIN sample_inference_runs r ON r.sample_id = s.id
                WHERE s.session_date = :dt
                ORDER BY s.id, r.id DESC
            """),
            {"dt": d_obj},
        )
    ).mappings().all()

    imu_re = re.compile(r"_imu(\d+)$", re.IGNORECASE)
    time_re = re.compile(r"_(\d{8})_(\d{2})(\d{2})(\d{2})")

    # Pick 1 best inference run per sample_id (prefer train83 / latest)
    best_by_sid: dict[int, dict] = {}
    for r in rows:
        sid = int(r["id"])
        code = str(r["sample_code"] or "")
        m = imu_re.search(code)
        if not m:
            continue
        imu = f"IMU{m.group(1)}"
        if canonical_dog_name(imu, dog_map, date_str=stat_date) != dog_name:
            continue
        prev = best_by_sid.get(sid)
        mode_s = str(r["mode"] or "")
        is_83 = "train83" in mode_s
        if prev is None or (is_83 and "train83" not in str(prev.get("mode") or "")):
            best_by_sid[sid] = dict(r)

    hourly = [
        {
            "hour": h,
            "label": f"{h:02d}时",
            "scratch_count": 0,
            "scratch_dur_sec": 0.0,
            "wear_min": 0.0,
            "rest_min": 0.0,
            "active_min": 0.0,
            "notworn_min": 0.0,
            "n_samples": 0,
            "has_data": False,
        }
        for h in range(24)
    ]

    for sid, r in best_by_sid.items():
        code = str(r["sample_code"] or "")
        tm = time_re.search(code)
        if not tm:
            continue
        hr = int(tm.group(2))
        if not (0 <= hr < 24):
            continue
        b = hourly[hr]
        b["n_samples"] += 1
        b["has_data"] = True

        cnts = _loads(r.get("label_counts")) if isinstance(r.get("label_counts"), str) else (r.get("label_counts") or {})
        secs = _loads(r.get("label_seconds")) if isinstance(r.get("label_seconds"), str) else (r.get("label_seconds") or {})
        sc_cnt = 0
        sc_sec = 0.0
        rest_sec = 0.0
        act_sec = 0.0
        nw_sec = 0.0
        for k, v in cnts.items():
            if "抓挠" in str(k):
                sc_cnt += int(v or 0)
        for k, v in secs.items():
            fv = float(v or 0.0)
            ks = str(k)
            if "抓挠" in ks:
                sc_sec += fv
            elif "未佩戴" in ks:
                nw_sec += fv
            elif "静止" in ks or "休息" in ks or "睡" in ks:
                rest_sec += fv
            else:
                act_sec += fv

        wear_sec = sc_sec + rest_sec + act_sec
        if wear_sec <= 0 and nw_sec <= 0 and r.get("video_duration_sec"):
            # Fallback if no inference run yet
            wear_sec = max(0.0, float(r["video_duration_sec"] or 0.0) - float(r.get("missing_seconds") or 0.0))

        b["scratch_count"] += sc_cnt
        b["scratch_dur_sec"] += sc_sec
        b["wear_min"] += wear_sec / 60.0
        b["rest_min"] += rest_sec / 60.0
        b["active_min"] += act_sec / 60.0
        b["notworn_min"] += nw_sec / 60.0

    for b in hourly:
        b["scratch_dur_sec"] = round(b["scratch_dur_sec"], 1)
        b["wear_min"] = round(min(60.0, b["wear_min"]), 1)
        b["rest_min"] = round(min(60.0, b["rest_min"]), 1)
        b["active_min"] = round(min(60.0, b["active_min"]), 1)
        b["notworn_min"] = round(min(60.0, b["notworn_min"]), 1)

    period_defs = [
        ("dawn", "凌晨 00:00–06:00", range(0, 6)),
        ("morning", "上午 06:00–12:00", range(6, 12)),
        ("afternoon", "下午 12:00–18:00", range(12, 18)),
        ("evening", "晚间 18:00–24:00", range(18, 24)),
    ]
    total_sc = sum(b["scratch_count"] for b in hourly)
    total_dur = round(sum(b["scratch_dur_sec"] for b in hourly), 1)
    total_wear_h = round(sum(b["wear_min"] for b in hourly) / 60.0, 2)

    periods = []
    for pkey, plbl, hrs in period_defs:
        sub = [hourly[h] for h in hrs]
        sc = sum(x["scratch_count"] for x in sub)
        ds = round(sum(x["scratch_dur_sec"] for x in sub), 1)
        wh = round(sum(x["wear_min"] for x in sub) / 60.0, 2)
        periods.append({
            "key": pkey,
            "label": plbl,
            "scratch_count": sc,
            "scratch_dur_sec": ds,
            "wear_hours": wh,
            "rate": round(sc / wh, 2) if wh > 0.1 else 0.0,
            "share_pct": round(sc / total_sc * 100.0, 1) if total_sc > 0 else 0.0,
        })

    return {
        "dog_name": dog_name,
        "date": stat_date,
        "total_scratch_count": total_sc,
        "total_scratch_dur_sec": total_dur,
        "total_wear_hours": total_wear_h,
        "hourly": hourly,
        "periods": periods,
    }

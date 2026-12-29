"""日常护理 · 双引擎序列行为识别与样本缺口分析服务（v2 高速索引 + 双引擎消歧增强版）。"""

from __future__ import annotations

import bisect
import json
import math
import os
import re
import threading
import time
from datetime import datetime as _dt, timezone as _tz, timedelta as _td
from pathlib import Path
from typing import Any

from sqlalchemy import text as _sql_text

from app.core.config import settings
from app.db.session import SessionLocal
from app.services import app_delivery_service as svc

_TZ_CN = _tz(_td(hours=8))
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

CARE_REVIEWS_PATH = Path(settings.nas_root) / "_smart_label_meta" / "app_delivery_care_reviews.json"
_CARE_REVIEWS_LOCK = threading.Lock()
HUB_DIR = Path(settings.nas_root) / ".collector_hub"

CARE_CATALOG: list[dict[str, Any]] = [
    {
        "key": "bath",
        "name": "洗澡 / 药浴吹风",
        "short": "洗澡/药浴",
        "icon": "🛁",
        "color": "#00acc1",
        "tier": "high",
        "tier_label": "高可行 · 强序列特征",
        "cycle_days": 14,
        "target_samples": 30,
        "label_codes": ["CARE_GROOMING_bath"],
        "aux_codes": ["CARE_HEADSHAKE_body", "CARE_HEADSHAKE"],
        "care_db_categories": ["洗澡", "药浴"],
        "rule_formula": "[佩戴正常] → [日间非充电摘圈 18~110m 或 15~45m 戴圈高频洗护] → [重戴20m内抖毛/亢奋活跃]",
        "reminder_action": "自动记录本次洗浴并将下次 14 天洗澡提醒顺延重置（或弹轻卡片一键确认）",
        "collect_guide": "补采建议：记录 5~8 次真实洗澡/药浴（保留摘圈前 15m → 洗吹 → 重戴后 25m 抖毛疯跑全序列视频+IMU）",
    },
    {
        "key": "ear_clean",
        "name": "滴耳液 / 耳道清洁",
        "short": "滴耳/清耳",
        "icon": "👂",
        "color": "#ab47bc",
        "tier": "high",
        "tier_label": "高可行 · 甩头强脉冲",
        "cycle_days": 7,
        "target_samples": 40,
        "label_codes": ["CARE_GROOMING_ear_clean"],
        "aux_codes": ["CARE_HEADSHAKE_head", "CARE_SCRATCH_ear"],
        "care_db_categories": ["清耳"],
        "rule_formula": "[日间清醒态] → [45s~4.5m 偏头保定静止] → [紧接90s内连续 ≥2 次短促猛甩头/挠耳脉冲]",
        "reminder_action": "双效追问：“刚滴了洁耳液（顺延7天清耳提醒）还是耳朵痒（记入耳炎早期关注）？”",
        "collect_guide": "补采建议：影棚或家庭给狗滴洁耳液/擦耳 10~15 次（重点录保定擦耳 → 松手后连续猛甩头全过程）",
    },
    {
        "key": "eye_care",
        "name": "眼部护理 / 擦眼泪 / 滴眼药",
        "short": "眼部护理",
        "icon": "👁️",
        "color": "#7e57c2",
        "tier": "low",
        "tier_label": "弱序列 · 需档案先验",
        "cycle_days": 1,
        "target_samples": 40,
        "label_codes": ["CARE_GROOMING_eye_care"],
        "aux_codes": ["SOC_HUMAN_pet"],
        "care_db_categories": ["擦眼", "眼部护理", "滴眼药"],
        "rule_formula": "[清醒活动中] → [12~100s 托头短静止(≥85%)] → [松手后无甩头/无抓挠，直接恢复活动]（与滴耳液的区别：后序没有甩头脉冲）",
        "reminder_action": "档案标记『眼泪/分泌物需每天护理』的狗：当日检出即打卡，未检出晚间轻提醒；无档案的狗不扫（停顿太常见会误报）",
        "collect_guide": "补采建议：影棚 bibi（档案：眼泪·每天2次+）每天擦眼时记下时刻，2 周可得 20~30 段；同时录 10 段『只是停下来张望』作为负例",
    },
    {
        "key": "wipe_paws",
        "name": "遛后擦脚 / 湿巾擦身",
        "short": "擦脚/擦身",
        "icon": "🐾",
        "color": "#26a69a",
        "tier": "high",
        "tier_label": "高可行 · 遛后驻足序列",
        "cycle_days": 1,
        "target_samples": 40,
        "label_codes": ["CARE_GROOMING_wipe_paws"],
        "aux_codes": ["SOC_HUMAN_paws"],
        "care_db_categories": ["擦脚"],
        "rule_formula": "[连续外出活跃行走 ≥20m] → [进门 1.5~4m 原地驻足 + ≥2.2次/m 抬爪往复搓擦切换] → [转入室内静息]",
        "reminder_action": "静默记入今日遛后清洁打卡，并作为抓挠难负例抑制进门时湿巾搓擦误报",
        "collect_guide": "补采建议：影棚外出遛狗回屋门口用湿巾依次擦四爪+擦肚皮，采集 15~20 段（每段 1~3 分钟）",
    },
    {
        "key": "salon_trim",
        "name": "宠物店美容 / 剃毛修毛",
        "short": "美容/剃毛",
        "icon": "✂️",
        "color": "#ec407a",
        "tier": "medium_high",
        "tier_label": "中高可行 · 长摘+外出",
        "cycle_days": 30,
        "target_samples": 20,
        "label_codes": ["CARE_GROOMING_salon_trim"],
        "aux_codes": [],
        "care_db_categories": ["剃毛", "美容"],
        "rule_formula": "[前序持续外出活跃 ≥8m] → [日间非充电长时摘圈 110~270m] → [重戴返程]",
        "reminder_action": "询问“今天去做了美容修毛吗？”，确认后顺延 30 天美容提醒并自动重校准被毛阻尼基线",
        "collect_guide": "补采建议：员工带长毛/卷毛犬去美容店修毛前后完整佩戴记录 5~8 次（对比剃毛前后信号阻尼变化）",
    },
    {
        "key": "brush_coat",
        "name": "日常梳毛 / 顺毛打理",
        "short": "梳毛理毛",
        "icon": "🪮",
        "color": "#ffa726",
        "tier": "medium",
        "tier_label": "中可行 · 持续规律微振",
        "cycle_days": 3,
        "target_samples": 50,
        "label_codes": ["CARE_GROOMING_brush_coat"],
        "aux_codes": ["SOC_HUMAN_pet"],
        "care_db_categories": ["梳毛"],
        "rule_formula": "[日间清醒态] → [5~15m 静止为主(60%~86%)且高频均匀穿插 ≥10 段短促顺刮微振，无连挠]",
        "reminder_action": "柔性提示梳毛打卡（顺延 3 天梳毛提醒），重点将毛刷刮擦颈圈波形沉淀为防抓挠负例",
        "collect_guide": "补采建议：影棚对长毛/双层毛犬（博美/贵宾/金毛）用针梳全身梳毛 3~10 分钟，采集 15~25 段",
    },
    {
        "key": "nail_clip",
        "name": "剪指甲 / 修脚毛",
        "short": "剪指甲",
        "icon": "💅",
        "color": "#5c6bc0",
        "tier": "medium",
        "tier_label": "中可行 · 保定+缩爪",
        "cycle_days": 30,
        "target_samples": 30,
        "label_codes": ["CARE_GROOMING_nail_clip"],
        "aux_codes": ["ACT_STRUGGLE"],
        "care_db_categories": ["剪指甲"],
        "rule_formula": "[日间清醒态] → [3~8m 强保定高静止(≥86%) + 穿插 3 次左右短促缩爪脉冲，头部基本不动(切换<1次/m)]",
        "reminder_action": "月度到期前检出疑似保定修甲 → 柔性确认“刚剪过指甲吗？”，确认后顺延 30 天",
        "collect_guide": "补采建议：影棚实拍剪指甲 10~15 段（抱住保定 → 逐个爪子剪 → 缩爪挣扎），与刷牙分开录",
    },
    {
        "key": "teeth_brush",
        "name": "刷牙 / 口腔护理",
        "short": "刷牙",
        "icon": "🪥",
        "color": "#3f51b5",
        "tier": "medium",
        "tier_label": "中可行 · 保定+扭头",
        "cycle_days": 7,
        "target_samples": 30,
        "label_codes": ["CARE_GROOMING_teeth_brush"],
        "aux_codes": ["ACT_STRUGGLE"],
        "care_db_categories": ["刷牙", "口腔护理"],
        "rule_formula": "[日间清醒态] → [3~8m 强保定高静止(≥86%) + 穿插 ≥4 次扭头躲闪(颈部切换 ≥1次/m)]（与剪指甲的区别：头动多）",
        "reminder_action": "周度口腔护理：检出即打卡顺延 7 天；档案有牙结石的狗到期未检出时提醒",
        "collect_guide": "补采建议：影棚 bibi/巴利（档案：牙结石·每周一次）每次刷牙记下时刻，各 10~15 段",
    },
    {
        "key": "topical_deworm",
        "name": "体外驱虫 / 外用滴药待干",
        "short": "体外驱虫",
        "icon": "💧",
        "color": "#29b6f6",
        "tier": "context",
        "tier_label": "上下文线索 · 防药摘圈",
        "cycle_days": 30,
        "target_samples": 15,
        "label_codes": ["CARE_GROOMING_topical_deworm"],
        "aux_codes": [],
        "care_db_categories": ["驱虫", "体外驱虫", "内外同驱"],
        "rule_formula": "[正常佩戴] → [日间非充电摘下项圈 75~260m 等肩颈药水干透] → [重戴后平稳静息(无洗澡甩水亢奋)]",
        "reminder_action": "临近月度驱虫日检测到长摘不充电且无洗后疯跑时，轻提示“刚滴过体外驱虫药了吗？点此顺延下月提醒”",
        "collect_guide": "补采建议：结合每月例行驱虫（如 1 月新狗入笼驱虫），记录滴药摘圈 → 干透重戴全流程时间戳 8~10 例",
    },
    {
        "key": "oral_med",
        "name": "喂药 / 体内驱虫（口服）",
        "short": "喂药/内驱",
        "icon": "💊",
        "color": "#8d6e63",
        "tier": "record",
        "tier_label": "记录类 · 不靠 IMU",
        "record_only": True,
        "cycle_days": 30,
        "target_samples": 10,
        "label_codes": ["CARE_GROOMING_oral_med"],
        "aux_codes": ["ING_EAT"],
        "care_db_categories": ["体内驱虫", "内外同驱", "喂药"],
        "rule_formula": "不做 IMU 识别：口服药片/咀嚼片与进食波形几乎一样；走 App 打卡 / 健康档案记录",
        "reminder_action": "按档案『上次体内驱虫 → 下次体内驱虫』个性化周期提醒；打卡后自动顺延",
        "collect_guide": "无需补采 IMU；保证健康档案/打卡里每次喂药日期完整即可",
    },
    {
        "key": "anal_gland",
        "name": "挤肛门腺",
        "short": "肛门腺",
        "icon": "🍑",
        "color": "#a1887f",
        "tier": "record",
        "tier_label": "记录类 + 蹭屁股信号",
        "record_only": True,
        "cycle_days": 90,
        "target_samples": 10,
        "label_codes": ["CARE_GROOMING_anal_gland"],
        "aux_codes": ["rub_body_rump", "rub_body_butt", "rub_body_anus", "lick_body_anus"],
        "care_db_categories": ["肛门腺", "挤肛门腺"],
        "rule_formula": "多在洗澡时顺带做，本身不单独识别；后续用『蹭屁股/拖屁股、舔肛周』频次上升作为『该清肛门腺了』的提醒信号",
        "reminder_action": "按档案周期（如三月一次）提醒；若检测到蹭屁股频次升高则提前提醒",
        "collect_guide": "补采建议：标注『蹭-臀尾会阴（坐地/拖屁股）』『舔-肛周』样本（目前仅 3 段），用于训练提醒信号",
    },
    {
        "key": "vet_visit",
        "name": "疫苗 / 就医",
        "short": "疫苗就医",
        "icon": "🏥",
        "color": "#ef6c00",
        "tier": "record",
        "tier_label": "记录类 · 低频",
        "record_only": True,
        "cycle_days": 365,
        "target_samples": 5,
        "label_codes": ["CARE_GROOMING_vet_visit"],
        "aux_codes": [],
        "care_db_categories": ["疫苗", "免疫", "就医"],
        "rule_formula": "走记录；弱线索：长时间外出 + 回来后活动量明显下降（打针后精神差）",
        "reminder_action": "年度免疫到期提醒；就医后 24~48h 关注活动量/食欲恢复",
        "collect_guide": "无需补采 IMU；档案里补齐免疫完成日期",
    },
    {
        "key": "collar_swap",
        "name": "换戴项圈 / 充电摘除（防误触拦截）",
        "short": "换圈充电",
        "icon": "🔄",
        "color": "#78909c",
        "tier": "suppressor",
        "tier_label": "防误报拦截器",
        "cycle_days": 0,
        "target_samples": 25,
        "label_codes": ["CARE_GROOMING_collar_handle", "LOOSE_COLLAR"],
        "aux_codes": [],
        "care_db_categories": [],
        "is_suppressor": True,
        "rule_formula": "[单圈摘下 ≥10m] + [配对备用项圈无缝接管佩戴 或 电池曲线升压 ΔV ≥ +0.08V] → 拦截为充电换戴",
        "reminder_action": "静默拦截！明确识别为日常充电或双圈轮换，绝不误弹“洗过澡了？”提示",
        "collect_guide": "补采建议：拍 10 段主人双手扣/解项圈卡扣、调节松紧的 10~30s 短片段，防扣项圈瞬间误判为抓挠",
    },
]

CARE_BY_KEY: dict[str, dict[str, Any]] = {c["key"]: c for c in CARE_CATALOG}

# 台账 / 健康档案里的类别名 → 护理类别（一条记录可对应多个类别，如「内外同驱」）
GT_CATEGORY_MAP: dict[str, list[str]] = {}
for _c in CARE_CATALOG:
    for _n in _c.get("care_db_categories", []):
        GT_CATEGORY_MAP.setdefault(_n, []).append(_c["key"])
GT_BATH_NAMES = {n for n, ks in GT_CATEGORY_MAP.items() if "bath" in ks}
GT_DEWORM_NAMES = {n for n, ks in GT_CATEGORY_MAP.items() if "topical_deworm" in ks}
# 能用 IMU 识别、参与打分的类别（记录类不进打分）
SCORED_CARE_KEYS = [c["key"] for c in CARE_CATALOG if not c.get("record_only")]
PRIORITY_CARE_KEYS = ("bath", "ear_clean", "salon_trim", "topical_deworm", "nail_clip", "teeth_brush", "eye_care")

_BAT_CACHE: dict[str, tuple[float, dict[str, list[tuple[float, float, int]]]]] = {}
_BAT_LOCK = threading.Lock()


def _load_battery_curves() -> dict[str, list[tuple[float, float, int]]]:
    merged: dict[str, list[tuple[float, float, int]]] = {}
    if not HUB_DIR.exists():
        return merged
    for fn in ("bolangwang_battery_curve.csv", "yingpeng_battery_curve.csv", "wit_battery_curve.csv"):
        p = HUB_DIR / fn
        if not p.is_file():
            continue
        try:
            mt = p.stat().st_mtime
        except OSError:
            continue
        key = str(p)
        with _BAT_LOCK:
            cached = _BAT_CACHE.get(key)
        if cached and cached[0] == mt:
            per_imu = cached[1]
        else:
            per_imu = {}
            try:
                with p.open("r", encoding="utf-8", errors="ignore") as f:
                    for idx, ln in enumerate(f):
                        if idx == 0 and ln.startswith("ts,"):
                            continue
                        parts = ln.strip().split(",")
                        if len(parts) < 5:
                            continue
                        try:
                            ts = float(parts[0])
                            imu = parts[2].strip().upper()
                            volts = float(parts[3]) if parts[3] else 0.0
                            pct = int(float(parts[4])) if parts[4] else 0
                        except ValueError:
                            continue
                        if imu and volts > 2.5:
                            per_imu.setdefault(imu, []).append((ts, volts, pct))
                for arr in per_imu.values():
                    arr.sort(key=lambda x: x[0])
            except Exception:
                per_imu = {}
            with _BAT_LOCK:
                _BAT_CACHE[key] = (mt, per_imu)
        for imu, arr in per_imu.items():
            if imu not in merged:
                merged[imu] = list(arr)
            else:
                merged[imu].extend(arr)
    for arr in merged.values():
        arr.sort(key=lambda x: x[0])
    return merged


def _query_battery_delta(
    bat_map: dict[str, list[tuple[float, float, int]]],
    imu: str,
    t0: float,
    t1: float,
) -> dict[str, Any]:
    arr = bat_map.get((imu or "").upper())
    if not arr:
        return {"has_data": False, "charging": None, "delta_v": None, "v_start": None, "v_max": None}
    lo = bisect.bisect_left(arr, (t0 - 600.0, -1.0, -1))
    hi = bisect.bisect_right(arr, (t1 + 900.0, 99.0, 999))
    sub = arr[lo:hi]
    if len(sub) < 2:
        return {"has_data": False, "charging": None, "delta_v": None, "v_start": None, "v_max": None}
    v_start = sub[0][1]
    v_end = sub[-1][1]
    v_max = max(x[1] for x in sub)
    dv = round(v_end - v_start, 3)
    dv_peak = round(v_max - v_start, 3)
    charging = bool(dv >= 0.08 or dv_peak >= 0.10 or v_max >= 4.55)
    return {
        "has_data": True,
        "charging": charging,
        "delta_v": dv,
        "peak_delta_v": dv_peak,
        "v_start": round(v_start, 2),
        "v_max": round(v_max, 2),
    }


def load_care_reviews_sync() -> dict[str, Any]:
    with _CARE_REVIEWS_LOCK:
        if not CARE_REVIEWS_PATH.is_file():
            return {"items": {}}
        try:
            d = json.loads(CARE_REVIEWS_PATH.read_text(encoding="utf-8"))
            if isinstance(d, dict) and isinstance(d.get("items"), dict):
                return d
            return {"items": {}}
        except Exception:
            return {"items": {}}


def save_care_review_sync(
    episode_id: str,
    verdict: str,
    actual_category: str | None,
    note: str | None,
    reviewer: str,
) -> dict[str, Any]:
    with _CARE_REVIEWS_LOCK:
        CARE_REVIEWS_PATH.parent.mkdir(parents=True, exist_ok=True)
        cur = {"items": {}}
        if CARE_REVIEWS_PATH.is_file():
            try:
                raw = json.loads(CARE_REVIEWS_PATH.read_text(encoding="utf-8"))
                if isinstance(raw, dict) and isinstance(raw.get("items"), dict):
                    cur = raw
            except Exception:
                pass
        if verdict == "clear":
            cur["items"].pop(episode_id, None)
        else:
            cur["items"][episode_id] = {
                "verdict": verdict,
                "actual_category": actual_category or "",
                "note": (note or "").strip(),
                "reviewer": reviewer,
                "updated_at": _dt.now(_TZ_CN).strftime("%Y-%m-%d %H:%M:%S"),
            }
        tmp = CARE_REVIEWS_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, CARE_REVIEWS_PATH)
        return cur["items"].get(episode_id) or {}


def _fmt_hm(ts: float) -> str:
    try:
        return _dt.fromtimestamp(ts, _TZ_CN).strftime("%H:%M")
    except Exception:
        return "--:--"


def _fmt_dur_brief(sec: float) -> str:
    sec = max(0.0, float(sec))
    if sec < 60:
        return f"{int(round(sec))}s"
    m = sec / 60.0
    if m < 60:
        return f"{m:.1f}m" if m < 10 else f"{int(round(m))}m"
    h = int(m // 60)
    rm = int(round(m - h * 60))
    return f"{h}h{rm:02d}m"


def _prepare_ev_index(evs: list[dict]) -> tuple[list[float], list[tuple[float, float, int, bool, int]]]:
    """预构建二分索引：(end_ts_list, [(start_ts, end_ts, cid, is_sleep, seq)])，将窗口查询提速 30 倍。"""
    ends: list[float] = []
    compact: list[tuple[float, float, int, bool, int]] = []
    max_end = 0.0
    for e in evs:
        es = float(e.get("start_ts") or 0.0)
        ed = float(e.get("duration_s") or 0.0)
        ee = es + ed
        if ee > max_end:
            max_end = ee
        ends.append(max_end)
        compact.append((es, ee, int(e.get("class_id", -1)), bool(e.get("sleep")), int(e.get("seq") or 0)))
    return ends, compact


def _window_stats_fast(
    ends: list[float],
    compact: list[tuple[float, float, int, bool, int]],
    t0: float,
    t1: float,
) -> dict[str, Any]:
    span = max(1.0, t1 - t0)
    unworn_s = 0.0
    rest_s = 0.0
    sleep_s = 0.0
    active_s = 0.0
    scratch_s = 0.0
    scratch_cnt = 0
    short_active_bursts = 0
    switches = 0
    prev_state: int | None = None
    seqs: list[int] = []

    idx = bisect.bisect_right(ends, t0)
    n = len(compact)
    while idx < n:
        es, ee, cid, is_sl, sq = compact[idx]
        if es >= t1:
            break
        idx += 1
        if ee <= t0:
            continue
        ov = min(ee, t1) - max(es, t0)
        if ov <= 0:
            continue
        ed = ee - es
        if len(seqs) < 10 and sq > 0:
            seqs.append(sq)
        if cid == 0:
            unworn_s += ov
        elif cid == 1:
            rest_s += ov
            if is_sl:
                sleep_s += ov
        elif cid == 2:
            active_s += ov
            if 1.5 <= ed <= 9.0:
                short_active_bursts += 1
        elif cid == 3:
            scratch_s += ov
            scratch_cnt += 1
        if cid in (1, 2, 3):
            st_norm = 1 if cid == 1 else 2
            if prev_state is not None and st_norm != prev_state:
                switches += 1
            prev_state = st_norm

    tot = max(1.0, unworn_s + rest_s + active_s + scratch_s)
    return {
        "span_s": round(span, 1),
        "unworn_s": round(unworn_s, 1),
        "rest_s": round(rest_s, 1),
        "sleep_s": round(sleep_s, 1),
        "active_s": round(active_s, 1),
        "scratch_s": round(scratch_s, 1),
        "scratch_cnt": scratch_cnt,
        "short_active_bursts": short_active_bursts,
        "switches": switches,
        "switch_rate_per_min": round(switches / max(0.5, span / 60.0), 2),
        "unworn_ratio": round(unworn_s / tot, 3),
        "rest_ratio": round(rest_s / tot, 3),
        "sleep_ratio": round(sleep_s / tot, 3),
        "active_ratio": round(active_s / tot, 3),
        "seqs": seqs,
    }


def score_sequence_features(feat: dict[str, Any]) -> dict[str, Any]:
    """双引擎序列推理核心：引擎① 纯前后序列规则状态机 vs 引擎② 多维上下文概率揣测器。"""
    hr = float(feat.get("hour", 14.0))
    is_daytime = 7.5 <= hr <= 22.0
    core_m = float(feat.get("core_dur_min", 0.0))
    pre_act_m = float(feat.get("pre_active_min", 0.0))
    pre_walk_m = float(feat.get("pre_walk_streak_min", 0.0))
    pre_sl_r = float(feat.get("pre_sleep_ratio", 0.0))
    c_unw = float(feat.get("core_unworn_ratio", 0.0))
    c_rst = float(feat.get("core_rest_ratio", 0.0))
    c_act = float(feat.get("core_active_ratio", 0.0))
    sw_rate = float(feat.get("switch_rate_per_min", 0.0))
    bursts = int(feat.get("short_bursts", 0))
    post_act_m = float(feat.get("post_active_min", 0.0))
    post_sc = int(feat.get("post_scratch_cnt", 0))
    takeover = bool(feat.get("paired_takeover", False))
    charging = feat.get("charging", None)
    itch_rate = float(feat.get("dog_itch_rate_h", 0.5))
    env_type = str(feat.get("env_type") or "home_studio")  # "kennel" | "home_studio"
    has_kennel_bath_gt = bool(feat.get("has_kennel_bath_gt", False))
    has_kennel_deworm_gt = bool(feat.get("has_kennel_deworm_gt", False))
    # 健康档案先验：个性化周期（几天一次）+ 距上次档案记录几天（只用当天以前的记录，不泄漏当天真值）
    prof_cycles: dict[str, float] = feat.get("profile_cycles") or {}
    prof_since: dict[str, int] = feat.get("profile_days_since") or {}

    # ───────────────── 引擎 ①：纯粹基于前后序列类别与时长的规则状态机 (Rule FSM) ─────────────────
    rule_cat = "none"
    rule_id = "NONE"
    rule_conf = 0
    rule_formula = "未命中硬阈值序列规则"

    if c_unw >= 0.65 and core_m >= 10.0:
        if takeover or charging is True:
            rule_cat = "collar_swap"
            rule_id = "R0_COLLAR_SWAP"
            rule_conf = 93 if (takeover and charging) else 88
            why_swap = "备用项圈同步接管" if takeover else "摘下期间电压爬升充电"
            rule_formula = f"[前序佩戴] → [单圈摘下 {core_m:.0f}m · {why_swap}] → [拦截为常规换圈充电]"
        elif is_daytime and 18.0 <= core_m <= 110.0 and (post_act_m >= 2.0 or post_sc >= 1):
            rule_cat = "bath"
            rule_id = "R1_UNWORN_BATH"
            rule_conf = 84 if (post_act_m >= 4.5 or post_sc >= 2) else 76
            rule_formula = f"[佩戴活跃 {pre_act_m:.1f}m] → [日间非充电摘圈 {core_m:.0f}m] → [重戴后活跃 {post_act_m:.1f}m / 抖挠 {post_sc}次]"
        elif is_daytime and 110.0 < core_m <= 270.0 and pre_act_m >= 6.0:
            rule_cat = "salon_trim"
            rule_id = "R2_SALON_TRIM"
            rule_conf = 76
            rule_formula = f"[外出活跃 {pre_act_m:.1f}m] → [日间非充电长摘 {core_m:.0f}m] → [重戴返程活跃 {post_act_m:.1f}m]"
        elif is_daytime and 70.0 <= core_m <= 260.0 and post_act_m < 3.0 and post_sc == 0:
            rule_cat = "topical_deworm"
            rule_id = "R3_TOPICAL_DRY"
            rule_conf = 72
            rule_formula = f"[正常佩戴] → [日间非充电摘圈 {core_m:.0f}m 待干] → [重戴平稳静息(无洗后甩水亢奋)]"
    else:
        if pre_walk_m >= 20.0 and 1.2 <= core_m <= 4.5 and 0.35 <= c_rst <= 0.85 and sw_rate >= 2.2:
            rule_cat = "wipe_paws"
            rule_id = "R5_POST_WALK_WIPE"
            rule_conf = 82
            rule_formula = f"[连续行走活跃 {pre_walk_m:.0f}m] → [驻足 {core_m:.1f}m · 静动搓擦切换 {sw_rate:.1f}/m] → [入室平复]"
        elif is_daytime and pre_sl_r < 0.20 and 0.7 <= core_m <= 4.5 and c_rst >= 0.80 and post_sc >= 2:
            rule_cat = "ear_clean"
            rule_id = "R4_HOLD_SHAKE_EAR"
            rule_conf = 78
            rule_formula = f"[清醒保定静止 {core_m:.1f}m] → [松手90s内连续爆发 {post_sc} 次甩头/耳部脉冲] → [恢复常态]"
        elif is_daytime and 12.0 <= core_m <= 45.0 and sw_rate >= 1.6 and 0.25 <= c_act <= 0.75 and (post_act_m >= 6.0 and post_sc >= 2):
            rule_cat = "bath"
            rule_id = "R1B_WORN_MEDICATED_BATH"
            rule_conf = 75
            rule_formula = f"[戴圈高频静动交替 {core_m:.0f}m ({sw_rate:.1f}次/m)] → [洗后20m亢奋活跃 {post_act_m:.1f}m + 抖挠 {post_sc}次]"
        elif is_daytime and pre_sl_r < 0.15 and 5.0 <= core_m <= 16.0 and 0.60 <= c_rst <= 0.86 and bursts >= 10 and sw_rate >= 2.0 and post_sc <= 1:
            rule_cat = "brush_coat"
            rule_id = "R6_SUSTAINED_BRUSH"
            rule_conf = 73
            rule_formula = f"[清醒态持续 {core_m:.1f}m · 静止 {int(c_rst*100)}% 均匀穿插 {bursts} 段短促顺刮微振]"
        elif is_daytime and pre_sl_r < 0.15 and 2.5 <= core_m <= 8.5 and c_rst >= 0.86 and 3 <= bursts <= 5 and post_sc == 0:
            head_turn = bursts >= 4 and sw_rate >= 1.0
            rule_cat = "teeth_brush" if head_turn else "nail_clip"
            rule_id = "R7B_RESTRAINT_HEADTURN" if head_turn else "R7A_RESTRAINT_PAW"
            rule_conf = 64
            rule_formula = (
                f"[清醒强制保定 {core_m:.1f}m (静止 {int(c_rst*100)}%) + {bursts} 次扭头躲闪 (颈部切换 {sw_rate:.1f}/m)] → 刷牙"
                if head_turn
                else f"[清醒强制保定 {core_m:.1f}m (静止 {int(c_rst*100)}%) + {bursts} 次缩爪微挣扎，头部少动] → 剪指甲"
            )
        elif is_daytime and pre_sl_r < 0.20 and 0.2 <= core_m <= 1.7 and c_rst >= 0.85 and bursts <= 2 and post_sc == 0 and pre_act_m >= 1.0:
            rule_cat = "eye_care"
            rule_id = "R8_BRIEF_HOLD_NO_SHAKE"
            rule_conf = 58
            rule_formula = f"[清醒活动 {pre_act_m:.1f}m] → [托头短静止 {core_m*60:.0f}s] → [松手后无甩头/抓挠，恢复活动]"

    # ───────────────── 引擎 ②：输入序列类别 + 多维环境/生理上下文揣测器 (Context Predictor) ─────────────────
    logits: dict[str, float] = {
        "bath": -2.7,
        "ear_clean": -2.7,
        "wipe_paws": -2.7,
        "salon_trim": -3.1,
        "brush_coat": -2.6,
        "nail_clip": -2.8,
        "teeth_brush": -2.8,
        "eye_care": -3.0,
        "topical_deworm": -3.0,
        "collar_swap": -2.8,
        "spontaneous_itch": -1.9,
        "normal_daily": -1.4,
    }
    clues: list[str] = []
    day_bonus = 0.7 if is_daytime else -1.5

    if c_unw >= 0.50:
        for k_non in ("wipe_paws", "ear_clean", "brush_coat", "nail_clip", "teeth_brush", "eye_care", "spontaneous_itch"):
            logits[k_non] -= 5.0

        if takeover or charging is True:
            if takeover:
                logits["collar_swap"] += 5.5
                clues.append("配对备用项圈同步接管了狗狗运动数据 → 锁定为双项圈轮换佩戴")
            if charging is True:
                logits["collar_swap"] += 4.8
                clues.append("电池曲线在摘下窗口检测到充电升压 (ΔV ≥ +0.08V) → 锁定为插电充电")
            logits["bath"] -= 4.0
            logits["salon_trim"] -= 4.0
            logits["topical_deworm"] -= 4.0
        elif not is_daytime:
            logits["normal_daily"] += 3.4
            logits["bath"] -= 2.2
            logits["salon_trim"] -= 2.5
            logits["topical_deworm"] -= 2.2
            clues.append(f"时段 {int(hr):02d}:00 处于深夜/凌晨睡眠期，单圈未佩戴更可能为夜间蓝牙断包或静置，抑制洗护误报")
        else:
            if charging is False:
                logits["bath"] += 1.5
                logits["salon_trim"] += 1.2
                logits["topical_deworm"] += 1.4
                logits["collar_swap"] -= 1.5
                clues.append("摘下期间电池未充电 (ΔV≈0V) 且无备用圈接管 → 吻合防水/防沾药临时摘圈")

            if 15.0 <= core_m <= 110.0:
                logits["bath"] += 2.4 + day_bonus
                clues.append(f"日间临时摘圈时长 {core_m:.0f}m 落在家庭/狗场洗澡吹风黄金区间 (20~90m)")
            elif 110.0 < core_m <= 280.0:
                logits["salon_trim"] += 2.2 + day_bonus
                logits["topical_deworm"] += 2.2 + day_bonus

            if post_act_m >= 3.0 or post_sc >= 1:
                logits["bath"] += 1.6
                logits["topical_deworm"] -= 0.8
                clues.append(f"重戴后20m活跃 {post_act_m:.1f}m + 抖挠 {post_sc}次 → 吻合洗后抖毛与亢奋活跃")
            elif post_act_m < 2.0 and post_sc == 0 and core_m >= 55.0:
                logits["topical_deworm"] += 1.5
                clues.append("长摘重戴后安静平复、无甩水亢奋 → 更吻合体外驱虫滴药后静置待干")

            if pre_act_m >= 7.0 and core_m >= 95.0 and env_type != "kennel":
                logits["salon_trim"] += 1.2
                clues.append(f"摘圈前存在 {pre_act_m:.1f}m 持续外出位移 → 提升宠物店美容修毛后验概率")
    else:
        for k_unw in ("collar_swap", "salon_trim", "topical_deworm"):
            logits[k_unw] -= 5.0

        # 遛后擦脚：结合场地环境消歧（狗场单间笼内无“出门遛弯回屋门口擦脚”）
        if pre_walk_m >= 15.0 and 0.8 <= core_m <= 5.0 and sw_rate >= 1.6 and c_rst >= 0.30:
            walk_gain = min(3.2, (pre_walk_m / 20.0) * 2.4)
            logits["wipe_paws"] += walk_gain + 1.5
            clues.append(f"连续活跃运动 {pre_walk_m:.1f}m 后出现 {core_m:.1f}m 驻足 + {sw_rate:.1f}次/m 抬爪微动切换")
            if env_type == "kennel":
                logits["normal_daily"] += 2.6
                logits["wipe_paws"] -= 1.1
                clues.append("⚠️ 场地上下文为狗场笼养（无外出回家擦脚习惯），引擎②提示大概率是笼内踱步后趴卧调姿")

        # 清耳 vs 自发瘙痒连挠消歧
        if 0.5 <= core_m <= 5.0 and c_rst >= 0.75 and post_sc >= 2 and pre_sl_r < 0.25:
            logits["ear_clean"] += 2.7 + day_bonus + min(0.9, post_sc * 0.22)
            clues.append(f"清醒保定静止 {core_m:.1f}m 后紧接 90s 内连续爆发 {post_sc} 次高频甩头/耳部脉冲")
            if itch_rate >= 2.0:
                itch_pen = min(2.8, (itch_rate - 1.2) * 0.75)
                logits["spontaneous_itch"] += 2.1 + itch_pen
                clues.append(f"⚠️ 该犬当日瘙痒基线较高 ({itch_rate:.2f}次/h)，引擎②判为“自发瘙痒发作”概率更高，防误触发清耳打卡")
            else:
                clues.append(f"该犬日常瘙痒基线低 ({itch_rate:.2f}次/h)，突发密集甩头强指向滴耳液/清耳刺激")

        # 戴圈药浴/洗吹
        if 12.0 <= core_m <= 50.0 and sw_rate >= 1.4 and 0.2 <= c_act <= 0.8 and post_act_m >= 5.0 and post_sc >= 2:
            logits["bath"] += 3.0 + day_bonus
            if has_kennel_bath_gt:
                logits["bath"] += 0.8
            clues.append(f"戴圈持续 {core_m:.0f}m 高频静动交替 ({sw_rate:.1f}次/m) + 后序亢奋活跃 {post_act_m:.1f}m 与抖挠 {post_sc}次")

        # 梳毛理毛（狗场单间日常无针梳顺毛习惯，自动加环境先验消歧）
        if 4.0 <= core_m <= 18.0 and 0.55 <= c_rst <= 0.88 and bursts >= 8 and sw_rate >= 1.6 and pre_sl_r < 0.20:
            logits["brush_coat"] += 2.5 + day_bonus + min(0.8, (bursts - 7) * 0.1)
            clues.append(f"清醒态 {core_m:.1f}m 内静止 {int(c_rst*100)}% 均匀穿插 {bursts} 次短微振（吻合梳毛/持续顺毛节律）")
            if env_type == "kennel":
                logits["normal_daily"] += 2.1
                logits["brush_coat"] -= 0.8
                clues.append("⚠️ 狗场单间日常较少人工长时间梳毛，引擎②降权梳毛、提示可能为笼内张望微动")

        # 剪指甲 vs 刷牙：同样是强保定，剪指甲主要是爪子缩回（颈部少动），刷牙是扭头躲闪（颈部切换多）
        if 2.2 <= core_m <= 9.0 and c_rst >= 0.84 and 3 <= bursts <= 5 and post_sc == 0 and pre_sl_r < 0.20:
            head_turn = bursts >= 4 and sw_rate >= 1.0
            main_k, sub_k = ("teeth_brush", "nail_clip") if head_turn else ("nail_clip", "teeth_brush")
            logits[main_k] += 2.4 + day_bonus
            logits[sub_k] += 1.3 + day_bonus
            clues.append(
                f"高静止强保定 ({int(c_rst*100)}%) 穿插 {bursts} 次微挣扎，颈部切换 {sw_rate:.1f}/m → "
                + ("扭头多，偏刷牙" if head_turn else "头部少动，偏剪指甲")
            )
            if env_type == "kennel":
                logits["normal_daily"] += 1.8
                logits["nail_clip"] -= 0.6
                logits["teeth_brush"] -= 0.6

        # 眼部护理：活动中插入十几秒~1.5 分钟托头静止，松手后不甩头（和滴耳液区分）
        if 0.2 <= core_m <= 1.8 and c_rst >= 0.82 and bursts <= 2 and post_sc == 0 and pre_sl_r < 0.25:
            logits["eye_care"] += 1.6 + day_bonus
            logits["normal_daily"] += 1.0
            clues.append(f"清醒活动中插入 {core_m*60:.0f}s 短暂托头静止，松手后无甩头/抓挠（区别于滴耳液）")
            if env_type == "kennel":
                logits["normal_daily"] += 2.0

    # 健康档案先验：高频护理项加权；刚做过的低频项降权（不会两天洗两次澡）；到期的加权
    for pk, cyc in prof_cycles.items():
        if pk not in logits:
            continue
        try:
            cyc_f = float(cyc)
        except (TypeError, ValueError):
            continue
        meta_s = CARE_BY_KEY.get(pk, {}).get("short", pk)
        if cyc_f <= 1.0:
            logits[pk] += 1.5
            clues.append(f"📋 档案：该犬{meta_s}需每天做（约 {cyc_f:g} 天/次），提升先验")
        elif cyc_f <= 3.0:
            logits[pk] += 0.9
        elif cyc_f <= 7.0:
            logits[pk] += 0.4
        dsn = prof_since.get(pk)
        if dsn is not None and cyc_f >= 7.0:
            if dsn < cyc_f * 0.35:
                logits[pk] -= 1.0
                clues.append(f"📋 档案：{dsn} 天前刚做过{meta_s}（周期 {cyc_f:g} 天），短期重复可能性低")
            elif dsn >= cyc_f * 0.85:
                logits[pk] += 0.8
                clues.append(f"📋 档案：距上次{meta_s}已 {dsn} 天（周期 {cyc_f:g} 天），已到期")

    max_l = max(logits.values())
    exps = {k: math.exp(v - max_l) for k, v in logits.items()}
    sum_e = sum(exps.values()) or 1.0
    probs = {k: round((v / sum_e) * 100.0, 1) for k, v in exps.items()}

    EXTRA_NAMES = {
        "spontaneous_itch": ("🔥 自发瘙痒连挠（非护理）", "#ef5350"),
        "normal_daily": ("🐕 笼内/日常自主活动（非护理）", "#90a4ae"),
    }

    sorted_hyps = sorted(probs.items(), key=lambda x: x[1], reverse=True)
    top3 = []
    for k, p in sorted_hyps[:3]:
        if k in CARE_BY_KEY:
            meta = CARE_BY_KEY[k]
            top3.append({"category": k, "name": f"{meta['icon']} {meta['short']}", "prob": p, "color": meta["color"]})
        else:
            nm, cl = EXTRA_NAMES[k]
            top3.append({"category": k, "name": nm, "prob": p, "color": cl})

    ctx_top_cat, ctx_top_prob = sorted_hyps[0]
    best_care_cat, best_care_prob = next(((k, p) for k, p in sorted_hyps if k in CARE_BY_KEY), ("bath", 0.0))

    if rule_cat != "none" and ctx_top_cat == rule_cat:
        fused_cat = rule_cat
        agreement = "consensus"
        fused_conf = int(round(0.45 * rule_conf + 0.55 * ctx_top_prob))
    elif rule_cat != "none" and ctx_top_cat != rule_cat:
        if ctx_top_cat in ("collar_swap", "spontaneous_itch", "normal_daily") and ctx_top_prob >= 42.0:
            fused_cat = ctx_top_cat
        elif ctx_top_prob >= rule_conf - 8:
            fused_cat = ctx_top_cat
        else:
            fused_cat = rule_cat
        agreement = "disagree"
        fused_conf = int(round(max(ctx_top_prob, rule_conf * 0.72)))
    elif rule_cat == "none" and ctx_top_cat in CARE_BY_KEY and ctx_top_prob >= 38.0:
        fused_cat = ctx_top_cat
        agreement = "context_only"
        fused_conf = int(round(ctx_top_prob))
    else:
        fused_cat = ctx_top_cat
        agreement = "low_conf"
        fused_conf = int(round(ctx_top_prob))

    rem_act = (
        CARE_BY_KEY[fused_cat]["reminder_action"]
        if fused_cat in CARE_BY_KEY
        else f"引擎②结合环境/瘙痒上下文抑制了规则候选（最高护理假设为 {CARE_BY_KEY[best_care_cat]['short']} {best_care_prob}%），不误触发洗护顺延"
    )

    return {
        "rule": {
            "matched": rule_cat != "none",
            "category": rule_cat,
            "rule_id": rule_id,
            "confidence": rule_conf,
            "formula": rule_formula,
        },
        "context": {
            "category": ctx_top_cat,
            "prob": ctx_top_prob,
            "best_care_category": best_care_cat,
            "best_care_prob": best_care_prob,
            "top3": top3,
            "clues": clues[:5],
        },
        "fused": {
            "category": fused_cat,
            "is_care": fused_cat in CARE_BY_KEY and not CARE_BY_KEY[fused_cat].get("is_suppressor"),
            "is_suppressor": fused_cat == "collar_swap",
            "is_suppressed_fp": rule_cat in CARE_BY_KEY and fused_cat in ("spontaneous_itch", "normal_daily"),
            "confidence": min(99, max(1, fused_conf)),
            "agreement": agreement,
            "reminder_action": rem_act,
        },
    }


def _scan_dog_day_candidates(
    ds: str,
    site: str,
    dog: dict[str, Any],
    bat_map: dict[str, list[tuple[float, float, int]]],
    care_gt_map: dict[tuple[str, str], list[dict[str, Any]]],
    reviews_map: dict[str, dict[str, Any]],
    profile: dict[str, Any] | None = None,
    profile_gt_map: dict[tuple[str, str], list[dict[str, Any]]] | None = None,
) -> list[dict[str, Any]]:
    dn = str(dog.get("dog_name") or "").strip()
    if not dn:
        return []
    evs = sorted((dog.get("events") or []), key=lambda x: float(x.get("start_ts") or 0.0))
    if not evs:
        return []

    ends_f, compact_f = _prepare_ev_index(evs)
    env_type = "kennel" if site in ("bolangwang", "gouchang", "shenzhen") else "home_studio"

    summ = dog.get("summary") or {}
    wear_s = float(summ.get("active_s") or 0.0) + float(summ.get("rest_s") or 0.0) + float(summ.get("scratch_s") or 0.0)
    wear_h = max(1.0, wear_s / 3600.0)
    sc_cnt_day = int(summ.get("scratch_count") or 0)
    itch_rate_h = round(sc_cnt_day / wear_h, 2)

    day_gt_list = care_gt_map.get((ds, dn), [])
    has_bath_gt = any(g["category"] in GT_BATH_NAMES for g in day_gt_list)
    has_deworm_gt = any(g["category"] in GT_DEWORM_NAMES for g in day_gt_list)

    # 健康档案：只对狗生效；距上次记录天数只用 ds 之前的记录（不把当天真值喂给引擎）
    prof_cycles: dict[str, float] = {}
    prof_since: dict[str, int] = {}
    if profile and profile.get("species") == "dog":
        prof_cycles = dict(profile.get("cycles") or {})
        try:
            d_cur = _dt.strptime(ds, "%Y-%m-%d").date()
            for rec in profile.get("records") or []:
                if rec["date"] >= ds:
                    continue
                gap_d = (d_cur - _dt.strptime(rec["date"], "%Y-%m-%d").date()).days
                for ck in rec.get("cats") or []:
                    if ck not in prof_since or gap_d < prof_since[ck]:
                        prof_since[ck] = gap_d
        except Exception:
            prof_since = {}
    disp_gt_list = day_gt_list + list((profile_gt_map or {}).get((ds, dn), []))

    macro: list[list[Any]] = []
    for es, ee, cid, is_sl, sq in compact_f:
        sl = is_sl if cid == 1 else False
        if macro and macro[-1][0] == cid and macro[-1][1] == sl and (es - macro[-1][3]) <= 15.0:
            macro[-1][3] = max(macro[-1][3], ee)
            macro[-1][5] = sq
        else:
            macro.append([cid, sl, es, ee, sq, sq])

    raw_candidates: list[dict[str, Any]] = []

    # ── 通道 A：单项圈及融合轨摘戴窗口 (15min ~ 4.5h) ──
    pimus = dog.get("per_imu") or {}
    imu_streams: list[tuple[str, list[dict], list[float], list[tuple[float, float, int, bool, int]]]] = []
    if isinstance(pimus, dict) and pimus:
        for ik, pdata in pimus.items():
            psumm = (pdata or {}).get("summary") or {}
            if float(psumm.get("active_s") or 0.0) >= 1200.0:
                ievs = sorted(pdata.get("events") or [], key=lambda x: float(x.get("start_ts") or 0.0))
                if ievs:
                    e_i, c_i = _prepare_ev_index(ievs)
                    imu_streams.append((str(ik).upper(), ievs, e_i, c_i))
    else:
        src_i = (dog.get("source_imus") or [""])[0]
        imu_streams.append((str(src_i).upper(), evs, ends_f, compact_f))

    seen_unworn_spans: list[tuple[float, float]] = []
    for ik, _ievs, ends_i, compact_i in imu_streams:
        uruns: list[list[float]] = []
        for es, ee, cid, _sl, _sq in compact_i:
            if cid == 0:
                if uruns and (es - uruns[-1][1]) <= 45.0:
                    uruns[-1][1] = max(uruns[-1][1], ee)
                else:
                    uruns.append([es, ee])
        for u0, u1 in uruns:
            dur_m = (u1 - u0) / 60.0
            if not (15.0 <= dur_m <= 270.0):
                continue
            pre_i = _window_stats_fast(ends_i, compact_i, u0 - 3600.0, u0)
            post_i = _window_stats_fast(ends_i, compact_i, u1, u1 + 2400.0)
            fused_during = _window_stats_fast(ends_f, compact_f, u0, u1)
            paired_takeover = bool(fused_during["active_s"] >= max(90.0, (u1 - u0) * 0.12))

            if pre_i["active_s"] < 45.0 and pre_i["rest_s"] < 300.0:
                continue
            re_worn_same = (post_i["active_s"] >= 30.0 or (post_i["rest_s"] >= 300.0 and post_i["unworn_ratio"] < 0.4))
            if not re_worn_same and not paired_takeover:
                continue
            if any(abs(u0 - s0) < 600.0 for s0, _ in seen_unworn_spans):
                continue
            seen_unworn_spans.append((u0, u1))

            bat_info = _query_battery_delta(bat_map, ik, u0, u1)
            post_20 = _window_stats_fast(ends_f if paired_takeover else ends_i, compact_f if paired_takeover else compact_i, u1, u1 + 1200.0)
            pre_30 = _window_stats_fast(ends_f, compact_f, u0 - 1800.0, u0)
            dt_u0 = _dt.fromtimestamp(u0, _TZ_CN)
            hr = dt_u0.hour + dt_u0.minute / 60.0

            target_ts = u0 if paired_takeover else u1
            pos_a = min(len(compact_f) - 1, bisect.bisect_left(ends_f, target_ts))
            anchor_sq = compact_f[max(0, pos_a)][4] or 1

            raw_candidates.append({
                "kind": "unworn_gap",
                "t0": u0,
                "t1": u1,
                "imu": ik,
                "anchor_seq": anchor_sq,
                "seqs": (pre_30["seqs"][-2:] + fused_during["seqs"][:3] + post_20["seqs"][:3]) or [anchor_sq],
                "chain": [
                    {"stage": "前序 30m", "label": f"正常佩戴 · 活跃 {_fmt_dur_brief(pre_30['active_s'])}", "type": "pre"},
                    {
                        "stage": "核心窗口",
                        "label": f"{ik} 摘下 {_fmt_dur_brief(u1 - u0)}"
                        + (" (备用圈接管)" if paired_takeover else (" (⚡充电升压)" if bat_info["charging"] else " (🔋未充电)")),
                        "type": "core",
                    },
                    {
                        "stage": "后序 20m",
                        "label": f"活跃 {_fmt_dur_brief(post_20['active_s'])} · 抖挠 {post_20['scratch_cnt']}次",
                        "type": "post",
                    },
                ],
                "feat": {
                    "kind": "unworn_gap",
                    "env_type": env_type,
                    "has_kennel_bath_gt": has_bath_gt,
                    "has_kennel_deworm_gt": has_deworm_gt,
                    "hour": round(hr, 2),
                    "core_dur_min": round(dur_m, 1),
                    "pre_active_min": round(pre_30["active_s"] / 60.0, 1),
                    "pre_walk_streak_min": 0.0,
                    "pre_sleep_ratio": pre_30["sleep_ratio"],
                    "core_unworn_ratio": 0.95,
                    "core_rest_ratio": 0.03,
                    "core_active_ratio": 0.02,
                    "switch_rate_per_min": 0.0,
                    "short_bursts": 0,
                    "post_active_min": round(post_20["active_s"] / 60.0, 1),
                    "post_scratch_cnt": post_20["scratch_cnt"],
                    "paired_takeover": paired_takeover,
                    "charging": bat_info["charging"],
                    "battery_delta_v": bat_info["delta_v"],
                    "dog_itch_rate_h": itch_rate_h,
                },
            })

    # ── 通道 B1：连续长时活跃行走 (≥18min) -> 驻足搓擦序列 ──
    walk_runs: list[list[float]] = []
    for cid, _sl, st, ee, _sq0, _sq1 in macro:
        if cid == 2:
            if walk_runs and (st - walk_runs[-1][1]) <= 25.0:
                walk_runs[-1][1] = max(walk_runs[-1][1], ee)
            else:
                walk_runs.append([st, ee])

    for w0, w1 in walk_runs:
        w_min = (w1 - w0) / 60.0
        if w_min < 18.0:
            continue
        c_end = w1 + 165.0
        core_w = _window_stats_fast(ends_f, compact_f, w1, c_end)
        post_w = _window_stats_fast(ends_f, compact_f, c_end, c_end + 900.0)
        if core_w["unworn_ratio"] < 0.15 and 0.35 <= core_w["rest_ratio"] <= 0.85 and core_w["switch_rate_per_min"] >= 2.0 and post_w["rest_ratio"] >= 0.50:
            dt_w1 = _dt.fromtimestamp(w1, _TZ_CN)
            hr = dt_w1.hour + dt_w1.minute / 60.0
            pos_a = min(len(compact_f) - 1, bisect.bisect_left(ends_f, w1))
            anchor_sq = compact_f[max(0, pos_a)][4] or 1
            raw_candidates.append({
                "kind": "post_walk_stop",
                "t0": w1,
                "t1": c_end,
                "imu": (dog.get("source_imus") or [""])[0],
                "anchor_seq": anchor_sq,
                "seqs": core_w["seqs"] or [anchor_sq],
                "chain": [
                    {"stage": "前序运动", "label": f"连续活跃行走 {_fmt_dur_brief(w1 - w0)}", "type": "pre"},
                    {"stage": "核心驻足", "label": f"驻足 2.8m · 静动搓擦切换 {core_w['switches']}次 ({core_w['switch_rate_per_min']}/m)", "type": "core"},
                    {"stage": "后序入室", "label": f"转入静息 {int(post_w['rest_ratio']*100)}%", "type": "post"},
                ],
                "feat": {
                    "kind": "post_walk_stop",
                    "env_type": env_type,
                    "hour": round(hr, 2),
                    "core_dur_min": 2.8,
                    "pre_active_min": round(min(30.0, w_min), 1),
                    "pre_walk_streak_min": round(w_min, 1),
                    "pre_sleep_ratio": 0.0,
                    "core_unworn_ratio": core_w["unworn_ratio"],
                    "core_rest_ratio": core_w["rest_ratio"],
                    "core_active_ratio": core_w["active_ratio"],
                    "switch_rate_per_min": core_w["switch_rate_per_min"],
                    "short_bursts": core_w["short_active_bursts"],
                    "post_active_min": round(post_w["active_s"] / 60.0, 1),
                    "post_scratch_cnt": core_w["scratch_cnt"],
                    "paired_takeover": False,
                    "charging": False,
                    "dog_itch_rate_h": itch_rate_h,
                },
            })

    # ── 通道 B2：清醒保定静止 -> 突发连续甩头/耳部脉冲簇 ──
    sc_evs = [(es, ee - es, sq) for es, ee, cid, _sl, sq in compact_f if cid == 3]
    i_sc = 0
    while i_sc < len(sc_evs):
        t_burst0, _d0, _sq0 = sc_evs[i_sc]
        cluster = [sc_evs[i_sc]]
        j = i_sc + 1
        while j < len(sc_evs) and (sc_evs[j][0] - t_burst0) <= 90.0:
            cluster.append(sc_evs[j])
            j += 1
        short_cluster = [x for x in cluster if x[1] <= 10.0]
        if len(short_cluster) >= 2:
            pre_hold = _window_stats_fast(ends_f, compact_f, t_burst0 - 135.0, t_burst0)
            pre_15m = _window_stats_fast(ends_f, compact_f, t_burst0 - 900.0, t_burst0)
            dt_b = _dt.fromtimestamp(t_burst0, _TZ_CN)
            hr = dt_b.hour + dt_b.minute / 60.0
            if 7.5 <= hr <= 22.0 and pre_hold["rest_ratio"] >= 0.80 and pre_15m["sleep_ratio"] < 0.18:
                post_10m = _window_stats_fast(ends_f, compact_f, t_burst0 + 90.0, t_burst0 + 690.0)
                c_seqs = [x[2] or 1 for x in short_cluster]
                raw_candidates.append({
                    "kind": "still_then_burst",
                    "t0": t_burst0 - 120.0,
                    "t1": t_burst0 + 90.0,
                    "imu": (dog.get("source_imus") or [""])[0],
                    "anchor_seq": c_seqs[0],
                    "seqs": c_seqs,
                    "chain": [
                        {"stage": "前序清醒", "label": f"清醒态 (睡占比 {int(pre_15m['sleep_ratio']*100)}%)", "type": "pre"},
                        {"stage": "核心保定", "label": f"保定静止 2.2m ({int(pre_hold['rest_ratio']*100)}% 静止)", "type": "core"},
                        {"stage": "后序爆发", "label": f"90s内连续 {len(short_cluster)} 次短促甩头/挠耳脉冲", "type": "post"},
                    ],
                    "feat": {
                        "kind": "still_then_burst",
                        "env_type": env_type,
                        "hour": round(hr, 2),
                        "core_dur_min": 2.2,
                        "pre_active_min": round(pre_15m["active_s"] / 60.0, 1),
                        "pre_walk_streak_min": 0.0,
                        "pre_sleep_ratio": pre_15m["sleep_ratio"],
                        "core_unworn_ratio": 0.0,
                        "core_rest_ratio": pre_hold["rest_ratio"],
                        "core_active_ratio": pre_hold["active_ratio"],
                        "switch_rate_per_min": pre_hold["switch_rate_per_min"],
                        "short_bursts": pre_hold["short_active_bursts"],
                        "post_active_min": round(post_10m["active_s"] / 60.0, 1),
                        "post_scratch_cnt": len(short_cluster),
                        "paired_takeover": False,
                        "charging": False,
                        "dog_itch_rate_h": itch_rate_h,
                    },
                })
                i_sc = j
                continue
        i_sc += 1

    # ── 通道 B3：日间滑动网格扫描（戴圈药浴 / 规律顺毛梳毛 / 强保定微挣扎） ──
    day_t0 = compact_f[0][0]
    day_t1 = compact_f[-1][1]
    cur_t = day_t0
    last_grid_hit_t = -1e9
    while cur_t + 480.0 <= day_t1:
        dt_c = _dt.fromtimestamp(cur_t, _TZ_CN)
        hr = dt_c.hour + dt_c.minute / 60.0
        if 8.5 <= hr <= 21.0 and (cur_t - last_grid_hit_t) >= 2400.0:
            w8 = _window_stats_fast(ends_f, compact_f, cur_t, cur_t + 480.0)
            if w8["unworn_ratio"] < 0.05 and w8["sleep_ratio"] < 0.05:
                pre15 = _window_stats_fast(ends_f, compact_f, cur_t - 900.0, cur_t)
                post20 = _window_stats_fast(ends_f, compact_f, cur_t + 480.0, cur_t + 1680.0)
                # 1) 戴圈药浴/洗吹 (20m 窗口)
                w20 = _window_stats_fast(ends_f, compact_f, cur_t, cur_t + 1200.0) if (cur_t + 1200.0 <= day_t1) else None
                is_worn_bath = bool(
                    w20
                    and w20["unworn_ratio"] < 0.05
                    and w20["sleep_ratio"] < 0.05
                    and w20["switch_rate_per_min"] >= 1.65
                    and 0.28 <= w20["active_ratio"] <= 0.72
                    and post20["active_s"] >= 420.0
                    and post20["scratch_cnt"] >= 2
                )
                is_brush_like = (
                    0.62 <= w8["rest_ratio"] <= 0.85
                    and w8["short_active_bursts"] >= 11
                    and w8["switch_rate_per_min"] >= 2.2
                    and w8["scratch_cnt"] == 0
                    and pre15["sleep_ratio"] < 0.12
                )
                is_restraint_like = (
                    0.87 <= w8["rest_ratio"] <= 0.96
                    and 3 <= w8["short_active_bursts"] <= 5
                    and w8["scratch_cnt"] == 0
                    and pre15["sleep_ratio"] < 0.08
                    and pre15["active_s"] >= 180.0
                )
                if is_worn_bath and w20:
                    pos_a = min(len(compact_f) - 1, bisect.bisect_left(ends_f, cur_t + 600.0))
                    anchor_sq = compact_f[max(0, pos_a)][4] or 1
                    post_after20 = _window_stats_fast(ends_f, compact_f, cur_t + 1200.0, cur_t + 2400.0)
                    raw_candidates.append({
                        "kind": "worn_bath",
                        "t0": cur_t,
                        "t1": cur_t + 1200.0,
                        "imu": (dog.get("source_imus") or [""])[0],
                        "anchor_seq": anchor_sq,
                        "seqs": w20["seqs"] or [anchor_sq],
                        "chain": [
                            {"stage": "前序 15m", "label": f"活跃 {_fmt_dur_brief(pre15['active_s'])}", "type": "pre"},
                            {"stage": "核心 20m", "label": f"戴圈高频静动交替 ({w20['switch_rate_per_min']}次/m · 活跃{int(w20['active_ratio']*100)}%)", "type": "core"},
                            {"stage": "后序 20m", "label": f"亢奋活跃 {_fmt_dur_brief(post_after20['active_s'])} · 抖挠 {post_after20['scratch_cnt']}次", "type": "post"},
                        ],
                        "feat": {
                            "kind": "worn_bath",
                            "env_type": env_type,
                            "has_kennel_bath_gt": has_bath_gt,
                            "hour": round(hr, 2),
                            "core_dur_min": 20.0,
                            "pre_active_min": round(pre15["active_s"] / 60.0, 1),
                            "pre_walk_streak_min": 0.0,
                            "pre_sleep_ratio": pre15["sleep_ratio"],
                            "core_unworn_ratio": 0.0,
                            "core_rest_ratio": w20["rest_ratio"],
                            "core_active_ratio": w20["active_ratio"],
                            "switch_rate_per_min": w20["switch_rate_per_min"],
                            "short_bursts": w20["short_active_bursts"],
                            "post_active_min": round(max(post20["active_s"], post_after20["active_s"]) / 60.0, 1),
                            "post_scratch_cnt": max(post20["scratch_cnt"], post_after20["scratch_cnt"]),
                            "paired_takeover": False,
                            "charging": False,
                            "dog_itch_rate_h": itch_rate_h,
                        },
                    })
                    last_grid_hit_t = cur_t
                elif is_brush_like or is_restraint_like:
                    pos_a = min(len(compact_f) - 1, bisect.bisect_left(ends_f, cur_t + 240.0))
                    anchor_sq = compact_f[max(0, pos_a)][4] or 1
                    raw_candidates.append({
                        "kind": "sustained_micro" if is_brush_like else "restraint_struggle",
                        "t0": cur_t,
                        "t1": cur_t + 480.0,
                        "imu": (dog.get("source_imus") or [""])[0],
                        "anchor_seq": anchor_sq,
                        "seqs": w8["seqs"] or [anchor_sq],
                        "chain": [
                            {"stage": "前序 15m", "label": f"清醒活跃 {_fmt_dur_brief(pre15['active_s'])}", "type": "pre"},
                            {"stage": "核心 8m", "label": f"静止 {int(w8['rest_ratio']*100)}% + 穿插 {w8['short_active_bursts']} 次短促微振/微挣扎", "type": "core"},
                            {"stage": "后序 20m", "label": f"活跃 {_fmt_dur_brief(post20['active_s'])} · 抓挠 {post20['scratch_cnt']}次", "type": "post"},
                        ],
                        "feat": {
                            "kind": "sustained_micro" if is_brush_like else "restraint_struggle",
                            "env_type": env_type,
                            "hour": round(hr, 2),
                            "core_dur_min": 8.0,
                            "pre_active_min": round(pre15["active_s"] / 60.0, 1),
                            "pre_walk_streak_min": 0.0,
                            "pre_sleep_ratio": pre15["sleep_ratio"],
                            "core_unworn_ratio": 0.0,
                            "core_rest_ratio": w8["rest_ratio"],
                            "core_active_ratio": w8["active_ratio"],
                            "switch_rate_per_min": w8["switch_rate_per_min"],
                            "short_bursts": w8["short_active_bursts"],
                            "post_active_min": round(post20["active_s"] / 60.0, 1),
                            "post_scratch_cnt": post20["scratch_cnt"],
                            "paired_takeover": False,
                            "charging": False,
                            "dog_itch_rate_h": itch_rate_h,
                        },
                    })
                    last_grid_hit_t = cur_t
        cur_t += 300.0

    # ── 通道 B4：活动中短暂托头静止（眼部护理）──
    # 狗停下来十几秒太常见，只对『档案标明眼部需 ≤3 天一次护理』且在家庭/影棚环境的狗扫，否则会大量误报
    eye_cyc = prof_cycles.get("eye_care")
    if env_type == "home_studio" and eye_cyc is not None and float(eye_cyc) <= 3.0:
        last_eye_t = -1e9
        for cid, sl, st, ee, sq0, _sq1 in macro:
            if cid != 1 or sl:
                continue
            dur_s = ee - st
            if not (12.0 <= dur_s <= 100.0) or (st - last_eye_t) < 1800.0:
                continue
            dt_e = _dt.fromtimestamp(st, _TZ_CN)
            hr = dt_e.hour + dt_e.minute / 60.0
            if not (7.5 <= hr <= 22.0):
                continue
            pre3 = _window_stats_fast(ends_f, compact_f, st - 180.0, st)
            if pre3["active_ratio"] < 0.45 or pre3["unworn_ratio"] > 0.10:
                continue
            post2 = _window_stats_fast(ends_f, compact_f, ee, ee + 120.0)
            if post2["scratch_cnt"] > 0 or post2["active_ratio"] < 0.25:
                continue
            hold = _window_stats_fast(ends_f, compact_f, st, ee)
            pre15 = _window_stats_fast(ends_f, compact_f, st - 900.0, st)
            raw_candidates.append({
                "kind": "brief_hold",
                "t0": st,
                "t1": ee,
                "imu": (dog.get("source_imus") or [""])[0],
                "anchor_seq": sq0 or 1,
                "seqs": [sq0 or 1],
                "chain": [
                    {"stage": "前序 3m", "label": f"清醒活动 {int(pre3['active_ratio']*100)}%", "type": "pre"},
                    {"stage": "核心托头", "label": f"短静止 {int(dur_s)}s", "type": "core"},
                    {"stage": "后序 2m", "label": f"恢复活动 {int(post2['active_ratio']*100)}% · 无甩头", "type": "post"},
                ],
                "feat": {
                    "kind": "brief_hold",
                    "env_type": env_type,
                    "hour": round(hr, 2),
                    "core_dur_min": round(dur_s / 60.0, 2),
                    "pre_active_min": round(pre3["active_s"] / 60.0, 1),
                    "pre_walk_streak_min": 0.0,
                    "pre_sleep_ratio": pre15["sleep_ratio"],
                    "core_unworn_ratio": 0.0,
                    "core_rest_ratio": hold["rest_ratio"],
                    "core_active_ratio": hold["active_ratio"],
                    "switch_rate_per_min": hold["switch_rate_per_min"],
                    "short_bursts": hold["short_active_bursts"],
                    "post_active_min": round(post2["active_s"] / 60.0, 1),
                    "post_scratch_cnt": 0,
                    "paired_takeover": False,
                    "charging": False,
                    "dog_itch_rate_h": itch_rate_h,
                },
            })
            last_eye_t = st

    for c in raw_candidates:
        c["feat"]["profile_cycles"] = prof_cycles
        c["feat"]["profile_days_since"] = prof_since

    matched_gt = next(
        (g for g in disp_gt_list if g["category"] in GT_CATEGORY_MAP),
        (disp_gt_list[0] if disp_gt_list else None),
    )

    episodes: list[dict[str, Any]] = []
    for c in raw_candidates:
        scored = score_sequence_features(c["feat"])
        r_cat = scored["rule"]["category"]
        c_cat = scored["context"]["category"]
        if r_cat == "none" and c_cat not in CARE_BY_KEY:
            continue

        ep_id = f"{ds}__{site}__{dn}__{int(c['t0'])}"
        rev = reviews_map.get(ep_id)
        episodes.append({
            "episode_id": ep_id,
            "date": ds,
            "site": site,
            "dog_name": dn,
            "dog_key": f"{site}::{dn}",
            "start_ts": round(c["t0"], 1),
            "end_ts": round(c["t1"], 1),
            "start_hm": _fmt_hm(c["t0"]),
            "end_hm": _fmt_hm(c["t1"]),
            "duration_min": round((c["t1"] - c["t0"]) / 60.0, 1),
            "imu": c["imu"],
            "anchor_seq": c["anchor_seq"],
            "seqs": c["seqs"],
            "chain": c["chain"],
            "features": {k: v for k, v in c["feat"].items() if k not in ("profile_cycles", "profile_days_since")},
            "rule": scored["rule"],
            "context": scored["context"],
            "fused": scored["fused"],
            "kennel_gt": matched_gt,
            "review": rev,
        })

    # 单犬单日去噪限流：换圈充电最多保留 1 条代表，同类别保留置信度最高前 2 条
    kept: list[dict[str, Any]] = []
    per_cat_cnt: dict[str, int] = {}
    for ep in sorted(episodes, key=lambda x: x["fused"]["confidence"], reverse=True):
        fc = ep["fused"]["category"]
        lim = 1 if fc == "collar_swap" else 2
        if not ep.get("review") and per_cat_cnt.get(fc, 0) >= lim:
            continue
        per_cat_cnt[fc] = per_cat_cnt.get(fc, 0) + 1
        kept.append(ep)
    kept.sort(key=lambda x: x["start_ts"], reverse=True)
    return kept


_CARE_ANALYTICS_CACHE: dict[tuple[str, str, bool], tuple[float, dict[str, Any]]] = {}
_CARE_CACHE_LOCK = threading.Lock()


def _disk_cache_path(model: str, gap_mode: str, slice_checkpoints: bool) -> Path:
    safe_m = re.sub(r"[^A-Za-z0-9_.-]+", "_", model)
    return Path(settings.nas_root) / "_smart_label_meta" / f"care_analytics_v4_{safe_m}_{gap_mode}_{int(slice_checkpoints)}.json"


async def compute_care_analytics(
    model: str,
    gap_mode: str = "bridge_short",
    slice_checkpoints: bool = True,
    force: bool = False,
) -> dict[str, Any]:
    import asyncio

    ck = (model, gap_mode, bool(slice_checkpoints))
    now = time.time()
    dpath = _disk_cache_path(model, gap_mode, bool(slice_checkpoints))
    if not force:
        with _CARE_CACHE_LOCK:
            hit = _CARE_ANALYTICS_CACHE.get(ck)
            if hit and (now - hit[0]) < 180.0:
                return hit[1]
        if dpath.is_file():
            try:
                if (now - dpath.stat().st_mtime) < 600.0:
                    loaded = json.loads(dpath.read_text(encoding="utf-8"))
                    with _CARE_CACHE_LOCK:
                        _CARE_ANALYTICS_CACHE[ck] = (now, loaded)
                    return loaded
            except Exception:
                pass

    db_label_counts: dict[str, dict[str, Any]] = {}
    care_gt_events: list[dict[str, Any]] = []
    care_gt_by_day_dog: dict[tuple[str, str], list[dict[str, Any]]] = {}

    async with SessionLocal() as db:
        r_lbl = await db.execute(_sql_text("""
            SELECT ld.code, ld.display_name, COUNT(ali.id) AS seg_cnt,
                   COALESCE(ROUND(SUM(ali.end_time_ms - ali.start_time_ms)/1000.0, 1), 0) AS tot_s
            FROM label_definitions ld
            LEFT JOIN annotation_label_items ali ON ali.label_id = ld.id AND ali.uncertain = 0
            GROUP BY ld.code, ld.display_name
        """))
        for row in r_lbl.fetchall():
            m = dict(row._mapping)
            code = str(m["code"])
            sc = int(m["seg_cnt"] or 0)
            ts = float(m["tot_s"] or 0.0)
            prev = db_label_counts.get(code)
            if prev:
                prev["seg_cnt"] += sc
                prev["tot_s"] = round(prev["tot_s"] + ts, 1)
            else:
                db_label_counts[code] = {"code": code, "display_name": str(m["display_name"]), "seg_cnt": sc, "tot_s": ts}

        r_dc = await db.execute(_sql_text("""
            SELECT e.id, e.site, e.event_date, e.date_label, e.category, e.title, e.note,
                   GROUP_CONCAT(d.name ORDER BY d.name SEPARATOR ',') AS dogs
            FROM dog_care_events e
            LEFT JOIN dog_care_entries en ON en.event_id = e.id AND en.done = 1
            LEFT JOIN dogs d ON d.id = en.dog_id
            GROUP BY e.id
            ORDER BY e.event_date DESC, e.id DESC
        """))
        for row in r_dc.fetchall():
            m = dict(row._mapping)
            ed = m["event_date"].isoformat() if m.get("event_date") else None
            dogs_list = [x.strip() for x in str(m.get("dogs") or "").split(",") if x.strip()]
            item = {
                "id": int(m["id"]),
                "site": str(m.get("site") or ""),
                "date": ed,
                "date_label": str(m.get("date_label") or ed or ""),
                "category": str(m.get("category") or "其他"),
                "title": str(m.get("title") or ""),
                "dogs": dogs_list,
            }
            care_gt_events.append(item)
            if ed:
                for dn in dogs_list:
                    care_gt_by_day_dog.setdefault((ed, dn), []).append(item)

    # 健康档案（《宠物健康管理表》导入）：真值记录 + 个性化周期。档案记录单独放，不喂给引擎当当天先验
    from app.services.care_profile_service import load_profiles_sync
    prof_payload = load_profiles_sync()
    profiles_list: list[dict[str, Any]] = prof_payload.get("profiles") or []
    profiles_by_name: dict[str, dict[str, Any]] = {p["name"]: p for p in profiles_list}
    profile_gt_by_day_dog: dict[tuple[str, str], list[dict[str, Any]]] = {}
    profile_gt_events: list[dict[str, Any]] = []
    for p in profiles_list:
        for ri, rec in enumerate(p.get("records") or []):
            item = {
                "id": -(len(profile_gt_events) + 1),
                "site": "健康档案",
                "date": rec["date"],
                "date_label": rec["date"],
                "category": rec["category"],
                "title": f"健康档案·{rec['category']}",
                "dogs": [p["name"]],
                "source": "profile",
                "cats": rec.get("cats") or [],
                "species": p.get("species"),
            }
            profile_gt_events.append(item)
            profile_gt_by_day_dog.setdefault((rec["date"], p["name"]), []).append(item)

    def _scan_all_sync() -> tuple[list[dict[str, Any]], set[tuple[str, str]]]:
        bat_map = _load_battery_curves()
        revs = load_care_reviews_sync().get("items") or {}
        cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}_{svc.POST_VER}"
        suf = f"_{cfg_suffix}.json"
        try:
            fnames = sorted((fn for fn in os.listdir(svc.CACHE_DIR) if fn.endswith(suf)), reverse=True)
        except OSError:
            fnames = []

        all_eps: list[dict[str, Any]] = []
        scanned: set[tuple[str, str]] = set()
        for fn in fnames:
            ds = fn[:10]
            if not _DATE_RE.match(ds):
                continue
            site = fn[11:-len(suf)]
            fp = svc.CACHE_DIR / fn
            try:
                dp = svc._load_json_cached(fp)
            except Exception:
                continue
            for dog in (dp.get("dogs") or []):
                d_site = str(dog.get("site") or site)
                dn_s = str(dog.get("dog_name") or "").strip()
                if dog.get("events"):
                    scanned.add((ds, dn_s))
                all_eps.extend(_scan_dog_day_candidates(
                    ds, d_site, dog, bat_map, care_gt_by_day_dog, revs,
                    profile=profiles_by_name.get(dn_s), profile_gt_map=profile_gt_by_day_dog,
                ))
        all_eps.sort(key=lambda x: (x["date"], x["start_ts"]), reverse=True)
        return all_eps, scanned

    episodes, scanned_days = await asyncio.to_thread(_scan_all_sync)

    gap_radar: list[dict[str, Any]] = []
    for cat in CARE_CATALOG:
        k = cat["key"]
        direct_segs = sum(db_label_counts.get(cd, {}).get("seg_cnt", 0) for cd in cat["label_codes"])
        direct_sec = round(sum(db_label_counts.get(cd, {}).get("tot_s", 0.0) for cd in cat["label_codes"]), 1)
        aux_segs = sum(db_label_counts.get(cd, {}).get("seg_cnt", 0) for cd in cat.get("aux_codes", []))

        cat_eps = [
            ep for ep in episodes
            if ep["fused"]["category"] == k
            or (ep.get("review") and ep["review"].get("actual_category") == k)
        ]
        rule_hits = sum(1 for ep in episodes if ep["rule"]["category"] == k)
        ctx_hits = sum(1 for ep in episodes if ep["context"]["category"] == k)

        confirmed_true = 0
        rejected_fp = 0
        for ep in episodes:
            rv = ep.get("review")
            if not rv:
                continue
            v = rv.get("verdict")
            act_c = rv.get("actual_category")
            if v == "confirm" and ep["fused"]["category"] == k:
                confirmed_true += 1
            elif v == "relabel" and act_c == k:
                confirmed_true += 1
            elif v in ("reject", "relabel") and ep["fused"]["category"] == k and act_c != k:
                rejected_fp += 1

        all_gt_events = care_gt_events + profile_gt_events
        kennel_dog_days = sum(
            len(ev["dogs"]) for ev in all_gt_events
            if k in (ev.get("cats") or GT_CATEGORY_MAP.get(ev["category"], []))
        )

        target_n = int(cat["target_samples"])
        total_gold = direct_segs + confirmed_true
        coverage_pct = min(100, int(round((total_gold / max(1, target_n)) * 100)))
        if cat.get("record_only"):
            gap_status = "record"
            gap_label = f"记录类 · 台账/档案 {kennel_dog_days} 条"
            coverage_pct = min(100, int(round(kennel_dog_days / max(1, target_n) * 100)))
        elif total_gold == 0:
            gap_status = "critical"
            gap_label = f"缺真值 (0/{target_n}段)"
        elif total_gold < target_n // 2:
            gap_status = "shortage"
            gap_label = f"样本偏少 ({total_gold}/{target_n}段)"
        elif total_gold < target_n:
            gap_status = "moderate"
            gap_label = f"待补齐 ({total_gold}/{target_n}段)"
        else:
            gap_status = "ready"
            gap_label = f"样本达标 ({total_gold}段)"

        precision_pct = (
            round((confirmed_true / (confirmed_true + rejected_fp)) * 100.0, 1)
            if (confirmed_true + rejected_fp) > 0
            else None
        )

        gap_radar.append({
            **cat,
            "direct_labeled_segs": direct_segs,
            "direct_labeled_sec": direct_sec,
            "aux_labeled_segs": aux_segs,
            "kennel_dog_days": kennel_dog_days,
            "detected_episodes": len(cat_eps),
            "rule_hits": rule_hits,
            "context_hits": ctx_hits,
            "confirmed_true": confirmed_true,
            "rejected_fp": rejected_fp,
            "precision_pct": precision_pct,
            "total_gold": total_gold,
            "coverage_pct": coverage_pct,
            "gap_status": gap_status,
            "gap_label": gap_label,
        })

    dogs_map: dict[str, dict[str, Any]] = {}
    all_dates_seen = sorted({ep["date"] for ep in episodes})
    ref_latest_date = all_dates_seen[-1] if all_dates_seen else _dt.now(_TZ_CN).strftime("%Y-%m-%d")

    _new_dog = lambda dk, site, dn: {  # noqa: E731
        "dog_key": dk,
        "site": site,
        "dog_name": dn,
        "care_count": 0,
        "suppressed_swaps": 0,
        "suppressed_fps": 0,
        "disagree_count": 0,
        "last_care_date": None,
        "last_care_category": None,
        "by_category_latest": {},
    }
    for ep in episodes:
        dk = ep["dog_key"]
        d_entry = dogs_map.setdefault(dk, _new_dog(dk, ep["site"], ep["dog_name"]))
        fcat = ep["fused"]["category"]
        if ep.get("review") and ep["review"].get("verdict") == "reject":
            continue
        if ep.get("review") and ep["review"].get("verdict") == "relabel" and ep["review"].get("actual_category"):
            fcat = ep["review"]["actual_category"]

        if fcat == "collar_swap":
            d_entry["suppressed_swaps"] += 1
        elif ep["fused"].get("is_suppressed_fp"):
            d_entry["suppressed_fps"] += 1
        elif fcat in CARE_BY_KEY:
            d_entry["care_count"] += 1
            if not d_entry["last_care_date"] or ep["date"] > d_entry["last_care_date"]:
                d_entry["last_care_date"] = ep["date"]
                d_entry["last_care_category"] = fcat
            prev_dt = d_entry["by_category_latest"].get(fcat)
            if not prev_dt or ep["date"] > prev_dt:
                d_entry["by_category_latest"][fcat] = ep["date"]
        if ep["fused"]["agreement"] == "disagree":
            d_entry["disagree_count"] += 1

    name_to_site = {d["dog_name"]: d["site"] for d in dogs_map.values()}
    for gt in care_gt_events + profile_gt_events:
        if not gt["date"] or gt.get("species") == "cat":
            continue
        mapped_cats = gt.get("cats") or GT_CATEGORY_MAP.get(gt["category"], [])
        if not mapped_cats:
            continue
        for dn in gt["dogs"]:
            if gt.get("source") == "profile":
                site_code = name_to_site.get(dn)
                if not site_code:
                    continue
            else:
                site_code = "bolangwang" if "博朗旺" in gt["site"] else ("yingpeng" if "影棚" in gt["site"] else "bolangwang")
            dk = f"{site_code}::{dn}"
            d_entry = dogs_map.setdefault(dk, _new_dog(dk, site_code, dn))
            for mapped_cat in mapped_cats:
                prev_dt = d_entry["by_category_latest"].get(mapped_cat)
                if not prev_dt or gt["date"] > prev_dt:
                    d_entry["by_category_latest"][mapped_cat] = gt["date"]
            if not d_entry["last_care_date"] or gt["date"] > d_entry["last_care_date"]:
                d_entry["last_care_date"] = gt["date"]
                d_entry["last_care_category"] = mapped_cats[0]

    # 每只狗挂上健康档案：个性化周期、下次到期、身体状况
    for d_entry in dogs_map.values():
        p = profiles_by_name.get(d_entry["dog_name"])
        d_entry["has_profile"] = bool(p and p.get("species") == "dog")
        pp = p if d_entry["has_profile"] else {}
        d_entry["cycles"] = pp.get("cycles") or {}
        d_entry["freq_text"] = pp.get("freq_text") or {}
        d_entry["next_due"] = pp.get("next_due") or {}
        d_entry["conditions"] = pp.get("conditions") or {}

    # 档案真值核对：档案里记的那天，引擎有没有检出同类护理（±1 天）
    def _shift(ds_: str, n: int) -> str:
        return (_dt.strptime(ds_, "%Y-%m-%d") + _td(days=n)).strftime("%Y-%m-%d")

    profile_validation: list[dict[str, Any]] = []
    for gt in profile_gt_events:
        dn = gt["dogs"][0]
        for ck in gt.get("cats") or []:
            meta = CARE_BY_KEY.get(ck) or {}
            row = {
                "dog_name": dn,
                "dog_key": f"{name_to_site.get(dn, '')}::{dn}" if name_to_site.get(dn) else "",
                "date": gt["date"],
                "category": ck,
                "record_name": gt["category"],
                "species": gt.get("species"),
                "status": "",
                "episode_id": None,
                "detail": "",
            }
            if gt.get("species") == "cat":
                row["status"], row["detail"] = "not_dog", "猫，暂不做行为识别"
            elif meta.get("record_only"):
                row["status"], row["detail"] = "record_only", "记录类，不靠 IMU 识别"
            elif not any((_shift(gt["date"], k), dn) in scanned_days for k in (-1, 0, 1)):
                row["status"], row["detail"] = "no_data", "当天前后无该模型的推理缓存"
            else:
                win = {_shift(gt["date"], k) for k in (-1, 0, 1)}
                cands = sorted(
                    [e for e in episodes if e["dog_name"] == dn and e["date"] in win],
                    key=lambda e: (0 if e["date"] == gt["date"] else 1, -e["fused"]["confidence"]),
                )
                hit = next((e for e in cands if e["fused"]["category"] == ck), None)
                weak = None if hit else next((e for e in cands if ck in (e["rule"]["category"], e["context"]["category"])), None)
                if hit:
                    row["status"] = "hit"
                    row["episode_id"] = hit["episode_id"]
                    row["detail"] = f"{hit['date'][5:]} {hit['start_hm']}~{hit['end_hm']} 融合判为{meta.get('short', ck)} {hit['fused']['confidence']}%"
                elif weak:
                    row["status"] = "partial"
                    row["episode_id"] = weak["episode_id"]
                    row["detail"] = f"{weak['date'][5:]} {weak['start_hm']} 单引擎命中，融合判为 {weak['fused']['category']}"
                else:
                    row["status"] = "miss"
                    row["detail"] = f"有数据但未检出（当天候选 {len(cands)} 条）"
            profile_validation.append(row)
    profile_validation.sort(key=lambda r: (r["date"], r["dog_name"]), reverse=True)

    # 分层保留全部高价值事件（不因按日期截断而丢失11月/12月初的药浴/驱虫/清耳/美容记录）
    priority_eps = [
        e for e in episodes
        if e.get("review")
        or (e.get("kennel_gt") and e["kennel_gt"]["category"] in GT_CATEGORY_MAP)
        or e["fused"]["category"] in PRIORITY_CARE_KEYS
        or e["rule"]["category"] in ("bath", "ear_clean", "salon_trim", "topical_deworm")
    ]
    prio_ids = {e["episode_id"] for e in priority_eps}
    rest_eps = [e for e in episodes if e["episode_id"] not in prio_ids][:450]
    final_eps = sorted(priority_eps + rest_eps, key=lambda x: (x["date"], x["start_ts"]), reverse=True)

    result = {
        "model": model,
        "ref_latest_date": ref_latest_date,
        "catalog": CARE_CATALOG,
        "gap_radar": gap_radar,
        "dogs": sorted(dogs_map.values(), key=lambda x: (x["site"], -x["care_count"], x["dog_name"])),
        "episodes": final_eps,
        "total_episodes": len(episodes),
        "kennel_care_logs": [g for g in care_gt_events if g["category"] in GT_CATEGORY_MAP][:30],
        "profile_meta": {
            "imported_at": prof_payload.get("imported_at"),
            "source": prof_payload.get("source"),
            "count": len(profiles_list),
            "dogs": sum(1 for p in profiles_list if p.get("species") == "dog"),
            "cats": sum(1 for p in profiles_list if p.get("species") == "cat"),
        },
        "profiles": profiles_list,
        "profile_validation": profile_validation,
        "summary": {
            "care_candidates": sum(1 for e in episodes if e["fused"]["is_care"]),
            "suppressed_collar_swaps": sum(1 for e in episodes if e["fused"]["is_suppressor"]),
            "suppressed_context_fps": sum(1 for e in episodes if e["fused"].get("is_suppressed_fp")),
            "consensus_cnt": sum(1 for e in episodes if e["fused"]["agreement"] == "consensus"),
            "disagree_cnt": sum(1 for e in episodes if e["fused"]["agreement"] == "disagree"),
            "context_only_cnt": sum(1 for e in episodes if e["fused"]["agreement"] == "context_only"),
            "reviewed_cnt": sum(1 for e in episodes if e.get("review")),
            "zero_sample_categories": sum(1 for g in gap_radar if not g.get("is_suppressor") and not g.get("record_only") and g["total_gold"] == 0),
        },
    }
    with _CARE_CACHE_LOCK:
        _CARE_ANALYTICS_CACHE[ck] = (time.time(), result)
    try:
        dpath.parent.mkdir(parents=True, exist_ok=True)
        tmp_p = dpath.with_suffix(".tmp")
        tmp_p.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp_p, dpath)
    except Exception:
        pass
    return result


def invalidate_care_cache() -> None:
    with _CARE_CACHE_LOCK:
        _CARE_ANALYTICS_CACHE.clear()
    try:
        meta_dir = Path(settings.nas_root) / "_smart_label_meta"
        for p_old in meta_dir.glob("care_analytics_v*_*.json"):
            p_old.unlink(missing_ok=True)
    except Exception:
        pass

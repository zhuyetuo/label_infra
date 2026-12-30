"""App 真实行为事件交付服务：
用与 GR5515 板端完全一致的 8900 端侧 C 模型（默认 train82 @ board）跑真实狗的 24h 原始 IMU，
自动把同一只狗的双项圈（轮换充电）合并成 1 个虚拟自制项圈，并按 0x09 协议格式输出 JSON / CSV。
"""
from __future__ import annotations

from datetime import date as _date, datetime, timedelta, timezone
import asyncio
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
from app.services import algo_client, edge_client
from app.services.dog_name_service import dog_index

TZ_CN = timezone(timedelta(hours=8))
CACHE_DIR = Path(settings.nas_root) / "_smart_label_meta" / "app_delivery"
_KNOWN_SITES = {"bolangwang", "yingpeng", "gouchang"}
_YINGPENG_LEGACY_TAGS = {"raw", "resampled16hz", "onecam", "from_labelstudio"}
_DAY_DIR_SINGLE_RE = re.compile(r"^(\d{4})_(\d{1,2})_(\d{1,2})(?:_([A-Za-z0-9_-]+))?$")
_DAY_DIR_RANGE_RE = re.compile(r"^(\d{4})_(\d{1,2})_(\d{1,2})-(\d{1,2})(?:_([A-Za-z0-9_-]+))?$")
_DAY_DIR_RE = _DAY_DIR_SINGLE_RE
_IMU_FILE_RE = re.compile(r"_imu(\d+)_(?:raw|resampled16hz)\.csv$", re.IGNORECASE)


def _parse_dir_dates_site(dir_name: str) -> tuple[list[str], str, bool] | None:
    """解析 data_raw 子目录名 -> (date_iso 列表, site, 是否多日合集目录)。
    兼容：
      - 2026_12_01_bolangwang / 2026_9_9_gouchang / 2026_9_13_yingpeng
      - 2026_7_17 ~ 2026_9_12（早期影棚无场地后缀目录）
      - 2026_8_11_raw / 2026_8_11_resampled16hz / 2026_8_14_onecam
      - 2026_7_14-16_from_labelstudio（多日合集目录，按文件名里的 YYYYMMDD 拆分）
    """
    if not dir_name or dir_name.startswith("_"):
        return None
    mr = _DAY_DIR_RANGE_RE.match(dir_name)
    if mr:
        y, mo, d1, d2, tag = int(mr.group(1)), int(mr.group(2)), int(mr.group(3)), int(mr.group(4)), (mr.group(5) or "").lower()
        if d2 < d1 or (d2 - d1) > 15:
            return None
        site = tag if tag in _KNOWN_SITES else "yingpeng"
        dates: list[str] = []
        for d in range(d1, d2 + 1):
            try:
                dates.append(_date(y, mo, d).isoformat())
            except ValueError:
                pass
        return (dates, site, True) if dates else None

    ms = _DAY_DIR_SINGLE_RE.match(dir_name)
    if not ms:
        return None
    y, mo, d, tag_raw = int(ms.group(1)), int(ms.group(2)), int(ms.group(3)), ms.group(4)
    try:
        date_iso = _date(y, mo, d).isoformat()
    except ValueError:
        return None
    if not tag_raw:
        site = "yingpeng"
    else:
        tl = tag_raw.lower()
        if tl in _KNOWN_SITES:
            site = tl
        elif tl in _YINGPENG_LEGACY_TAGS:
            site = "yingpeng"
        else:
            return None
    return ([date_iso], site, False)

# 交付用的是狗身上戴的 WitMotion 项圈数据，传感器跟开发板（SC7U22）不一样，动作门按它的底噪定：
#   WitMotion 平放底噪 ~0.0006g → 未佩戴门限 0.001g（模型自带 0.00048g 比底噪还低，摘下来放着也判成静止）
#   静止门限用模型自带的（None = 不改）
#   未佩戴之后 <10 s 的短暂静止仍算未佩戴（同板上 pet_behavior.c PB_NW_STILL_HOLD_MS）
# 开发板那边是 0.0030g / 0.015g（固件 pb_set_gate），在端侧服务设备调试接口里，不走这里。
#   活动里 <3 s 的短停顿先算活动（still_blip_s）：走走停停时活动被 1~4 s 停顿切成 <15 s 的小截，
#   「活动 <15 s → 静止」会把整段走动改成几十秒的「静止/休息」（奥迪 12-01 14:52:08 那段 59 s）
STILL_BLIP_S = 3.0
#   短活动并入静止的阈值：板上 15 s 会把休息中间 5~15 s 的明显动作吞掉（奥迪 12-01 15:19:03 那 7.7 s），
#   交付用 5 s——更短的（睡觉抽动、翻个身）照样并回休息
ACTIVE_MIN_S = 5.0
WITMOTION_GATE = {"gate_notworn_g": 0.001, "gate_still_g": None, "nw_still_hold_s": 10.0,
                  "still_blip_s": STILL_BLIP_S, "active_min_s": ACTIVE_MIN_S}
# 后处理版本：改了上面的参数就换一个，旧缓存自然失效、日历上显示待推理
#   前后都戴着、不到 10 分钟的未佩戴算静止/休息（戴着趴着不动，项圈被压住）
SHORT_NOTWORN_S = 600.0
#   10~30 分钟的再看朝向：戴在身上，呼吸、身体慢慢转，重力方向一直在漂；摘下放着纹丝不动。
#   小七 12-02（北京时间）：04:45 / 05:00 / 09:28 戴着睡 11~16 min，漂 3~12°；
#   15:38 / 17:56 / 18:14 / 22:57 真摘下 10~19 min，只漂 0.01~0.03°（陀螺恒 0 佐证）。只用加速度，板子上也能算
MID_NOTWORN_S = 1800.0
MID_NOTWORN_DRIFT_DEG = 0.2
#   10~30 分钟的额外看 10 s 窗核心中位波动（去首尾各 10 s）：
#   WitMotion 真摘下平放 10 s 窗中位波动恒为 0.00054~0.00063g；戴着熟睡有呼吸起伏（3~5 s 周期），
#   2 s 窗会漏进未佩戴但 10 s 窗中位稳定 ≥0.0012g（小七 12-08 03:51 熟睡 11.8 min 实测 0.00122g，朝向漂移仅 0.06°）。
MID_NOTWORN_STD_G = 0.00090
# 睡眠标志（附加在「静止/休息」上，不改 0x09 类别）：连续 ≥3 min、80% 的 10 s 小格波动小且头不动
# 只用加速度（自己的板子没有陀螺仪）
SLEEP_MIN_S = 180.0       # 有了朝向这条，醒着趴着能排除，短的小睡（3 min+）也能标
SLEEP_STD_G = 0.010       # 深呼吸的睡眠能到 0.007g
SLEEP_TILT_DEG = 1.5      # 相邻 10 s 平均重力方向的夹角：睡着中位 ≤0.8°，醒着晃头中位 ~3°
SLEEP_QUIET_FRAC = 0.7    # 奥迪 12-01 视频核对：睡着的片段 ≥73%，醒着趴着 30%，刚趴下调整 14%
SLEEP_WAKE_GAP_S = 90.0   # 两段休息之间的活动/抓挠合计不超过这么多秒，算没醒透、前后拼成一段
SLEEP_BIN_S = 10          # 安静程度按 10 s 小格算
POST_VER = "wm_g001_h10_b2_s3_n600_a5_z9_c1_d02_m09_v4"  # d02：10~30 分钟未佩戴看朝向漂移  # c1：被断档隔开的短未佩戴按组算  # b2：桥接段并进真实段；s3：活动里 <3 s 停顿算活动；n600：短未佩戴算休息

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


def _day_dirs_for(date_str: str, site: str) -> list[Path]:
    """返回某天某场地对应的所有原始目录（兼容无后缀影棚目录、同日拆分的 _raw/_resampled16hz/_onecam 以及多日合集目录）。"""
    raw_root = Path(settings.nas_root) / "data_raw"
    if not raw_root.is_dir():
        return []
    try:
        dt = _date.fromisoformat(date_str)
    except ValueError:
        return []
    out: list[Path] = []
    # 1. 标准目录快速直查
    for name in (f"{dt.year}_{dt.month}_{dt.day}_{site}", f"{dt.year}_{dt.month:02d}_{dt.day:02d}_{site}"):
        p = raw_root / name
        if p.is_dir() and p not in out:
            out.append(p)
    # 2. 早期影棚无后缀 / 特殊后缀 / 多日合集目录
    if site == "yingpeng":
        for base in (f"{dt.year}_{dt.month}_{dt.day}", f"{dt.year}_{dt.month:02d}_{dt.day:02d}"):
            for cand_name in (base, f"{base}_raw", f"{base}_resampled16hz", f"{base}_onecam"):
                p = raw_root / cand_name
                if p.is_dir() and p not in out:
                    out.append(p)
        if not out:
            try:
                with os.scandir(raw_root) as it:
                    for e in it:
                        if not e.is_dir():
                            continue
                        parsed = _parse_dir_dates_site(e.name)
                        if parsed and parsed[1] == site and date_str in parsed[0]:
                            p = Path(e.path)
                            if p not in out:
                                out.append(p)
            except OSError:
                pass
    return out


def _day_dir_for(date_str: str, site: str) -> Path | None:
    dirs = _day_dirs_for(date_str, site)
    return dirs[0] if dirs else None


# 日历页一进来要扫 90 天的目录（每天几百个 CSV + 视频，在 NAS 上逐个 stat 很慢，~3 s）。
# 目录内容只有加文件 / 删文件时才变，而那会改目录的 mtime：按 (路径, mtime) 记住扫描结果，
# 之后进页面只需每天一次 stat。用 scandir 不对每个文件单独 stat
_IMU_SCAN_CACHE: dict[str, tuple[int, list[str]]] = {}
_DAYS_LIST_CACHE: dict[tuple[int, str], tuple[float, list[dict[str, Any]]]] = {}
from collections import OrderedDict as _OrderedDict
_DELIVERY_MEM_CACHE: "_OrderedDict[str, tuple[float, dict[str, Any]]]" = _OrderedDict()
_DELIVERY_MEM_MAX = 8

def _load_json_cached(path: Path) -> dict[str, Any]:
    key = str(path)
    mt = path.stat().st_mtime
    hit = _DELIVERY_MEM_CACHE.get(key)
    if hit and hit[0] == mt:
        _DELIVERY_MEM_CACHE.move_to_end(key)
        return hit[1]
    data = json.loads(path.read_text(encoding="utf-8"))
    _DELIVERY_MEM_CACHE[key] = (mt, data)
    _DELIVERY_MEM_CACHE.move_to_end(key)
    while len(_DELIVERY_MEM_CACHE) > _DELIVERY_MEM_MAX:
        _DELIVERY_MEM_CACHE.popitem(last=False)
    return data



def _file_matches_day_in_dir(fname: str, date_iso: str, is_range_dir: bool) -> bool:
    if not is_range_dir:
        return True
    ymd = date_iso.replace("-", "")
    return f"_{ymd}_" in fname


def _imu_files_of(dpath: Path, date_iso: str | None = None, is_range_dir: bool = False) -> list[str]:
    """当天目录里每个 IMU 原始 CSV 的编号（一个文件一项，带重复）。"""
    key = f"{dpath}::{date_iso if is_range_dir else '*'}"
    try:
        mt = dpath.stat().st_mtime_ns
    except OSError:
        return []
    hit = _IMU_SCAN_CACHE.get(key)
    if hit and hit[0] == mt:
        return hit[1]
    nums: list[str] = []
    with os.scandir(dpath) as it:
        for e in it:
            if is_range_dir and date_iso and not _file_matches_day_in_dir(e.name, date_iso, True):
                continue
            im = _IMU_FILE_RE.search(e.name)
            if im and e.is_file():
                nums.append(im.group(1))
    _IMU_SCAN_CACHE[key] = (mt, nums)
    return nums


def _warm_imu_scan() -> None:
    """服务启动时后台把所有日期目录扫一遍，第一个打开日历页的人也不用等。"""
    raw_root = Path(settings.nas_root) / "data_raw"
    try:
        for e in os.scandir(raw_root):
            if not e.is_dir():
                continue
            parsed = _parse_dir_dates_site(e.name)
            if parsed:
                dates, _site, is_rng = parsed
                for d_iso in dates:
                    _imu_files_of(Path(e.path), d_iso, is_rng)
    except OSError:
        pass


import threading as _threading  # noqa: E402

_threading.Thread(target=_warm_imu_scan, name="app-delivery-warm", daemon=True).start()


_RAW_SCAN_CACHE: dict[int, tuple[float, Any]] = {}

# ── 按天 (date, site, IMU) ↔ 狗狗 双向关联同步（优先顺序：手动指定/解除 > 样本列表已关联 > 早期影棚4项圈默认 > 狗档案默认） ──
IMU_OVERRIDES_FILE = CACHE_DIR / "imu_dog_overrides.json"
BINDING_EPOCH_FILE = CACHE_DIR / ".binding_epoch"
_IMU_OVERRIDES_LOCK = _threading.Lock()
_IMU_OVERRIDES_MEM: tuple[int, dict[str, dict[str, Any]]] = (-1, {})
_SAMPLES_IMU_BIND_CACHE: dict[str, Any] = {"at": 0.0, "epoch": -1, "map": {}, "dogs": {}}
_LAST_SEEN_EPOCH: int = -1

# 2026-09-13 之前公司影棚为单狗单项圈（IMU1..4 分别戴在 4 只狗身上，视频 OSD 实印 [Bibi/imu1] [Bali/imu2] [lulu/imu3] [Xima/imu4]）；
# 2026-09-13 起升级为每狗双项圈轮换（IMU1..8）。若当天样本表或手动关联指定了别的狗，则优先按指定/样本表走。
_LEGACY_YINGPENG_4IMU_CUTOFF = "2026-09-13"
_LEGACY_YINGPENG_4IMU_MAP: dict[str, str] = {
    "IMU1": "bibi",
    "IMU2": "巴利",
    "IMU3": "lulu",
    "IMU4": "小满",
}
_UNBOUND_DOG_RE = re.compile(r"^(?:未关联|IMU\d+$)", re.IGNORECASE)
_SAMPLE_CODE_IMU_RE = re.compile(r"(?:^|_)(imu\d+)(?:_|$|\.)", re.IGNORECASE)
_SAMPLE_PATH_IMU_RE = re.compile(r"_(imu\d+)_", re.IGNORECASE)
_SAMPLE_PATH_DIR_RE = re.compile(r"data_raw/([^/]+)/")
_SAMPLE_ANY_DATE_RE = re.compile(r"(202\d)[-_]?(0[1-9]|1[0-2])[-_]?(0[1-9]|[12]\d|3[01])")


def is_unbound_dog_name(dog_name: str | None) -> bool:
    dn = (dog_name or "").strip()
    return not dn or bool(_UNBOUND_DOG_RE.match(dn))


def get_binding_epoch() -> int:
    try:
        return BINDING_EPOCH_FILE.stat().st_mtime_ns
    except OSError:
        return 0


def _check_binding_epoch() -> None:
    global _LAST_SEEN_EPOCH
    ep = get_binding_epoch()
    if ep != _LAST_SEEN_EPOCH:
        _LAST_SEEN_EPOCH = ep
        _DAYS_LIST_CACHE.clear()
        _RAW_SCAN_CACHE.clear()
        _DELIVERY_MEM_CACHE.clear()
        _SAMPLES_IMU_BIND_CACHE["at"] = 0.0


def bump_binding_epoch() -> int:
    global _LAST_SEEN_EPOCH
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = BINDING_EPOCH_FILE.with_suffix(f".tmp.{os.getpid()}")
        tmp.write_text(str(time.time_ns()), encoding="utf-8")
        os.replace(tmp, BINDING_EPOCH_FILE)
    except OSError:
        pass
    ep = get_binding_epoch()
    _LAST_SEEN_EPOCH = ep
    _DAYS_LIST_CACHE.clear()
    _RAW_SCAN_CACHE.clear()
    _DELIVERY_MEM_CACHE.clear()
    _SAMPLES_IMU_BIND_CACHE["at"] = 0.0
    return ep


def load_imu_overrides_sync() -> dict[str, dict[str, Any]]:
    global _IMU_OVERRIDES_MEM
    try:
        mt = IMU_OVERRIDES_FILE.stat().st_mtime_ns
    except OSError:
        return {}
    if _IMU_OVERRIDES_MEM[0] == mt:
        return _IMU_OVERRIDES_MEM[1]
    try:
        raw = json.loads(IMU_OVERRIDES_FILE.read_text(encoding="utf-8"))
        data = raw if isinstance(raw, dict) else {}
    except Exception:
        data = {}
    _IMU_OVERRIDES_MEM = (mt, data)
    return data


def save_imu_override_sync(
    date_str: str,
    site: str,
    imu_id: str,
    *,
    dog_id: int | None = None,
    dog_name: str | None = None,
    unbound: bool = False,
    reset_default: bool = False,
    updated_by: str = "",
) -> dict[str, Any] | None:
    global _IMU_OVERRIDES_MEM
    imu_u = imu_id.strip().upper()
    if not imu_u.startswith("IMU"):
        imu_u = f"IMU{imu_u}"
    key = f"{date_str}|{site}|{imu_u}"
    with _IMU_OVERRIDES_LOCK:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        cur = dict(load_imu_overrides_sync())
        if reset_default:
            cur.pop(key, None)
            entry = None
        else:
            entry = {
                "date": date_str,
                "site": site,
                "imu": imu_u,
                "dog_id": None if unbound else dog_id,
                "dog_name": None if unbound else (dog_name or None),
                "unbound": bool(unbound),
                "updated_by": updated_by,
                "updated_at": datetime.now(TZ_CN).strftime("%Y-%m-%d %H:%M:%S"),
            }
            cur[key] = entry
        tmp = IMU_OVERRIDES_FILE.with_suffix(f".tmp.{os.getpid()}.{time.time_ns()}")
        tmp.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, IMU_OVERRIDES_FILE)
        try:
            _IMU_OVERRIDES_MEM = (IMU_OVERRIDES_FILE.stat().st_mtime_ns, cur)
        except OSError:
            _IMU_OVERRIDES_MEM = (-1, cur)
    return entry


def extract_sample_date_site_imu(
    sample_code: str | None,
    session_date: Any,
    video_cam1_path: str | None,
    imu_csv_path: str | None,
) -> tuple[str | None, str | None, str | None]:
    from app.services import site_layout

    p = imu_csv_path or video_cam1_path or ""
    d_iso: str | None = None
    if session_date is not None:
        d_iso = session_date.isoformat() if hasattr(session_date, "isoformat") else str(session_date)[:10]
    if not d_iso:
        for s in (sample_code, p):
            if s:
                md = _SAMPLE_ANY_DATE_RE.search(s)
                if md:
                    d_iso = f"{md.group(1)}-{md.group(2)}-{md.group(3)}"
                    break

    m_imu = _SAMPLE_CODE_IMU_RE.search(sample_code or "") or _SAMPLE_PATH_IMU_RE.search(p)
    imu_u = m_imu.group(1).upper() if m_imu else None

    site: str | None = None
    m_dir = _SAMPLE_PATH_DIR_RE.search(p)
    if m_dir:
        dname = m_dir.group(1)
        if dname == "_merged_hourly":
            m_sub = re.search(r"_merged_hourly/\d{4}-\d{2}-\d{2}_([A-Za-z0-9_-]+)/", p)
            if m_sub:
                site = m_sub.group(1).lower()
        else:
            parsed = _parse_dir_dates_site(dname)
            if parsed:
                site = parsed[1]
    if not site:
        site = site_layout.site_of(sample_code, video_cam1_path, imu_csv_path)
    return d_iso, site, imu_u


async def get_samples_imu_bindings(
    db: AsyncSession,
) -> tuple[dict[tuple[str, str, str], tuple[int, str, int]], dict[int, dict[str, Any]]]:
    """返回 ((date_iso, site, imu_u) -> (majority_dog_id, dog_name, bound_cnt), dogs_by_id)。"""
    _check_binding_epoch()
    now = time.time()
    ep = get_binding_epoch()
    if (
        _SAMPLES_IMU_BIND_CACHE["epoch"] == ep
        and (now - float(_SAMPLES_IMU_BIND_CACHE["at"])) < 15.0
        and _SAMPLES_IMU_BIND_CACHE["dogs"]
    ):
        return _SAMPLES_IMU_BIND_CACHE["map"], _SAMPLES_IMU_BIND_CACHE["dogs"]

    from collections import defaultdict
    from sqlalchemy import text as _sql_text
    from app.services import site_layout

    dog_rows = (await db.execute(_sql_text(
        "SELECT id, dog_code, name, imu, site, imu_start_date, imu_end_date FROM dogs ORDER BY id"
    ))).fetchall()
    dogs_by_id: dict[int, dict[str, Any]] = {}
    for r in dog_rows:
        m = r._mapping
        did = int(m["id"])
        nm = (m["name"] or "").strip()
        sk = site_layout.site_key_of_name(m["site"])
        dogs_by_id[did] = {
            "id": did,
            "dog_code": m["dog_code"] or str(did),
            "name": nm,
            "imu": m["imu"] or "",
            "site_name": m["site"] or "",
            "site_key": sk or "",
        }

    s_rows = (await db.execute(_sql_text(
        "SELECT sample_code, session_date, video_cam1_path, imu_csv_path, dog_id FROM samples WHERE dog_id IS NOT NULL"
    ))).fetchall()
    counts: dict[tuple[str, str, str], dict[int, int]] = defaultdict(lambda: defaultdict(int))
    for r in s_rows:
        did = int(r.dog_id)
        if did not in dogs_by_id:
            continue
        d_iso, site, imu_u = extract_sample_date_site_imu(
            r.sample_code, r.session_date, r.video_cam1_path, r.imu_csv_path
        )
        if d_iso and site and imu_u:
            counts[(d_iso, site, imu_u)][did] += 1

    bind_map: dict[tuple[str, str, str], tuple[int, str, int]] = {}
    for k, dcnts in counts.items():
        best_did, best_cnt = max(dcnts.items(), key=lambda kv: (kv[1], -kv[0]))
        bind_map[k] = (best_did, dogs_by_id[best_did]["name"], best_cnt)

    _SAMPLES_IMU_BIND_CACHE.update({
        "at": time.time(),
        "epoch": ep,
        "map": bind_map,
        "dogs": dogs_by_id,
    })
    return bind_map, dogs_by_id


def _find_dog_id_by_name(dogs_by_id: dict[int, dict[str, Any]], site: str, dog_name: str) -> int | None:
    for did, info in dogs_by_id.items():
        if info["name"] == dog_name and info["site_key"] == site:
            return did
    for did, info in dogs_by_id.items():
        if info["name"] == dog_name:
            return did
    return None


def resolve_imu_dog_name(
    date_str: str,
    site: str,
    imu_id: str,
    idx: Any,
    samples_map: dict[tuple[str, str, str], tuple[int, str, int]],
    overrides_map: dict[str, dict[str, Any]],
    dogs_by_id: dict[int, dict[str, Any]],
) -> tuple[str, str, int | None]:
    """解析某天某场地某个项圈归属哪只狗 -> (dog_name, source, dog_id)。
    source 取值: 'override' | 'unbound' | 'samples' | 'legacy_default' | 'profile_default'
    """
    imu_u = imu_id.strip().upper()
    ov = overrides_map.get(f"{date_str}|{site}|{imu_u}")
    if ov:
        if ov.get("unbound"):
            return (f"未关联·{imu_u}", "unbound", None)
        did = ov.get("dog_id")
        if isinstance(did, int) and did in dogs_by_id and dogs_by_id[did]["name"]:
            return (dogs_by_id[did]["name"], "override", did)
        ov_name = str(ov.get("dog_name") or "").strip()
        if ov_name:
            return (ov_name, "override", _find_dog_id_by_name(dogs_by_id, site, ov_name))

    sb = samples_map.get((date_str, site, imu_u))
    if sb:
        did, dname, _cnt = sb
        real_name = dogs_by_id.get(did, {}).get("name") or dname
        if real_name:
            return (real_name, "samples", did)

    if site == "yingpeng" and date_str < _LEGACY_YINGPENG_4IMU_CUTOFF and imu_u in _LEGACY_YINGPENG_4IMU_MAP:
        dname = _LEGACY_YINGPENG_4IMU_MAP[imu_u]
        return (dname, "legacy_default", _find_dog_id_by_name(dogs_by_id, site, dname))

    dname = idx.name(imu_u, site=site, date_str=date_str)
    if dname:
        return (dname, "profile_default", _find_dog_id_by_name(dogs_by_id, site, dname))
    return (f"未关联·{imu_u}", "unbound", None)


def resolve_default_imu_dog(
    date_str: str,
    site: str,
    imu_id: str,
    idx: Any,
    dogs_by_id: dict[int, dict[str, Any]],
) -> tuple[str | None, int | None]:
    """仅看默认规则（早期影棚4项圈 + 狗档案默认），用于在 UI 中提示默认归属。"""
    imu_u = imu_id.strip().upper()
    if site == "yingpeng" and date_str < _LEGACY_YINGPENG_4IMU_CUTOFF and imu_u in _LEGACY_YINGPENG_4IMU_MAP:
        dn = _LEGACY_YINGPENG_4IMU_MAP[imu_u]
        return dn, _find_dog_id_by_name(dogs_by_id, site, dn)
    dn = idx.name(imu_u, site=site, date_str=date_str)
    if dn:
        return dn, _find_dog_id_by_name(dogs_by_id, site, dn)
    return None, None


def invalidate_day_delivery_caches(date_str: str, site: str) -> int:
    """删除某天某场地所有模型的交付缓存文件，并刷新跨进程绑定版本号与护理缓存。"""
    removed = 0
    for folder in (CACHE_DIR, CACHE_DIR / "dogs"):
        if not folder.is_dir():
            continue
        try:
            for p in folder.glob(f"{date_str}_{site}_*.json"):
                try:
                    p.unlink(missing_ok=True)
                    removed += 1
                except OSError:
                    pass
        except OSError:
            pass
    bump_binding_epoch()
    try:
        from app.services.care_sequence_service import invalidate_care_cache
        invalidate_care_cache()
    except Exception:
        pass
    return removed


async def get_day_imu_bindings_detail(db: AsyncSession, date_str: str, site: str) -> dict[str, Any]:
    """查询某天某场地所有实际存在的项圈、当前关联狗狗、关联来源、样本表数量与候选狗狗列表。"""
    from collections import Counter
    from sqlalchemy import text as _sql_text

    dpaths = _day_dirs_for(date_str, site)
    idx = await dog_index(db)
    samples_map, dogs_by_id = await get_samples_imu_bindings(db)
    overrides_map = load_imu_overrides_sync()

    csv_counts: Counter[str] = Counter()
    for dpath in dpaths:
        parsed_dir = _parse_dir_dates_site(dpath.name)
        is_rng = bool(parsed_dir and parsed_dir[2])
        for num in _imu_files_of(dpath, date_str, is_rng):
            csv_counts[f"IMU{num}"] += 1

    # 统计 samples 表中该日该场地各 IMU 的样本总数与已绑定数
    sample_tot_by_imu: Counter[str] = Counter()
    sample_bound_by_imu: dict[str, Counter[int]] = {}
    s_rows = (await db.execute(
        _sql_text("SELECT id, sample_code, session_date, video_cam1_path, imu_csv_path, dog_id FROM samples WHERE session_date = :dt"),
        {"dt": date_str},
    )).fetchall()
    for r in s_rows:
        d_iso, r_site, imu_u = extract_sample_date_site_imu(
            r.sample_code, r.session_date, r.video_cam1_path, r.imu_csv_path
        )
        if d_iso == date_str and r_site == site and imu_u:
            sample_tot_by_imu[imu_u] += 1
            if r.dog_id is not None:
                sample_bound_by_imu.setdefault(imu_u, Counter())[int(r.dog_id)] += 1

    all_imus = sorted(
        set(csv_counts.keys()) | set(sample_tot_by_imu.keys()),
        key=lambda x: int(x[3:]) if x[3:].isdigit() else 999,
    )
    items: list[dict[str, Any]] = []
    for imu_u in all_imus:
        dog_name, src, dog_id = resolve_imu_dog_name(
            date_str, site, imu_u, idx, samples_map, overrides_map, dogs_by_id
        )
        def_name, def_id = resolve_default_imu_dog(date_str, site, imu_u, idx, dogs_by_id)
        bc = sample_bound_by_imu.get(imu_u) or Counter()
        mixed = len(bc) > 1
        items.append({
            "imu": imu_u,
            "csv_count": csv_counts.get(imu_u, 0),
            "sample_count": sample_tot_by_imu.get(imu_u, 0),
            "bound_sample_count": sum(bc.values()),
            "mixed_samples": mixed,
            "dog_id": dog_id,
            "dog_name": None if src == "unbound" else dog_name,
            "display_name": dog_name,
            "unbound": src == "unbound",
            "source": src,
            "default_dog_id": def_id,
            "default_dog_name": def_name,
        })

    # 候选狗：本场地优先，再排其他场地
    cand_dogs = sorted(
        dogs_by_id.values(),
        key=lambda d: (0 if d["site_key"] == site else 1, d["id"]),
    )
    return {
        "date": date_str,
        "site": site,
        "items": items,
        "dogs": cand_dogs,
    }


async def list_available_days(db: AsyncSession, limit: int = 30, model: str = "v11_micro_kd61_b045") -> list[dict[str, Any]]:
    _check_binding_epoch()
    _ck = (limit, model)
    _now = time.time()
    _hit = _DAYS_LIST_CACHE.get(_ck)
    if _hit and (_now - _hit[0]) < 120.0:
        return _hit[1]
    res = await _list_available_days_uncached(db, limit=limit, model=model)
    _DAYS_LIST_CACHE[_ck] = (time.time(), res)
    return res


def _scan_raw_days_sync(limit: int) -> tuple[list[tuple[str, str, str, list[str]]], set[str], set[str]] | None:
    """在独立线程中扫描 NAS raw 目录和缓存目录，避免 SMB I/O 堵塞时卡死 FastAPI 主事件循环。"""
    raw_root = Path(settings.nas_root) / "data_raw"
    if not raw_root.is_dir():
        return None
    grouped: dict[tuple[str, str], list[tuple[Path, bool]]] = {}
    for entry in raw_root.iterdir():
        if not entry.is_dir():
            continue
        parsed = _parse_dir_dates_site(entry.name)
        if not parsed:
            continue
        dates, site, is_rng = parsed
        for date_iso in dates:
            grouped.setdefault((date_iso, site), []).append((entry, is_rng))

    keys_sorted = sorted(grouped.keys(), reverse=True)

    def _names(p: Path) -> set[str]:
        try:
            with os.scandir(p) as it:
                return {e.name for e in it}
        except OSError:
            return set()

    day_cache_names = _names(CACHE_DIR)
    dog_cache_names = _names(CACHE_DIR / "dogs")
    scanned: list[tuple[str, str, str, list[str]]] = []
    for date_iso, site in keys_sorted[:limit]:
        dir_items = sorted(grouped[(date_iso, site)], key=lambda x: x[0].name)
        nums_all: list[str] = []
        dnames: list[str] = []
        for dp, is_rng in dir_items:
            dnames.append(dp.name)
            nums_all.extend(_imu_files_of(dp, date_iso, is_rng))
        if nums_all:
            scanned.append((date_iso, site, "+".join(dnames), nums_all))
    return scanned, day_cache_names, dog_cache_names


async def _list_available_days_uncached(db: AsyncSession, limit: int = 30, model: str = "v11_micro_kd61_b045") -> list[dict[str, Any]]:
    idx = await dog_index(db)
    samples_bind_map, dogs_by_id = await get_samples_imu_bindings(db)
    overrides_map = await asyncio.to_thread(load_imu_overrides_sync)
    _rnow = time.time()
    _rhit = _RAW_SCAN_CACHE.get(limit)
    if _rhit and (_rnow - _rhit[0]) < 120.0:
        scan_res = _rhit[1]
    else:
        scan_res = await asyncio.to_thread(_scan_raw_days_sync, limit)
        if scan_res is not None:
            _RAW_SCAN_CACHE[limit] = (time.time(), scan_res)
    if scan_res is None:
        return []
    scanned, day_cache_names, dog_cache_names = scan_res

    out: list[dict[str, Any]] = []
    for date_iso, site, dir_name, imu_nums in scanned:
        dog_imus: dict[str, set[str]] = {}
        dog_csvs: dict[str, int] = {}
        csv_count = 0
        for imu_num in imu_nums:
            csv_count += 1
            imu_id = f"IMU{imu_num}"
            dog_name, _bsrc, _bdid = resolve_imu_dog_name(
                date_iso, site, imu_id, idx, samples_bind_map, overrides_map, dogs_by_id
            )
            dog_imus.setdefault(dog_name, set()).add(imu_id)
            dog_csvs[dog_name] = dog_csvs.get(dog_name, 0) + 1
        if csv_count == 0:
            continue
        # Check cached dogs for default config (train82 + bridge_short + ckpt)
        day_cached_all = f"{date_iso}_{site}_{model}_bridge_short_ckpt_{POST_VER}.json" in day_cache_names
        dogs_list = []
        cached_dogs = 0
        for dn, imus in sorted(dog_imus.items()):
            d_cached = day_cached_all or f"{date_iso}_{site}_{dn}_{model}_bridge_short_ckpt_{POST_VER}.json" in dog_cache_names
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
            "dir_name": dir_name,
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
    feats: dict[str, dict[int, tuple]] | None = None,
    day_start: int = 0,
) -> list[dict[str, Any]]:
    """与 GR5515 板端 tm_post.c 完全一致的三级状态吸收（消除双项圈融合/整点切文件产生的短碎片）：
    Stage 1: 未佩戴(0) < 120s -> 静止/休息(1)，合并相邻同类段（<=1s）
    Stage 2: 活动(2) < 15s -> 静止/休息(1)，合并相邻同类段（<=1s）
    Stage 3: 静止/休息(1) < 30s -> 活动(2)，合并相邻同类段（<=1s）
    抓挠(3) 不受影响。
    """
    def _pass(items: list[dict[str, Any]], src_cls: int, dst_cls: int, min_s: float) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        n_it = len(items)
        for idx, it in enumerate(items):
            r = dict(it)
            dur = r["end_s"] - r["start_s"]
            if min_s > 0 and r["cls"] == src_cls and dur < min_s:
                if src_cls == 1 and dst_cls == 2:
                    prev_c = items[idx - 1]["cls"] if idx > 0 else None
                    next_c = items[idx + 1]["cls"] if idx + 1 < n_it else None
                    # 夹在未佩戴中间的短静止（如桌面微震），归回未佩戴，绝不改成活动
                    if (prev_c == 0 and next_c in (0, None)) or (next_c == 0 and prev_c in (0, None)):
                        r["cls"] = 0
                    else:
                        r["cls"] = dst_cls
                else:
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

    # 第 0 步同板上 tm_post still_blip_ms：活动里的短停顿先算活动，再做后面三步
    cur = _pass(runs, 1, 2, STILL_BLIP_S)
    cur = _pass(cur, 0, 1, notworn_min_s)
    cur = _pass(cur, 2, 1, active_min_s)
    cur = _pass(cur, 1, 2, still_min_s)
    # 兜底：若单文件 tm_post 先把夹在未佩戴中间的 <30s 桌面微震静止(1)改成了活动(2)，
    # 用 10s 原始加速度特征复核：全程 std<0.007g 且 朝向变化<0.5°（完全没动）→ 归回未佩戴(0)
    if feats and still_min_s > 0:
        cleaned: list[dict[str, Any]] = []
        n_c = len(cur)
        for idx, it in enumerate(cur):
            r = dict(it)
            dur = r["end_s"] - r["start_s"]
            prev_c = cur[idx - 1]["cls"] if idx > 0 else None
            next_c = cur[idx + 1]["cls"] if idx + 1 < n_c else None
            if r["cls"] == 2 and dur <= max(still_min_s, 60.0):
                s_imu = r.get("source_imu") or ""
                fmap = feats.get(s_imu)
                if fmap:
                    b0 = int((day_start + r["start_s"]) // SLEEP_BIN_S) * SLEEP_BIN_S
                    b1 = int((day_start + r["end_s"]) // SLEEP_BIN_S) * SLEEP_BIN_S
                    vals = [fmap[b] for b in range(b0, b1 + SLEEP_BIN_S, SLEEP_BIN_S) if b in fmap]
                    if vals and max(v[0] for v in vals) < 0.007 and max(v[1] for v in vals) < 0.5:
                        if (prev_c == 0 and next_c in (0, None)) or (next_c == 0 and prev_c in (0, None)):
                            r["cls"] = 0
                        else:
                            r["cls"] = 1
            if cleaned and cleaned[-1]["cls"] == r["cls"] and r["start_s"] <= cleaned[-1]["end_s"] + 1:
                m = cleaned[-1]
                d1, d2 = m["end_s"] - m["start_s"], r["end_s"] - r["start_s"]
                m["conf"] = (m["conf"] * d1 + r["conf"] * d2) / max(1, d1 + d2)
                m["end_s"] = max(m["end_s"], r["end_s"])
            else:
                cleaned.append(r)
        cur = cleaned
    return cur


def _orient_drift_deg(feats: dict[int, tuple] | None, a_ts: float, b_ts: float) -> float | None:
    """[a_ts, b_ts) 里 10 s 小格平均重力方向，离第一格最远偏了几度；可判的格不到一半返回 None。"""
    if not feats:
        return None
    import math
    bs = SLEEP_BIN_S
    grid = range(int((a_ts + bs - 1) // bs * bs), int(b_ts // bs * bs) - bs + 1, bs)
    vs = [feats[m][2:5] for m in grid if m in feats and len(feats[m]) >= 5]
    if not grid or len(vs) < 0.5 * len(grid) or len(vs) < 2:
        return None
    def unit(v):
        n = math.sqrt(sum(x * x for x in v)) or 1e-9
        return [x / n for x in v]
    v0 = unit(vs[0])
    return max(math.degrees(math.acos(max(-1.0, min(1.0, sum(x * y for x, y in zip(v0, unit(v))))))) for v in vs)


def _short_notworn_to_rest(runs: list[dict[str, Any]], max_s: float,
                           feats: dict[str, dict[int, tuple]] | None = None, day_start: int = 0) -> list[dict[str, Any]]:
    """短暂的「未佩戴」其实是戴着趴着不动 → 静止/休息，再合并相邻同类段。

    戴着趴着一动不动时，项圈加速度波动跟摘下放桌上一样（都 ~0.0006g），动作门分不开。
    真摘下来（充电）一般几小时；所以一组未佩戴总共不到 max_s、而且这组前后最近的真实状态
    都是戴着的（静止/活动/抓挠），就改成休息。

    「一组」= 中间只隔着断档（采集没录到）的相邻几段未佩戴，断档本身不计时长：
    断档是采集电脑/录像停了，跟狗戴没戴无关。巴利 12-07：活动 → 未佩戴 222 s → 断档 74 min
    → 未佩戴 123 s → 活动；以前要求前后紧挨着，被断档挡住，两段都留成了未佩戴。
    整点切文件那 ~1 s 的缝同理（巴利 12-05 00:55~01:00）。
    挨着一天开头/结尾的不改——那边看不到前后是什么状态，分不清是不是真摘了。"""
    if max_s <= 0:
        return runs
    out = [dict(r) for r in runs]
    i = 0
    n = len(out)
    while i < n:
        if out[i]["cls"] != 0:
            i += 1
            continue
        j = i
        while j + 1 < n and out[j + 1]["cls"] == 0:
            j += 1
        total = sum(out[k]["end_s"] - out[k]["start_s"] for k in range(i, j + 1))
        worn_both = i > 0 and j < n - 1 and out[i - 1]["cls"] in (1, 2, 3) and out[j + 1]["cls"] in (1, 2, 3)
        ok = worn_both and total < max_s
        matched_imu = None
        if worn_both and not ok and total < MID_NOTWORN_S and feats:
            # 10~30 分钟：看朝向漂移（≥0.2°）或 10s 核心中位波动（≥0.00090g，熟睡呼吸起伏 vs 平放底噪 ~0.0006g）
            # 双项圈融合时，若另一只闲置在桌上的项圈恰好排在前面，out[k]["source_imu"] 会指向桌上那只；
            # 因此优先检查前后正在佩戴的项圈（out[i-1]/out[j+1]）及本段 source_imu。
            cand_imus: list[str] = []
            for s in [out[i - 1].get("source_imu"), out[j + 1].get("source_imu"), *(out[k].get("source_imu") for k in range(i, j + 1))]:
                if s and s != "bridged" and s in feats and s not in cand_imus:
                    cand_imus.append(s)
            for c_imu in cand_imus:
                fmap = feats.get(c_imu)
                if not fmap:
                    continue
                grp_drift = _orient_drift_deg(fmap, day_start + out[i]["start_s"], day_start + out[j]["end_s"])
                if grp_drift is not None and grp_drift >= MID_NOTWORN_DRIFT_DEG:
                    ok = True
                    matched_imu = c_imu
                    break
                for k in range(i, j + 1):
                    ts0, ts1 = day_start + out[k]["start_s"], day_start + out[k]["end_s"]
                    drift = _orient_drift_deg(fmap, ts0, ts1)
                    b0 = int(ts0 // SLEEP_BIN_S) * SLEEP_BIN_S + SLEEP_BIN_S
                    b1 = int(ts1 // SLEEP_BIN_S) * SLEEP_BIN_S - SLEEP_BIN_S
                    if b1 < b0:
                        b0 = int(ts0 // SLEEP_BIN_S) * SLEEP_BIN_S
                        b1 = int(ts1 // SLEEP_BIN_S) * SLEEP_BIN_S
                    stds = sorted(fmap[b][0] for b in range(b0, b1 + SLEEP_BIN_S, SLEEP_BIN_S) if b in fmap)
                    med_std = stds[len(stds) // 2] if stds else None
                    if (drift is not None and drift >= MID_NOTWORN_DRIFT_DEG) or (med_std is not None and med_std >= MID_NOTWORN_STD_G):
                        ok = True
                        matched_imu = c_imu
                        break
                if ok:
                    break
        if ok:
            for k in range(i, j + 1):
                out[k]["cls"] = 1
                if matched_imu:
                    out[k]["source_imu"] = matched_imu
        i = j + 1
    merged: list[dict[str, Any]] = []
    for r in out:
        if merged and merged[-1]["cls"] == r["cls"] and merged[-1]["end_s"] == r["start_s"]:
            m = merged[-1]
            d1, d2 = m["end_s"] - m["start_s"], r["end_s"] - r["start_s"]
            m["conf"] = (m["conf"] * d1 + r["conf"] * d2) / max(1, d1 + d2)
            m["end_s"] = r["end_s"]
            if m["interpolated"] and not r["interpolated"]:
                m["interpolated"], m["source_imu"] = False, r["source_imu"]
        else:
            merged.append(r)
    return merged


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
    board_post: bool = True,
    bin_feats: dict[str, dict[int, tuple]] | None = None,
) -> dict[str, Any]:
    """把同一只狗的多个 WitMotion 项圈（轮换佩戴）合并成 1 个虚拟自制项圈的 24h 事件流。
    board_post=False：服务端模型对照用，片段已经过它自己的后处理（稳定版 v2 等），不再套板端的三级吸收"""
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

    # 合并相邻同类段。桥接出来的那一小段要并进前后的真实段里：以前按 interpolated 分开，
    # 整点切文件留下的 1 s 空洞被桥接成单独 1 s 的「未佩戴」，下一步状态吸收把它
    # （<120 s 未佩戴 → 静止，<30 s 静止 → 活动）变成了夹在两段未佩戴中间的「1 s 活动」，
    # 还把一整段未佩戴切成两段、重新从 120 s 检查点算起。板子是连续跑的，不会有这种缝。
    # 只要有一部分是真实数据，合并后就算真实段（断档统计另外在 coverage 里报）
    merged: list[dict[str, Any]] = []
    for r in filled_runs:
        if (
            merged
            and merged[-1]["cls"] == r["cls"]
            and merged[-1]["end_s"] == r["start_s"]
        ):
            m = merged[-1]
            d1 = m["end_s"] - m["start_s"]
            d2 = r["end_s"] - r["start_s"]
            m["conf"] = (m["conf"] * d1 + r["conf"] * d2) / max(1, d1 + d2)
            m["end_s"] = r["end_s"]
            if m["interpolated"] and not r["interpolated"]:
                m["interpolated"] = False
                m["source_imu"] = r["source_imu"]
        else:
            merged.append(dict(r))

    # 戴着趴着一动不动：项圈被压住、呼吸带不起来，波动掉到跟平放桌上一样（~0.0009g），
    # 动作门判成未佩戴（奥迪 12-01 16:48 / 17:13，视频确认是戴着趴着）。
    # 真摘下来充电一般几小时；前后都是戴着的状态、又不到 10 分钟（10~30 分钟要朝向在漂）的未佩戴 → 算静止/休息
    merged = _short_notworn_to_rest(merged, SHORT_NOTWORN_S, feats=bin_feats, day_start=day_start)

    # 双项圈融合后再走一遍板端同款三级状态吸收（120s 未佩戴 / 15s 活动 / 30s 静止）
    if board_post:
        merged = _board_state_absorb(merged, notworn_min_s=120.0, active_min_s=ACTIVE_MIN_S, still_min_s=30.0, feats=bin_feats, day_start=day_start)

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


def _minute_std(paths: list[Path], imus: list[str]) -> dict[str, dict[int, tuple[float, float]]]:
    """每个项圈每 SLEEP_BIN_S 秒的 |a| 标准差（g）。key = 该格起点的 Unix 秒（北京时间墙钟，同 _parse_ts_sec）。
    一格里样本不到一半的不算（断连）。

    用 10 s 小格而不是 1 分钟：睡眠里翻身、抖一下只有几秒，按分钟算的话那一整分钟都变「不安静」
    （奥迪 12-01 19:32–20:06 有 9 分钟因此不过，整段 33 min 判不成睡眠）。"""
    import numpy as np
    import pandas as pd

    out: dict[str, dict[int, tuple[float, float]]] = {}
    for p, imu in zip(paths, imus):
        out.setdefault(imu, {}).update(_bin_feats_file(p))
    return out


def _bin_feats_file(p: Path) -> dict[int, tuple[float, float]]:
    """一个文件的 10 s 小格特征 {格起点: (|a| 标准差, 朝向变化°)}。单独拆出来，好丢进进程池并行。"""
    import numpy as np
    import pandas as pd

    # 只用加速度：自己的板子（SC7U22）只有三轴加速度，没有陀螺仪；兼容早期 UTF-8 BOM 与 pc_ms 毫秒列
    try:
        df = pd.read_csv(
            p,
            encoding="utf-8-sig",
            usecols=lambda c: str(c).strip() in ("timestamp", "pc_ms", "acc_x", "acc_y", "acc_z"),
        )
    except Exception:
        return {}
    if df.empty or not {"acc_x", "acc_y", "acc_z"}.issubset(df.columns):
        return {}
    if "timestamp" in df.columns:
        ts = pd.to_datetime(df["timestamp"], errors="coerce")
        sec = (ts - pd.Timestamp("1970-01-01")).dt.total_seconds() - 8 * 3600  # 墙钟(+8) → Unix
    elif "pc_ms" in df.columns:
        sec = pd.to_numeric(df["pc_ms"], errors="coerce") / 1000.0
    else:
        return {}
    if True:
        # 坏文件里会混进空字节（bolangwang 11-10 有一行是 '0.2\x00\x00…'），astype(float) 整个报错、
        # 连带当天所有狗的睡眠都算不出来；读不成数的当缺值，后面 dropna 丢掉
        ax, ay, az = (pd.to_numeric(df[c], errors="coerce") for c in ("acc_x", "acc_y", "acc_z"))
        a = np.sqrt(ax ** 2 + ay ** 2 + az ** 2)
        mkey = (sec // SLEEP_BIN_S * SLEEP_BIN_S).to_numpy(dtype=float)
        g = pd.DataFrame({"m": mkey, "a": a.to_numpy(), "x": ax.to_numpy(), "y": ay.to_numpy(), "z": az.to_numpy()}) \
            .dropna().groupby("m").agg(std=("a", "std"), count=("a", "count"), x=("x", "mean"), y=("y", "mean"), z=("z", "mean"))
        med_n = float(g["count"].median()) if len(g) else 0.0
        g = g[g["count"] >= med_n * 0.5]
        # 朝向变化：这 10 s 的平均重力方向跟上一个 10 s 差了几度。睡着头不动 ≤0.4°；醒着趴着转头、晃头 ~1.8°
        v = g[["x", "y", "z"]].to_numpy()
        v = v / np.maximum(np.linalg.norm(v, axis=1, keepdims=True), 1e-9)
        tilt = np.full(len(v), np.nan)
        if len(v) > 1:
            consecutive = np.diff(g.index.to_numpy()) == SLEEP_BIN_S
            dots = np.clip((v[1:] * v[:-1]).sum(axis=1), -1.0, 1.0)
            tilt[1:] = np.where(consecutive, np.degrees(np.arccos(dots)), np.nan)
        # 前一格缺数据就不算朝向变化
        # (波动, 朝向变化°, 平均方向 x, y, z)：后三个给「10~30 分钟未佩戴」看朝向有没有漂
        return {int(m): (float(s), 0.0 if np.isnan(t) else float(t), float(x), float(y), float(z))
                for m, s, t, x, y, z in zip(g.index, g["std"], tilt, g["x"], g["y"], g["z"])}


_SLEEP_POOL = None
_SLEEP_POOL_LOCK = _threading.Lock()


def _sleep_pool():
    """睡眠特征的进程池（读 CSV + pandas 分组是 CPU 活，线程被 GIL 卡住）。
    白天要给标注留资源，默认 8 个进程；SLEEP_FEAT_WORKERS 可调"""
    global _SLEEP_POOL
    with _SLEEP_POOL_LOCK:
        if _SLEEP_POOL is None:
            import multiprocessing as mp
            from concurrent.futures import ProcessPoolExecutor
            _SLEEP_POOL = ProcessPoolExecutor(
                max_workers=int(os.environ.get("SLEEP_FEAT_WORKERS", "8")),
                mp_context=mp.get_context("forkserver"))
        return _SLEEP_POOL


async def _sleep_feats_parallel(files: list[tuple[str, Path]]) -> dict[str, dict[int, tuple[float, float]]]:
    """所有项圈的所有文件一起并行算，按项圈合起来。进程池出问题就退回单线程顺序算"""
    loop = asyncio.get_running_loop()
    try:
        pool = _sleep_pool()
        parts = await asyncio.gather(*[loop.run_in_executor(pool, _bin_feats_file, p) for _imu, p in files])
    except Exception:
        global _SLEEP_POOL
        _SLEEP_POOL = None
        return await asyncio.to_thread(_minute_std, [p for _i, p in files], [i for i, _p in files])
    out: dict[str, dict[int, tuple[float, float]]] = {}
    for (imu, _p), d in zip(files, parts):
        out.setdefault(imu, {}).update(d)
    return out


def _annotate_sleep(dog_obj: dict[str, Any], mstd: dict[str, dict[int, tuple[float, float]]]) -> None:
    """给「静止/休息」打睡眠标志（只是附加字段 sleep，不改 0x09 类别）。

    一段连续休息（0x09 切开的接回去，中间醒一下又趴回去的也拼上）同时满足才算睡眠：
      · 总长 ≥ SLEEP_MIN_S（3 分钟）
      · 有数据的 10 s 小格 ≥ 90%
      · ≥ SLEEP_QUIET_FRAC（80%）的小格「安静」：波动 ≤ SLEEP_STD_G（0.010g）且朝向变化 ≤ SLEEP_TILT_DEG（1°/10 s）
        ——睡着头不动；醒着趴着会转头、晃头，重力方向一直在变。只用加速度，板子上也能算
    """
    evs = dog_obj.get("events") or []
    # 拼连续休息：0x09 按 30 min 切开的接回去；中间夹的短暂动作（翻身、挠两下）
    # 不算醒，前后休息拼成一段（小动作本身不标睡眠）。未佩戴 / 断档 / 长活动才把它断开
    # 两段休息之间的活动/抓挠**加起来** ≤ SLEEP_WAKE_GAP_S 秒就算没醒透（翻身、挠两下又趴回去），
    # 前后拼成一段。例：奥迪 12-01 23:32:49 挠了 10 s、动了 40 s，23:33:38 又完全趴下——
    # 以前那 148 s 单独算、不满 10 min，标不上睡眠
    runs: list[list[dict[str, Any]]] = []
    open_run = False
    last_end = None
    wake_s = 0.0
    for ev in evs:
        ev["sleep"] = False
        end = ev["start_ts"] + ev["duration_s"]
        contiguous = last_end is not None and ev["start_ts"] <= last_end + 1
        if ev["class_id"] == 1:
            if open_run and contiguous:
                runs[-1].append(ev)
            else:
                runs.append([ev])
            open_run = True
            wake_s = 0.0
        elif open_run and contiguous and ev["class_id"] in (2, 3) and wake_s + ev["duration_s"] <= SLEEP_WAKE_GAP_S:
            wake_s += ev["duration_s"]
        else:
            open_run = False
        last_end = end
    sleep_s = 0.0
    for run in runs:
        a = run[0]["start_ts"]
        b = run[-1]["start_ts"] + run[-1]["duration_s"]
        span = b - a
        rest_total = sum(e["duration_s"] for e in run)
        # 合并紧挨着的 0x09 切段，算簇内最长一段连续无打断的静止时长
        max_cont_rest = 0.0
        cur_cont = 0.0
        prev_end = None
        for e in run:
            if prev_end is not None and e["start_ts"] <= prev_end + 1:
                cur_cont += e["duration_s"]
            else:
                cur_cont = e["duration_s"]
            if cur_cont > max_cont_rest:
                max_cont_rest = cur_cont
            prev_end = e["start_ts"] + e["duration_s"]
        # 真睡眠必须同时满足：纯静止总长 >= 3min、静止占跨度 >= 75%、且至少有一段连续静止 >= 2min
        # （排除醒着「动 1 分钟、趴 1 分钟」被 90s 缝串成伪睡眠，如 lulu 12-08 11:05~11:13）
        if rest_total < SLEEP_MIN_S or span <= 0 or (rest_total / span) < 0.75 or max_cont_rest < 120.0:
            continue
        # 整段只管「够长」；安静不安静**逐个休息片段**判。整段一起算的话，刚趴下还在调整姿势的
        # 那几十秒会把后面睡熟的部分一起拖下去（奥迪 12-01 19:02:51 1.4°/s 拖累 19:04:21 0.3°/s）
        bs = SLEEP_BIN_S

        def quiet_frac(e: dict[str, Any]) -> float | None:
            """片段里整格落在片段内的 10 s 小格，有多少比例「安静」；没有可判的小格返回 None。"""
            s0, s1 = e["start_ts"], e["start_ts"] + e["duration_s"]
            grid = list(range(int((s0 + bs - 1) // bs * bs), int(s1 // bs * bs) - bs + 1, bs))
            vals = []
            for m in grid:
                src = e.get("source_imu") or ""
                cands = [mstd[src][m]] if src in mstd and m in mstd[src] else [d[m] for d in mstd.values() if m in d]
                if cands:
                    vals.append(min(cands))
            if not grid or len(vals) < 0.9 * len(grid):
                return None
            # 安静 = 波动小（只剩呼吸）且头不动（朝向几乎不变）。醒着趴着晃头的波动可能比深呼吸的睡眠还小
            # （奥迪 12-01 20:28:57 醒 0.0042g vs 16:15:13 睡 0.0068g），但朝向变化差得很开（1.8° vs ≤0.4°）
            return sum(1 for sd, tl, *_ in vals if sd <= SLEEP_STD_G and tl <= SLEEP_TILT_DEG) / len(vals)

        fr = [quiet_frac(e) for e in run]
        known = [(f, e["duration_s"]) for f, e in zip(fr, run) if f is not None]
        if not known:
            continue
        # 太短判不了的小片段（<20 s）跟着整段走：整段按时长加权够安静就算
        run_ok = sum(f * d for f, d in known) / sum(d for _f, d in known) >= SLEEP_QUIET_FRAC
        for ev, f in zip(run, fr):
            if (f is not None and f >= SLEEP_QUIET_FRAC) or (f is None and run_ok):
                ev["sleep"] = True
                sleep_s += ev["duration_s"]
    dog_obj["summary"]["sleep_s"] = round(sleep_s, 1)


_FRAG_TS_RE = re.compile(r"_(\d{8})_(\d{2})\d{4,7}_", re.IGNORECASE)


def _coalesce_fragment_csvs_sync(date_str: str, site: str, imu_id: str, rel_paths: list[str]) -> list[str]:
    """当某路 IMU 单日包含大量 10s 级短碎片 CSV（如 2026_8_9 / 2026_8_10 数千个 10s 文件，单文件不足 M2M 16s 窗口）时，
    按小时无损拼接去重为整点连续 CSV 并缓存在 data_raw/_merged_hourly/{date}_{site}/ 下。"""
    if len(rel_paths) <= 80:
        return rel_paths
    nas_root = Path(settings.nas_root)
    out_dir = nas_root / "data_raw" / "_merged_hourly" / f"{date_str}_{site}"
    out_dir.mkdir(parents=True, exist_ok=True)
    ymd = date_str.replace("-", "")
    by_hr: dict[str, list[str]] = {}
    for rp in sorted(rel_paths):
        m = _FRAG_TS_RE.search(Path(rp).name)
        hr = m.group(2) if m else "00"
        by_hr.setdefault(hr, []).append(rp)

    merged_rels: list[str] = []
    is_16hz = any("16hz" in rp.lower() for rp in rel_paths[:10])
    suf = "resampled16hz" if is_16hz else "raw"
    for hr, hr_paths in sorted(by_hr.items()):
        if len(hr_paths) <= 3:
            merged_rels.extend(hr_paths)
            continue
        out_name = f"multicam_{ymd}_{hr}0000000_{imu_id.lower()}_{suf}.csv"
        out_fp = out_dir / out_name
        if not out_fp.exists() or out_fp.stat().st_size < 128:
            header_line: str | None = None
            seen_ts: set[str] = set()
            data_rows: list[tuple[str, str]] = []
            for rp in hr_paths:
                fp = nas_root / rp
                try:
                    with open(fp, "r", encoding="utf-8-sig", errors="ignore") as fh:
                        hdr = fh.readline()
                        if not hdr:
                            continue
                        if header_line is None:
                            header_line = hdr.strip()
                        for ln in fh:
                            s = ln.strip()
                            if not s:
                                continue
                            t_col = s.split(",", 1)[0]
                            if t_col in seen_ts:
                                continue
                            seen_ts.add(t_col)
                            data_rows.append((t_col, s))
                except OSError:
                    continue
            if header_line and data_rows:
                data_rows.sort(key=lambda x: x[0])
                tmp_fp = out_fp.with_suffix(".tmp")
                with open(tmp_fp, "w", encoding="utf-8") as out_fh:
                    out_fh.write(header_line + "\n")
                    for _, row_s in data_rows:
                        out_fh.write(row_s + "\n")
                os.replace(tmp_fp, out_fp)
            else:
                merged_rels.extend(hr_paths)
                continue
        merged_rels.append(f"data_raw/_merged_hourly/{date_str}_{site}/{out_name}")
    return merged_rels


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
    dpaths = _day_dirs_for(date_str, site)
    if not dpaths:
        raise ValueError(f"NAS 上找不到目录：{date_str} / {site}")

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    dog_cache_dir = CACHE_DIR / "dogs"
    dog_cache_dir.mkdir(parents=True, exist_ok=True)
    cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}_{POST_VER}"
    cache_file = CACHE_DIR / f"{date_str}_{site}_{cfg_suffix}.json"
    if not force and not dog_names and cache_file.exists():
        try:
            full = await asyncio.to_thread(_load_json_cached, cache_file)
            return {**full, "elapsed_s": 0.0}
        except Exception:
            pass

    # If full-day cache exists and user requested a subset of dogs, serve instantly from cache!
    if not force and dog_names and cache_file.exists():
        try:
            full = await asyncio.to_thread(_load_json_cached, cache_file)
            want_set = set(dog_names)
            sub_dogs = [d for d in (full.get("dogs") or []) if d.get("dog_name") in want_set]
            if len(sub_dogs) == len(want_set):
                return {**full, "dogs": sub_dogs, "elapsed_s": 0.0}
        except Exception:
            pass

    idx = await dog_index(db)
    samples_bind_map, dogs_by_id = await get_samples_imu_bindings(db)
    overrides_map = await asyncio.to_thread(load_imu_overrides_sync)
    want_dogs = set(dog_names) if dog_names else None

    # 1. 收集当天所有目标狗及其 IMU CSV；已按狗缓存且非 force 的直接复用，避免重复推理
    dog_imus: dict[str, set[str]] = {}
    dog_files: dict[str, list[tuple[str, str]]] = {}  # dog_name -> [(imu_id, rel_path)]
    for dpath in dpaths:
        parsed_dir = _parse_dir_dates_site(dpath.name)
        is_rng = bool(parsed_dir and parsed_dir[2])
        for f in sorted(dpath.iterdir()):
            if not f.is_file():
                continue
            if is_rng and not _file_matches_day_in_dir(f.name, date_str, True):
                continue
            im = _IMU_FILE_RE.search(f.name)
            if not im:
                continue
            imu_id = f"IMU{im.group(1)}"
            dog_name, _bsrc, _bdid = resolve_imu_dog_name(
                date_str, site, imu_id, idx, samples_bind_map, overrides_map, dogs_by_id
            )
            if want_dogs and dog_name not in want_dogs:
                continue
            dog_imus.setdefault(dog_name, set()).add(imu_id)
            dog_files.setdefault(dog_name, []).append((imu_id, f"data_raw/{dpath.name}/{f.name}"))

    if not dog_imus:
        raise ValueError(f"{date_str} ({site}) 没有找到匹配的 IMU 原始文件")

    # 若存在 10s 短碎片目录（如 2026-08-09 / 2026-08-10 数千小切片），按同狗同 IMU 自动合并为整点小时 CSV
    if any(len(v) > 80 for v in dog_files.values()):
        def _coalesce_all() -> dict[str, list[tuple[str, str]]]:
            new_map: dict[str, list[tuple[str, str]]] = {}
            for dn_k, pairs in dog_files.items():
                by_imu: dict[str, list[str]] = {}
                for im_k, rp_k in pairs:
                    by_imu.setdefault(im_k, []).append(rp_k)
                merged_pairs: list[tuple[str, str]] = []
                for im_k, rps in sorted(by_imu.items()):
                    for mrp in _coalesce_fragment_csvs_sync(date_str, site, im_k, rps):
                        merged_pairs.append((im_k, mrp))
                new_map[dn_k] = merged_pairs
            return new_map
        dog_files = await asyncio.to_thread(_coalesce_all)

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

    # 睡眠特征跟端侧推理同时算：推理在 GPU / edge 服务里，特征在本容器的进程池里，互不抢
    sleep_task = asyncio.create_task(_sleep_feats_parallel([
        (imu, Path(settings.nas_root) / rp)
        for dn in sorted(dog_imus.keys()) if dn not in cached_dog_map
        for imu, rp in dog_files.get(dn) or []
    ]))
    if items:
        if algo_client.is_srv(model):
            # 服务端模型对照（如 srv:train60@viterbi_strict）：label_service 的 sample_id 要整数，换成序号再映射回来
            srv_items = [{"sample_id": i, "path": it["path"]} for i, it in enumerate(items)]
            batch_res = await algo_client.infer_spec(srv_items, model)
            for e in batch_res:
                k = e.get("sample_id")
                if isinstance(k, int) and 0 <= k < len(items):
                    e["sample_id"] = items[k]["sample_id"]
        else:
            batch_res = await edge_client.infer_batch(items, model=model, post_mode="board", extra=WITMOTION_GATE)
        def _parse_batch_res_sync() -> tuple[int, int]:
            _ok = 0
            _err = 0
            for entry in batch_res:
                sid = str(entry.get("sample_id") or "")
                meta = item_meta.get(sid)
                if not meta:
                    continue
                dog_name, imu_id = meta
                if not entry.get("ok"):
                    _err += 1
                    continue
                _ok += 1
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
            return _ok, _err

        ok_files, err_files = await asyncio.to_thread(_parse_batch_res_sync)
    elapsed_s = round(time.time() - t0, 2)
    sleep_err = ""
    try:
        all_mstd = await sleep_task
    except Exception as e:  # 睡眠只是附加标志，算不出来不影响交付本身
        all_mstd, sleep_err = None, str(e)[:200]
    sleep_wait_s = round(time.time() - t0 - elapsed_s, 2)

    # 3. 按狗合并双项圈并写入单狗缓存（放进独立线程，绝不阻塞 FastAPI 主事件循环）
    def _merge_and_save_sync() -> dict[str, Any]:
        dogs_out: list[dict[str, Any]] = []
        for dn in sorted(dog_imus.keys()):
            if dn in cached_dog_map:
                dogs_out.append(cached_dog_map[dn])
                continue
            imus_sorted = sorted(list(dog_imus[dn]), key=lambda x: int(x[3:]) if x[3:].isdigit() else 0)
            mstd = None if all_mstd is None else {imu: all_mstd.get(imu, {}) for imu in imus_sorted}
            dog_obj = _merge_dog_day(
                date_str=date_str,
                dog_name=dn,
                imu_ids=imus_sorted,
                raw_segments=dog_raw_segs.get(dn) or [],
                gap_mode=gap_mode,
                slice_checkpoints=slice_checkpoints,
                board_post=not algo_client.is_srv(model),
                bin_feats=mstd,
            )
            if sleep_err:
                dog_obj["summary"]["sleep_error"] = sleep_err
            if mstd is not None:
                _annotate_sleep(dog_obj, mstd)
            if len(imus_sorted) > 1:
                per_imu: dict[str, Any] = {}
                for imu in imus_sorted:
                    one = _merge_dog_day(
                        date_str=date_str, dog_name=dn, imu_ids=[imu],
                        raw_segments=[sg for sg in dog_raw_segs.get(dn) or [] if sg.get("imu_id") == imu],
                        gap_mode="strict", slice_checkpoints=slice_checkpoints,
                        board_post=not algo_client.is_srv(model),
                        bin_feats=None if mstd is None else {imu: mstd.get(imu, {})},
                    )
                    if mstd is not None:
                        _annotate_sleep(one, {imu: mstd.get(imu, {})})
                    per_imu[imu] = {k: one[k] for k in ("coverage", "summary", "events")}
                dog_obj["per_imu"] = per_imu
            dc_file = dog_cache_dir / f"{date_str}_{site}_{dn}_{cfg_suffix}.json"
            tmp_d = dc_file.with_suffix(".tmp")
            tmp_d.write_text(json.dumps(dog_obj, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp_d, dc_file)
            dogs_out.append(dog_obj)

        _payload = {
            "schema_version": "0x09-app-delivery-v1",
            "date": date_str,
            "site": site,
            "model": model if algo_client.is_srv(model) else f"edge:{model}@board",
            "gap_mode": gap_mode,
            "slice_checkpoints": slice_checkpoints,
            "generated_at": datetime.now(TZ_CN).isoformat(),
            "elapsed_s": elapsed_s,
            "sleep_wait_s": sleep_wait_s,
            "source_files": {"total": len(items), "ok": ok_files, "error": err_files},
            "dogs": dogs_out,
        }
        if not want_dogs and not (len(items) > 0 and ok_files == 0 and err_files > 0):
            tmp = cache_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(_payload, ensure_ascii=False), encoding="utf-8")
            os.replace(tmp, cache_file)
            _DAYS_LIST_CACHE.clear()
            _RAW_SCAN_CACHE.clear()
        return _payload

    payload = await asyncio.to_thread(_merge_and_save_sync)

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


# ── 批量多日后台推理任务 & 批量导出（状态持久化到 NAS，跨容器/重启不丢） ───────
BATCH_STATE_FILE = CACHE_DIR / "batch_state.json"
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


def _save_batch_state() -> None:
    import os
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = BATCH_STATE_FILE.with_suffix(f".tmp.{os.getpid()}.{time.time_ns()}")
        tmp.write_text(json.dumps(_BATCH_STATE, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, BATCH_STATE_FILE)
    except Exception:
        pass


def _load_batch_state() -> dict[str, Any]:
    if BATCH_STATE_FILE.is_file():
        try:
            raw = json.loads(BATCH_STATE_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                merged = dict(_BATCH_STATE)
                merged.update(raw)
                return merged
        except Exception:
            pass
    return dict(_BATCH_STATE)


def get_batch_status() -> dict[str, Any]:
    st = _load_batch_state()
    if st.get("running") and st.get("started_at"):
        try:
            if time.time() - float(st["started_at"]) > 6 * 3600:
                st["running"] = False
                st["status"] = "timeout"
        except Exception:
            pass
    return st


async def run_batch_generate_bg(
    start_date: str,
    end_date: str,
    site: str = "__all",
    dates: list[str] | None = None,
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
        "params": {
            "start_date": start_date,
            "end_date": end_date,
            "site": site,
            "dates": dates,
            "model": model,
            "gap_mode": gap_mode,
            "dog_names": dog_names,
            "slice_checkpoints": slice_checkpoints,
            "force": force,
        },
    })
    _save_batch_state()
    try:
        async with SessionLocal() as db:
            all_days = await list_available_days(db, limit=365)
        date_set = set(dates) if dates else None
        targets = [
            d for d in all_days
            if (d["date"] in date_set if date_set is not None else (start_date <= d["date"] <= end_date))
            and (site == "__all" or d["site"] == site)
        ]
        targets.sort(key=lambda x: (x["date"], x["site"]))
        _BATCH_STATE["total"] = len(targets)
        _save_batch_state()
        if not targets:
            _BATCH_STATE.update({"running": False, "status": "done", "current": "所选日期范围内没有可用原始数据", "finished_at": round(time.time(), 1)})
            _save_batch_state()
            return

        for idx_i, item in enumerate(targets, 1):
            d_str, st_name = item["date"], item["site"]
            _BATCH_STATE["current"] = f"正在推理 {d_str} · {st_name} ({idx_i}/{len(targets)})..."
            _save_batch_state()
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
            _save_batch_state()

        _BATCH_STATE.update({
            "running": False,
            "status": "done",
            "current": f"批量推理完成：{len(targets)} 个日期/场地（失败 {len(_BATCH_STATE['errors'])}）",
            "finished_at": round(time.time(), 1),
        })
        _save_batch_state()
    except Exception as exc:
        _BATCH_STATE.update({
            "running": False,
            "status": "error",
            "current": f"批量推理异常：{exc}",
            "finished_at": round(time.time(), 1),
        })
        _save_batch_state()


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
    all_days = await list_available_days(db, limit=365)
    targets = [
        d for d in all_days
        if start_date <= d["date"] <= end_date and (site == "__all" or d["site"] == site)
    ]
    targets.sort(key=lambda x: (x["date"], x["site"]))
    if not targets:
        raise ValueError(f"{start_date} 到 {end_date} 范围内没有可用数据")

    want_dogs = set(dog_names) if dog_names else None
    cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}_{POST_VER}"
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
            {**{k: v for k, v in d.items() if k != "per_imu"}, "site": st_name}  # 单项圈视图不导出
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


# ---------------------------------------------------------------- 每日自动跑全部模型（默认前一天最新完整数据）
ALL_AUTO_DAILY_MODELS: list[str] = [
    "v11_micro_kd61_b045",
    "srv:edge_m2m_16s_3ax_mlgate_d48@viterbi_strict",
    "srv:edge_m2m_16s_3ax_mlgate_d32@viterbi_strict",
    "srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict",
    "srv:edge_m2m_16s_3ax_ssl_d32@viterbi_strict",
    "srv:srv_m2m_16s_6ax_mstcnpp@viterbi_strict",
    "srv:srv_m2m_16s_6ax_ens@viterbi_strict",
]
AUTO_DAILY_CONFIG_FILE = CACHE_DIR / "auto_daily_config.json"


def _cn_now() -> datetime:
    from datetime import timedelta, timezone
    try:
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo("Asia/Shanghai"))
    except Exception:
        return datetime.now(timezone(timedelta(hours=8)))


def yesterday_cn() -> str:
    from datetime import timedelta
    return (_cn_now().date() - timedelta(days=1)).isoformat()


def _auto_daily_defaults() -> dict[str, Any]:
    return {
        "enabled": False,
        "run_hour": 4,
        "run_minute": 30,
        "running": False,
        "trigger": "",
        "target_date": "",
        "total_models": len(ALL_AUTO_DAILY_MODELS),
        "done_models": 0,
        "current_model": "",
        "current_detail": "",
        "started_at": 0.0,
        "finished_at": 0.0,
        "last_run_date": "",
        "last_target_date": "",
        "last_run_at": "",
        "last_status": "",
        "last_summary": "",
        "last_errors": [],
    }


def get_auto_daily_config() -> dict[str, Any]:
    cfg = _auto_daily_defaults()
    if AUTO_DAILY_CONFIG_FILE.is_file():
        try:
            raw = json.loads(AUTO_DAILY_CONFIG_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cfg.update(raw)
        except Exception:
            pass
    cfg["total_models"] = len(ALL_AUTO_DAILY_MODELS)
    # 防卡死：超过 4 小时仍标记 running 视为异常中断，自动解锁
    if cfg.get("running") and cfg.get("started_at"):
        try:
            if time.time() - float(cfg["started_at"]) > 4 * 3600:
                cfg["running"] = False
                cfg["last_status"] = "timeout"
        except Exception:
            cfg["running"] = False
    return cfg


def save_auto_daily_config(patch: dict[str, Any]) -> dict[str, Any]:
    import os
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cfg = get_auto_daily_config()
    cfg.update(patch)
    cfg["total_models"] = len(ALL_AUTO_DAILY_MODELS)
    tmp = AUTO_DAILY_CONFIG_FILE.with_suffix(f".tmp.{os.getpid()}.{time.time_ns()}")
    tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, AUTO_DAILY_CONFIG_FILE)
    return cfg


async def run_auto_daily_all_models(
    target_date: str | None = None,
    dates: list[str] | None = None,
    trigger: str = "manual",
) -> dict[str, Any]:
    from app.db.session import SessionLocal

    cur = get_auto_daily_config()
    if cur.get("running"):
        return cur

    clean_dates = sorted({str(x).strip() for x in (dates or []) if str(x).strip()})
    if clean_dates:
        date_set = set(clean_dates)
        t_label = f"{clean_dates[0]} ~ {clean_dates[-1]}（{len(clean_dates)}天）" if len(clean_dates) > 1 else clean_dates[0]
        t_date = t_label
    else:
        t_date = (target_date or "").strip() or yesterday_cn()
        date_set = {t_date}
        t_label = t_date

    now_cn = _cn_now()
    today_str = now_cn.date().isoformat()
    save_auto_daily_config({
        "running": True,
        "trigger": trigger,
        "target_date": t_label,
        "done_models": 0,
        "total_models": len(ALL_AUTO_DAILY_MODELS),
        "current_model": "",
        "current_detail": f"正在扫描 {t_label} 可用数据...",
        "started_at": round(time.time(), 1),
        "finished_at": 0.0,
        "last_status": "running",
        "last_errors": [],
    })

    errors: list[str] = []
    try:
        async with SessionLocal() as db:
            all_days = await list_available_days(db, limit=365)
        targets = [d for d in all_days if d["date"] in date_set]
        targets.sort(key=lambda x: (x["date"], x["site"]))
        if not targets:
            patch = {
                "running": False,
                "current_model": "",
                "current_detail": f"{t_label} 暂无可用原始数据",
                "finished_at": round(time.time(), 1),
                "last_target_date": t_label,
                "last_run_at": _cn_now().strftime("%Y-%m-%d %H:%M:%S"),
                "last_status": "empty",
                "last_summary": f"{t_label} 暂无可用原始数据",
                "last_errors": [],
            }
            return save_auto_daily_config(patch)

        total_items = len(targets)
        for idx, m in enumerate(ALL_AUTO_DAILY_MODELS, 1):
            short_m = m.replace("srv:", "").split("@")[0]
            for s_idx, item in enumerate(targets, 1):
                d_str, st_name = item["date"], item["site"]
                save_auto_daily_config({
                    "current_model": m,
                    "current_detail": f"模型 {idx}/{len(ALL_AUTO_DAILY_MODELS)} ({short_m}) · {d_str} {st_name} ({s_idx}/{total_items})",
                })
                try:
                    async with SessionLocal() as db:
                        await generate_delivery(
                            db=db,
                            date_str=d_str,
                            site=st_name,
                            model=m,
                            gap_mode="bridge_short",
                            dog_names=None,
                            slice_checkpoints=True,
                            force=False,
                        )
                except Exception as exc:
                    errors.append(f"{short_m} {d_str} {st_name}: {exc}")
            save_auto_daily_config({"done_models": idx})

        status_val = "done" if not errors else "partial"
        summary = f"{t_label} 全部 {len(ALL_AUTO_DAILY_MODELS)} 个模型 × {total_items} 项完成" + (f"（失败 {len(errors)}）" if errors else "")
        final_patch: dict[str, Any] = {
            "running": False,
            "current_model": "",
            "current_detail": summary,
            "finished_at": round(time.time(), 1),
            "last_target_date": t_date,
            "last_run_at": _cn_now().strftime("%Y-%m-%d %H:%M:%S"),
            "last_status": status_val,
            "last_summary": summary,
            "last_errors": errors[:20],
        }
        if trigger == "schedule" or yesterday_cn() in date_set:
            final_patch["last_run_date"] = today_str
        return save_auto_daily_config(final_patch)
    except Exception as exc:
        return save_auto_daily_config({
            "running": False,
            "current_model": "",
            "current_detail": f"自动运行异常：{exc}",
            "finished_at": round(time.time(), 1),
            "last_target_date": t_date,
            "last_run_at": _cn_now().strftime("%Y-%m-%d %H:%M:%S"),
            "last_status": "error",
            "last_summary": f"{t_date} 自动运行异常：{exc}",
            "last_errors": [str(exc)],
        })


async def resume_pending_batch_if_any() -> bool:
    """容器重启后若发现 batch_state.json 仍为 running（上次被重启中断），自动断点续跑。"""
    st = _load_batch_state()
    if not st.get("running"):
        return False
    p = st.get("params") or {}
    if not p.get("start_date") or not p.get("end_date"):
        return False
    await run_batch_generate_bg(
        start_date=str(p["start_date"]),
        end_date=str(p["end_date"]),
        site=str(p.get("site") or "__all"),
        dates=p.get("dates"),
        model=str(p.get("model") or "train82"),
        gap_mode=str(p.get("gap_mode") or "bridge_short"),
        dog_names=p.get("dog_names"),
        slice_checkpoints=bool(p.get("slice_checkpoints", True)),
        force=False,  # 续跑时强制跳过已缓存
    )
    return True

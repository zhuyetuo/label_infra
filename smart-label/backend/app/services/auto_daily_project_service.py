"""每日自动建项目并跑 AI 预标注服务（严格等待 NAS 传输与字节校验 100% 完备后才执行）。

六重完备性门控（杜绝传到一半提前建项漏样本）：
1. 仅针对已跨零点结束录制的过去日期（当天正在录制的目录绝不提前建项）；
2. 检查 .collector_hub/sync_jobs.json：该日期无任何 pending / queued / running 传输任务；
3. 检查 .collector_hub/sync_status.json：巡检快照新鲜（≤20 分钟，否则自动触发重扫等待），
   所有在合作的采集机（bolangwang1 / bolangwang2 / bolangwang3 / yingpeng）无离线漏扫，
   且该日记录均满足 missing_files == 0、mismatch_files == 0、nas_status == 'synced'；
4. 检查 NAS data_raw/<day_dir> 物理目录：无 .tmp/.part/.partial 临时未封尾文件，
   且目录内最新文件修改时间已静默超过 quiet_minutes（默认 3 分钟）；
5. 执行建项前先同步调用一次 sample_import_service.run_scan()，确保刚落盘的最后一批文件 100% 入库 samples 表；
6. 若某日项目已存在但后续有补传新样本（auto_supplement=True），确认同步完后自动补入新任务并按同一套主+辅模型补跑 AI。
"""
from __future__ import annotations

import asyncio
from datetime import date as _date, datetime, timedelta, timezone
import json
import logging
import os
from pathlib import Path
import re
import threading
import time
from typing import Any

from sqlalchemy import insert, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.audit_log import AuditLog
from app.models.label_template import LabelTemplate, LabelTemplateItem
from app.models.project import Project
from app.models.sample import Sample
from app.models.task import Task, TaskStatus, TaskType
from app.models.user import User, UserRole
from app.services import app_delivery_service as ad_svc
from app.services import collector_hub_service as hub
from app.services import label_template_service as tsvc
from app.services.ai_prelabel_service import (
    get_progress as get_prelabel_progress,
    start_project_prelabel,
    start_project_prelabel_pipeline,
)
from app.services.label_fallback import ensure_project_labels
from app.services.sample_import_service import get_progress as get_scan_progress, run_scan

_logger = logging.getLogger("smart-label.auto_daily_project")
TZ_CN = timezone(timedelta(hours=8))
META_DIR = Path(settings.nas_root) / "_smart_label_meta"
CONFIG_FILE = META_DIR / "auto_daily_project.json"
_CFG_LOCK = threading.RLock()
_EXEC_LOCK = asyncio.Lock()

DEFAULT_PRIMARY_MODE = "srv:train60@viterbi_strict"
DEFAULT_AUX_MODES = ["srv:train83@viterbi_strict", "viterbi_strict"]
DEFAULT_TEMPLATE_ID = 3  # 犬行为全量（IMU 22 类）
DEFAULT_ASSIGNED_TO: int | None = 1  # 朱业拓；设为 None 则进公共池

REQUIRED_CORE_COLLECTORS = ("bolangwang1", "bolangwang2", "yingpeng")
ALL_ACTIVE_COLLECTORS = ("bolangwang1", "bolangwang2", "bolangwang3", "yingpeng")
_DAY_DIR_DATE_RE = re.compile(r"^(\d{4})[_-](\d{1,2})[_-](\d{1,2})(?:[_-]|$)")
_TEMP_SUFFIXES = (".tmp", ".part", ".partial", ".crdownload", ".rsync", "~")


def cn_now() -> datetime:
    return datetime.now(TZ_CN)


def today_cn() -> str:
    return cn_now().date().isoformat()


def yesterday_cn() -> str:
    return (cn_now().date() - timedelta(days=1)).isoformat()


def _parse_day_dir_iso(day_dir: str | None) -> str | None:
    if not day_dir:
        return None
    m = _DAY_DIR_DATE_RE.match(str(day_dir).strip())
    if not m:
        return None
    try:
        return _date(int(m.group(1)), int(m.group(2)), int(m.group(3))).isoformat()
    except ValueError:
        return None


def _default_config() -> dict[str, Any]:
    return {
        "enabled": True,
        "primary_mode": DEFAULT_PRIMARY_MODE,
        "aux_modes": list(DEFAULT_AUX_MODES),
        "template_id": DEFAULT_TEMPLATE_ID,
        "assigned_to": DEFAULT_ASSIGNED_TO,
        "earliest_hour": 2,
        "earliest_minute": 0,
        "quiet_minutes": 3,
        "require_all_sites": True,
        "auto_supplement": True,
        # 默认从今天采集的数据起（次日凌晨传完自动建项），历史未建日期可在面板中一键跑昨天或勾选批量建项
        "auto_from_date": today_cn(),
        "running": False,
        "last_check_at": "",
        "last_status": "idle",  # idle | waiting_nas | running | done | error
        "last_target_date": "",
        "last_message": "",
        "last_created_project_id": None,
        "last_created_date": "",
        "history": [],
    }


def get_config() -> dict[str, Any]:
    with _CFG_LOCK:
        base = _default_config()
        if CONFIG_FILE.is_file():
            try:
                raw = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    base.update(raw)
            except Exception:
                pass
        else:
            # 首次初始化落盘，锁住初始 auto_from_date，避免跨天后默认值跟着漂移
            _write_config_unlocked(base)
        if not isinstance(base.get("aux_modes"), list):
            base["aux_modes"] = list(DEFAULT_AUX_MODES)
        if not isinstance(base.get("history"), list):
            base["history"] = []
        return base


def _write_config_unlocked(data: dict[str, Any]) -> None:
    try:
        META_DIR.mkdir(parents=True, exist_ok=True)
        tmp = CONFIG_FILE.with_suffix(f".tmp.{os.getpid()}.{time.time_ns()}")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, CONFIG_FILE)
    except OSError as exc:
        _logger.warning("写入 auto_daily_project.json 失败: %s", exc)


def save_config(patch: dict[str, Any]) -> dict[str, Any]:
    with _CFG_LOCK:
        cur = get_config()
        cur.update(patch)
        cur["history"] = (cur.get("history") or [])[:25]
        _write_config_unlocked(cur)
        return cur


def _append_history(entry: dict[str, Any]) -> None:
    with _CFG_LOCK:
        cur = get_config()
        hist = list(cur.get("history") or [])
        hist.insert(0, entry)
        cur["history"] = hist[:25]
        _write_config_unlocked(cur)


def _scan_nas_dirs_for_date_sync(date_str: str) -> dict[str, Any]:
    dpaths: list[Path] = []
    for st in ("bolangwang", "yingpeng", "gouchang"):
        for dp in ad_svc._day_dirs_for(date_str, st):
            if dp not in dpaths:
                dpaths.append(dp)
    now = time.time()
    csv_files = 0
    mp4_files = 0
    temp_files = 0
    max_mtime = 0.0
    for dp in dpaths:
        parsed = ad_svc._parse_dir_dates_site(dp.name)
        is_rng = bool(parsed and parsed[2])
        try:
            with os.scandir(dp) as it:
                for e in it:
                    if not e.is_file():
                        continue
                    nm_low = e.name.lower()
                    if any(nm_low.endswith(suf) for suf in _TEMP_SUFFIXES) or e.name.startswith("."):
                        temp_files += 1
                    if is_rng and not ad_svc._file_matches_day_in_dir(e.name, date_str, True):
                        continue
                    try:
                        st_info = e.stat()
                        if st_info.st_mtime > max_mtime:
                            max_mtime = st_info.st_mtime
                    except OSError:
                        pass
                    if nm_low.endswith(".csv") and "_imu" in nm_low:
                        csv_files += 1
                    elif nm_low.endswith(".mp4"):
                        mp4_files += 1
        except OSError:
            pass
    quiet_sec = int(max(0.0, now - max_mtime)) if max_mtime > 0 else 0
    return {
        "nas_dirs": [p.name for p in dpaths],
        "nas_csv_files": csv_files,
        "nas_mp4_files": mp4_files,
        "nas_temp_files": temp_files,
        "last_write_ts": round(max_mtime, 1) if max_mtime > 0 else 0.0,
        "quiet_sec": quiet_sec,
    }


def inspect_nas_readiness_sync(
    date_str: str,
    *,
    require_all_sites: bool = True,
    quiet_minutes: int = 3,
    trigger_rescan_if_stale: bool = False,
) -> dict[str, Any]:
    """同步检查某天的 NAS 回传是否已 100% 完成并静默落盘。"""
    now = time.time()
    today_s = today_cn()
    sync_st = hub.get_sync_status()
    scanned_at = float(sync_st.get("scanned_at") or 0.0)
    scan_age_s = int(max(0.0, now - scanned_at)) if scanned_at > 0 else 999999
    pc_errors: dict[str, str] = sync_st.get("errors") or {}

    all_rows = sync_st.get("rows") or []
    rows_for_date = []
    for r in all_rows:
        ds = str(r.get("day_sort") or "") or (_parse_day_dir_iso(r.get("day_dir")) or "")
        if ds == date_str:
            rows_for_date.append({
                "collector_id": str(r.get("collector_id") or ""),
                "day_dir": str(r.get("day_dir") or ""),
                "keep_files": int(r.get("keep_files") or r.get("valid_files") or 0),
                "synced_files": int(r.get("synced_files") or 0),
                "missing_files": int(r.get("missing_files") or r.get("nas_missing") or 0),
                "mismatch_files": int(r.get("mismatch_files") or 0),
                "nas_status": str(r.get("nas_status") or ""),
            })

    active_jobs = []
    for j in (sync_st.get("jobs") or []):
        j_ds = _parse_day_dir_iso(j.get("day_dir"))
        if j_ds == date_str and j.get("status") in ("pending", "queued", "running"):
            active_jobs.append({
                "collector_id": j.get("collector_id"),
                "action": j.get("action"),
                "status": j.get("status"),
                "percent": j.get("percent", 0),
                "copied_files": j.get("copied_files", 0),
                "need_files": j.get("need_files", 0),
                "message": j.get("message", ""),
            })

    disk_info = _scan_nas_dirs_for_date_sync(date_str)
    try:
        days_ago = (_date.fromisoformat(today_s) - _date.fromisoformat(date_str)).days
    except ValueError:
        days_ago = 0
    in_collector_window = 0 <= days_ago <= 13

    def _ret(ready: bool, stage: str, reason: str) -> dict[str, Any]:
        return {
            "date": date_str,
            "ready": ready,
            "stage": stage,
            "reason": reason,
            "scan_age_s": scan_age_s,
            "collectors": rows_for_date,
            "active_jobs": active_jobs,
            **disk_info,
        }

    # Gate 1: 当天正在实时录制，不提前建项
    if date_str >= today_s:
        return _ret(False, "recording", f"{date_str} 当日正在实时采集中，待跨零点回传完毕后次日自动运行")

    # Gate 2: 有正在跑或排队中的 NAS 拷贝任务
    if active_jobs:
        j0 = active_jobs[0]
        return _ret(
            False,
            "transferring",
            f"NAS 正在传输中：{j0['collector_id']} ({j0['copied_files']}/{j0['need_files']} 文件 · {j0['percent']}%)",
        )

    # Gate 3: 近 14 天内必须通过采集机字节级对账确认 0 漏传、0 字节不一致
    if in_collector_window:
        if scan_age_s > 1200:
            if trigger_rescan_if_stale:
                try:
                    hub.request_sync_action("scan", requested_by="auto_daily_project")
                except Exception:
                    pass
            return _ret(False, "transferring", f"采集机同步状态已 {scan_age_s // 60} 分钟未刷新，正在重新扫描确认...")

        present_cids = {r["collector_id"] for r in rows_for_date}
        # 任何一台采集机当前 SSH 报错离线且未拿到该日 synced 记录 → 等待重连确认
        offline_cids = [c for c in ALL_ACTIVE_COLLECTORS if c not in present_cids and c in pc_errors]
        if offline_cids:
            return _ret(
                False,
                "collector_offline",
                f"等待采集机 {', '.join(offline_cids)} 恢复连接以确认是否还有未传文件",
            )

        if not rows_for_date:
            return _ret(False, "unsynced", f"采集机尚未生成或扫描到 {date_str} 的回传记录")

        unsynced_parts: list[str] = []
        for r in rows_for_date:
            miss = r["missing_files"]
            mm = r["mismatch_files"]
            nst = r["nas_status"]
            if nst == "recording":
                unsynced_parts.append(f"{r['collector_id']} 仍在封尾录制")
            elif miss > 0 or mm > 0 or nst != "synced":
                unsynced_parts.append(
                    f"{r['collector_id']} 差 {miss} 个文件" + (f"/{mm}个大小不符" if mm else "")
                )
        if unsynced_parts:
            return _ret(False, "unsynced", "等待 NAS 回传完成：" + "，".join(unsynced_parts))

        if require_all_sites:
            missing_core = [c for c in REQUIRED_CORE_COLLECTORS if c not in present_cids]
            if missing_core:
                return _ret(
                    False,
                    "unsynced",
                    f"尚未收到核心采集机 {', '.join(missing_core)} 在 {date_str} 的回传对账记录",
                )

    # Gate 4: NAS 物理目录检查（有文件、无 .tmp/.part、已静默满 quiet_minutes）
    if not disk_info["nas_dirs"] or disk_info["nas_csv_files"] == 0:
        return _ret(False, "unsynced", f"NAS data_raw 下未找到 {date_str} 的有效 IMU CSV 文件")

    if disk_info["nas_temp_files"] > 0:
        return _ret(False, "transferring", f"NAS 目录内仍有 {disk_info['nas_temp_files']} 个临时传输文件未写完")

    need_quiet_s = max(0, int(quiet_minutes)) * 60
    if disk_info["quiet_sec"] < need_quiet_s:
        return _ret(
            False,
            "settling",
            f"NAS 目录刚完成写入（{disk_info['quiet_sec']}s 前），等待静默满 {quiet_minutes} 分钟后再启动",
        )

    tot_synced = sum(r["synced_files"] for r in rows_for_date)
    reason_ok = (
        f"NAS 传输已确认完备（{len(rows_for_date)} 台采集机共 {tot_synced} 个文件字节校验通过）"
        if rows_for_date
        else f"NAS 历史目录完备（{disk_info['nas_csv_files']} 个 IMU 文件）"
    )
    return _ret(True, "ready", reason_ok)


async def get_dashboard_status(db: AsyncSession) -> dict[str, Any]:
    """返回项目页『每日自动建项跑AI』面板所需的完整配置 + 今日/昨日及近 21 天未建项日期的回传完备度。"""
    cfg = await asyncio.to_thread(get_config)
    req_all = bool(cfg.get("require_all_sites", True))
    quiet_m = int(cfg.get("quiet_minutes", 3))

    t_today = today_cn()
    t_yest = yesterday_cn()

    # 查询最近 25 天的 samples 数与已有 YYYY-MM-DD 项目
    cutoff_d = (_date.fromisoformat(t_today) - timedelta(days=25)).isoformat()
    s_rows = (await db.execute(
        text("SELECT session_date, COUNT(*) FROM samples WHERE session_date >= :c GROUP BY session_date"),
        {"c": cutoff_d},
    )).fetchall()
    samples_by_date = {str(r[0]): int(r[1]) for r in s_rows if r[0] is not None}

    p_rows = (await db.execute(
        text("""
            SELECT p.id, p.name, COUNT(t.id) AS task_cnt
            FROM projects p
            LEFT JOIN tasks t ON t.project_id = p.id
            WHERE p.is_active = 1 AND p.name REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND p.name >= :c
            GROUP BY p.id, p.name
            ORDER BY p.name DESC
        """),
        {"c": cutoff_d},
    )).fetchall()
    proj_by_date = {str(r[1]): {"project_id": int(r[0]), "task_count": int(r[2] or 0)} for r in p_rows}

    check_dates: list[str] = [t_today]
    for k in range(1, 22):
        d_iso = (_date.fromisoformat(t_today) - timedelta(days=k)).isoformat()
        check_dates.append(d_iso)

    def _inspect_many() -> dict[str, dict[str, Any]]:
        return {
            d_iso: inspect_nas_readiness_sync(d_iso, require_all_sites=req_all, quiet_minutes=quiet_m)
            for d_iso in check_dates
        }

    readiness_map = await asyncio.to_thread(_inspect_many)

    def _enrich(d_iso: str) -> dict[str, Any]:
        rd = dict(readiness_map[d_iso])
        pinfo = proj_by_date.get(d_iso)
        scnt = samples_by_date.get(d_iso, 0)
        rd["db_samples_count"] = scnt
        rd["existing_project_id"] = pinfo["project_id"] if pinfo else None
        rd["existing_project_tasks"] = pinfo["task_count"] if pinfo else 0
        rd["missing_in_project"] = max(0, scnt - (pinfo["task_count"] if pinfo else 0)) if pinfo else scnt
        if pinfo:
            pp = get_prelabel_progress(pinfo["project_id"]).to_dict()
            rd["prelabel_status"] = pp.get("status", "idle")
        else:
            rd["prelabel_status"] = "idle"
        return rd

    today_info = _enrich(t_today)
    yesterday_info = _enrich(t_yest)

    candidate_days: list[dict[str, Any]] = []
    for d_iso in check_dates[1:]:
        info = _enrich(d_iso)
        if info["nas_csv_files"] == 0 and info["db_samples_count"] == 0 and not info["collectors"]:
            continue
        candidate_days.append(info)

    return {
        "config": cfg,
        "today": today_info,
        "yesterday": yesterday_info,
        "recent_days": candidate_days,
    }


async def _ensure_admin_id(db: AsyncSession, preferred_id: int | None = None) -> int:
    if preferred_id:
        u = await db.get(User, preferred_id)
        if u and u.is_active:
            return u.id
    admin = (
        await db.execute(
            select(User)
            .where(User.is_active == True, User.role.in_((UserRole.super_admin, UserRole.admin)))  # noqa: E712
            .order_by(User.id)
            .limit(1)
        )
    ).scalar_one_or_none()
    if admin is None:
        raise RuntimeError("系统中未找到可用的管理员账号")
    return int(admin.id)


async def _apply_template_to_project(db: AsyncSession, template_id: int | None, project: Project, admin_id: int) -> int:
    if template_id is not None:
        tpl = await db.get(LabelTemplate, template_id)
        if tpl is not None:
            items = (
                await db.execute(
                    select(LabelTemplateItem)
                    .where(LabelTemplateItem.template_id == template_id)
                    .order_by(LabelTemplateItem.sort_order, LabelTemplateItem.id)
                )
            ).scalars().all()
            if items:
                r = await tsvc.apply_to_project(db, list(items), project.id, admin_id)
                await db.commit()
                return int(r.get("created") or 0)
    await ensure_project_labels(db, project)
    return 0


async def _ensure_samples_scanned(admin_id: int) -> None:
    """建项前确保 NAS 样本扫描已完成最新一次入库，绝不漏掉刚回传完的最后一批文件。"""
    p = get_scan_progress()
    if p.status == "running":
        for _ in range(90):
            await asyncio.sleep(1.0)
            if get_scan_progress().status != "running":
                break
        return
    await run_scan(settings.nas_root, admin_id)


async def run_for_dates(
    dates: list[str] | None = None,
    *,
    force_ignore_nas: bool = False,
    trigger: str = "manual",
    actor_user_id: int | None = None,
) -> dict[str, Any]:
    """对指定日期（或定时巡检自动挑选的待跑日期）执行 NAS 完备性核验 -> 样本入库 -> 自动建项目 -> 套模板 -> 启动主+辅三模预标注。"""
    if _EXEC_LOCK.locked():
        return {"started": False, "message": "自动建项任务正在执行中，请稍候", "results": []}

    async with _EXEC_LOCK:
        cfg = await asyncio.to_thread(get_config)
        now_dt = cn_now()
        now_str = now_dt.strftime("%Y-%m-%d %H:%M:%S")

        if trigger == "schedule":
            if not cfg.get("enabled"):
                return {"started": False, "message": "自动每日建项开关未开启", "results": []}
            eh = int(cfg.get("earliest_hour", 2))
            em = int(cfg.get("earliest_minute", 0))
            if (now_dt.hour, now_dt.minute) < (eh, em):
                return {"started": False, "message": f"未到最早巡检时间 {eh:02d}:{em:02d}", "results": []}

        req_all = bool(cfg.get("require_all_sites", True))
        quiet_m = int(cfg.get("quiet_minutes", 3))
        primary_mode = str(cfg.get("primary_mode") or DEFAULT_PRIMARY_MODE).strip()
        aux_modes = [
            str(m).strip()
            for m in (cfg.get("aux_modes") or [])
            if str(m).strip() and str(m).strip() != primary_mode
        ]
        template_id = cfg.get("template_id")
        assigned_to = cfg.get("assigned_to")
        auto_supp = bool(cfg.get("auto_supplement", True))

        # 决定本次要检查的日期列表（从早到晚依次建）
        if dates:
            target_dates = sorted({str(d).strip() for d in dates if re.match(r"^\d{4}-\d{2}-\d{2}$", str(d).strip())})
        else:
            from_d = str(cfg.get("auto_from_date") or today_cn())
            t_today = now_dt.date()
            cands: list[str] = []
            for k in range(7, 0, -1):
                d_iso = (t_today - timedelta(days=k)).isoformat()
                if d_iso >= from_d:
                    cands.append(d_iso)
            target_dates = cands

        if not target_dates:
            await asyncio.to_thread(save_config, {
                "last_check_at": now_str,
                "last_status": "idle",
                "last_message": f"待明日回传后自动运行（起始日期 ≥ {cfg.get('auto_from_date')}）",
            })
            return {"started": False, "message": "当前暂无到达自动建项起始日期的待建数据", "results": []}

        await asyncio.to_thread(save_config, {
            "running": True,
            "last_check_at": now_str,
        })

        results: list[dict[str, Any]] = []
        scanned_once = False
        try:
            async with SessionLocal() as db:
                admin_id = await _ensure_admin_id(db, actor_user_id)
                if assigned_to is not None:
                    u_ass = await db.get(User, int(assigned_to))
                    if u_ass is None or not u_ass.is_active:
                        assigned_to = None

                for d_iso in target_dates:
                    existing_proj = (
                        await db.execute(select(Project).where(Project.name == d_iso))
                    ).scalar_one_or_none()

                    # 若是自动巡检且项目已存在，先快速判断是否完全无新增样本，避免每 5 分钟重复跑扫描
                    rd = await asyncio.to_thread(
                        inspect_nas_readiness_sync,
                        d_iso,
                        require_all_sites=req_all,
                        quiet_minutes=quiet_m,
                        trigger_rescan_if_stale=(trigger == "schedule"),
                    )

                    if existing_proj is not None and trigger == "schedule" and not auto_supp:
                        continue

                    if not rd["ready"] and not force_ignore_nas:
                        # 只有尚未建项目（或明确手动点该天）时才更新等待原因提示
                        if existing_proj is None or trigger == "manual":
                            await asyncio.to_thread(save_config, {
                                "last_status": "waiting_nas",
                                "last_target_date": d_iso,
                                "last_message": f"[{d_iso}] {rd['reason']}",
                            })
                            results.append({
                                "date": d_iso,
                                "action": "waiting_nas",
                                "ready": False,
                                "reason": rd["reason"],
                            })
                        continue

                    # NAS 已确认传完！若是新建项目或存在可能漏入的新文件，先执行一次样本扫描确保全部入库
                    need_scan = not scanned_once
                    if existing_proj is not None and trigger == "schedule":
                        cur_s_cnt = (await db.execute(
                            text("SELECT COUNT(*) FROM samples WHERE session_date = :d"), {"d": d_iso}
                        )).scalar() or 0
                        cur_t_cnt = (await db.execute(
                            text("SELECT COUNT(*) FROM tasks WHERE project_id = :pid"), {"pid": existing_proj.id}
                        )).scalar() or 0
                        # 如果 NAS CSV 文件数与数据库样本数一致且项目任务数已齐，无需任何动作
                        if cur_t_cnt >= cur_s_cnt and cur_s_cnt >= rd["nas_csv_files"] and cur_s_cnt > 0:
                            continue
                        need_scan = not scanned_once

                    if need_scan:
                        await _ensure_samples_scanned(admin_id)
                        scanned_once = True

                    d_obj = _date.fromisoformat(d_iso)
                    sample_ids = list(
                        (await db.execute(
                            select(Sample.id).where(Sample.session_date == d_obj).order_by(Sample.id)
                        )).scalars().all()
                    )
                    if not sample_ids:
                        msg = f"[{d_iso}] 扫描后未发现可导入的有效样本"
                        results.append({"date": d_iso, "action": "empty", "ready": rd["ready"], "reason": msg})
                        continue

                    if existing_proj is None:
                        proj = Project(name=d_iso, description="", created_by=admin_id)
                        db.add(proj)
                        await db.commit()
                        await db.refresh(proj)

                        await _apply_template_to_project(db, template_id, proj, admin_id)

                        await db.execute(
                            insert(Task),
                            [
                                {
                                    "project_id": proj.id,
                                    "sample_id": sid,
                                    "task_type": TaskType.ai_assisted,
                                    "status": TaskStatus.PENDING_ASSIGN,
                                    "round_no": 1,
                                    "assigned_to": assigned_to,
                                    "created_by": admin_id,
                                }
                                for sid in sample_ids
                            ],
                        )
                        if assigned_to is not None:
                            db.add(AuditLog(
                                user_id=admin_id,
                                action="task.assign",
                                target_type="project",
                                target_id=proj.id,
                                detail=json.dumps({"assigned_to": assigned_to, "n": len(sample_ids)}, ensure_ascii=False),
                            ))
                        await db.commit()

                        steps = [{"task_ids": None, "mode": primary_mode}] + [
                            {"task_ids": None, "mode": m, "supplement_only": True} for m in aux_modes
                        ]
                        if len(steps) > 1:
                            await start_project_prelabel_pipeline(proj.id, steps)
                        else:
                            await start_project_prelabel(proj.id, task_ids=None, mode=primary_mode)

                        summary_msg = f"已自动创建项目 {d_iso}（导入 {len(sample_ids)} 个样本）并启动 AI 预标注"
                        _logger.info("%s [primary=%s, aux=%s, trigger=%s]", summary_msg, primary_mode, aux_modes, trigger)
                        await asyncio.to_thread(_append_history, {
                            "at": cn_now().strftime("%Y-%m-%d %H:%M:%S"),
                            "date": d_iso,
                            "action": "created",
                            "project_id": proj.id,
                            "tasks": len(sample_ids),
                            "primary_mode": primary_mode,
                            "aux_modes": aux_modes,
                            "trigger": trigger,
                        })
                        await asyncio.to_thread(save_config, {
                            "last_status": "done",
                            "last_target_date": d_iso,
                            "last_created_project_id": proj.id,
                            "last_created_date": d_iso,
                            "last_message": summary_msg,
                        })
                        results.append({
                            "date": d_iso,
                            "action": "created",
                            "project_id": proj.id,
                            "tasks_added": len(sample_ids),
                            "models": [primary_mode, *aux_modes],
                            "reason": summary_msg,
                        })
                    else:
                        # 项目已存在：检查是否有新补传的样本尚未建任务
                        already_sids = set(
                            (await db.execute(select(Task.sample_id).where(Task.project_id == existing_proj.id))).scalars()
                        )
                        new_sids = [sid for sid in sample_ids if sid not in already_sids]
                        if not new_sids:
                            if trigger == "manual":
                                results.append({
                                    "date": d_iso,
                                    "action": "already_complete",
                                    "project_id": existing_proj.id,
                                    "tasks_added": 0,
                                    "reason": f"项目 {d_iso} 已存在且 {len(sample_ids)} 个样本均已在项目内",
                                })
                            continue

                        await db.execute(
                            insert(Task),
                            [
                                {
                                    "project_id": existing_proj.id,
                                    "sample_id": sid,
                                    "task_type": TaskType.ai_assisted,
                                    "status": TaskStatus.PENDING_ASSIGN,
                                    "round_no": 1,
                                    "assigned_to": assigned_to,
                                    "created_by": admin_id,
                                }
                                for sid in new_sids
                            ],
                        )
                        await db.commit()
                        wanted_set = set(new_sids)
                        new_tids = [
                            tid
                            for tid, sid in (
                                await db.execute(select(Task.id, Task.sample_id).where(Task.project_id == existing_proj.id))
                            ).all()
                            if sid in wanted_set
                        ]
                        steps = [{"task_ids": new_tids, "mode": primary_mode}] + [
                            {"task_ids": new_tids, "mode": m, "supplement_only": True} for m in aux_modes
                        ]
                        if len(steps) > 1:
                            await start_project_prelabel_pipeline(existing_proj.id, steps)
                        else:
                            await start_project_prelabel(existing_proj.id, task_ids=new_tids, mode=primary_mode)

                        supp_msg = f"项目 {d_iso} 自动补入 {len(new_sids)} 个新传完样本并启动 AI 预标注"
                        _logger.info("%s [trigger=%s]", supp_msg, trigger)
                        await asyncio.to_thread(_append_history, {
                            "at": cn_now().strftime("%Y-%m-%d %H:%M:%S"),
                            "date": d_iso,
                            "action": "supplemented",
                            "project_id": existing_proj.id,
                            "tasks": len(new_sids),
                            "primary_mode": primary_mode,
                            "aux_modes": aux_modes,
                            "trigger": trigger,
                        })
                        await asyncio.to_thread(save_config, {
                            "last_status": "done",
                            "last_target_date": d_iso,
                            "last_message": supp_msg,
                        })
                        results.append({
                            "date": d_iso,
                            "action": "supplemented",
                            "project_id": existing_proj.id,
                            "tasks_added": len(new_sids),
                            "models": [primary_mode, *aux_modes],
                            "reason": supp_msg,
                        })
        except Exception as exc:
            _logger.exception("自动每日建项执行异常")
            await asyncio.to_thread(save_config, {
                "last_status": "error",
                "last_message": f"自动建项出错：{exc}",
            })
            raise
        finally:
            await asyncio.to_thread(save_config, {"running": False})

        return {"started": True, "results": results}

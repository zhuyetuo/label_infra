"""人力管理：分配台账、每类片段的确认耗时、剩余工作量预估。

三块，回答三个问题：
  台账    9-23 的项目什么时候分给了谁、做到哪了、几天做完的
  效率    这个人确认一段抓挠要多久、判一条疑似要多久、每天出多少活
  预估    按他的速度，这个项目剩下的还要几小时——定的任务量是不是过大

**每段耗时怎么算**：把一个人的动作按时间排成一条流——确认/改/新加一段片段
（annotation_label_items.touched_at）、判一条候选（ai_candidates.decided_at）、
提交任务（annotation_records.submitted_at）——相邻两次动作的间隔归到**后一个**动作
的类别上，间隔超过 GAP_MAX 当作离开了（吃饭、下班），不计。每类取中位数。
比"任务总用时 ÷ 片段数"准：一个任务里各类片段混在一起，平均数会把静止那种
一眼过的和抓挠这种要反复看的抹平。

touched_at 是新加的列，部署之前的片段没有这个时间，只能从部署后开始积累；
候选判定时间一直都有，疑似抓挠的耗时历史数据就能算。
"""

from __future__ import annotations

import json
import statistics
from collections import defaultdict
from datetime import date, datetime, timedelta

from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.ai_candidate import AiCandidate, CandidateStatus
from app.models.annotation import AnnotationLabelItem, AnnotationRecord, LabelItemSource
from app.models.audit_log import AuditLog
from app.models.label import LabelDefinition
from app.models.project import Project
from app.models.task import Task, TaskStatus
from app.models.user import User
from app.services.annotator_work_service import SCRATCH_PREFIX, local_offset, utc_to_local

GAP_MAX = 10 * 60          # 相邻动作隔了 10 分钟以上，当作人离开了，这段不算工时
CAND_CATEGORY = "疑似片段"
SUBMIT_CATEGORY = "提交任务"
# 看皮肤照片：给一只狗那一次评一档（S0/S1/S2/看不清）、给单张照片标拍摄问题。不挂在任务上
PHOTO_RATE_CATEGORY = "皮肤照片评级"
PHOTO_FLAG_CATEGORY = "照片拍摄问题"
PHOTO_PROJECT = "皮肤照片评级"
# App 数据交付人工复核（NAS JSON：reviews/*.json）与盲标黄金集（blind_gold/slots.json）
APP_DELIVERY_CATEGORY = "App交付复核"
APP_DELIVERY_PROJECT = "App 交付 · 人工复核"
BLIND_GOLD_CATEGORY = "盲标黄金集"
BLIND_GOLD_PROJECT = "盲标黄金集 (1h原始段)"
APP_FLAGSHIP_MODEL = "srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict"


def _category(label_name: str) -> str:
    """片段归到哪一类：抓挠-头颈耳 / 抓挠-躯干 都算「抓挠」；别的按一级名（舔-前爪 → 舔）。"""
    if label_name.startswith(SCRATCH_PREFIX):
        return SCRATCH_PREFIX
    return label_name.split("-", 1)[0]


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat(timespec="seconds") if dt else None


async def _events(db: AsyncSession, lo: datetime, hi: datetime) -> list[tuple[int, datetime, str, int]]:
    """[(user_id, 本地时间, 类别, task_id)]，三种动作合在一起，按时间排好。lo/hi 是本地时间。"""
    off = local_offset()
    ev: list[tuple[int, datetime, str, int]] = []
    rows = (await db.execute(
        select(AnnotationLabelItem.touched_by, AnnotationLabelItem.touched_at, LabelDefinition.display_name,
               AnnotationRecord.task_id)
        .join(LabelDefinition, LabelDefinition.id == AnnotationLabelItem.label_id)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .where(AnnotationLabelItem.touched_by.is_not(None), AnnotationLabelItem.touched_at >= lo,
               AnnotationLabelItem.touched_at < hi))).all()
    ev += [(u, t, _category(n), tid) for u, t, n, tid in rows]
    rows = (await db.execute(
        select(AiCandidate.decided_by, AiCandidate.decided_at, AiCandidate.task_id)
        .where(AiCandidate.decided_by.is_not(None), AiCandidate.decided_at >= lo - off,
               AiCandidate.decided_at < hi - off))).all()
    ev += [(u, utc_to_local(t), CAND_CATEGORY, tid) for u, t, tid in rows]
    rows = (await db.execute(
        select(Task.assigned_to, AnnotationRecord.submitted_at, Task.id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .where(Task.assigned_to.is_not(None), AnnotationRecord.submitted_at.is_not(None),
               AnnotationRecord.submitted_at >= lo - off, AnnotationRecord.submitted_at < hi - off))).all()
    ev += [(u, utc_to_local(t), SUBMIT_CATEGORY, tid) for u, t, tid in rows]
    # 皮肤照片评级 / 标拍摄问题：updated_at 是数据库本地时间（func.now()），跟 touched_at 一样不用换算。
    # 一只狗一个人只留一条（改评级会覆盖），所以按最后一次动手的时间算
    from app.models.photo_flag import PhotoFlag
    from app.models.skin_photo_rating import SkinPhotoRating
    rows = (await db.execute(
        select(SkinPhotoRating.user_id, func.coalesce(SkinPhotoRating.updated_at, SkinPhotoRating.created_at))
        .where(func.coalesce(SkinPhotoRating.updated_at, SkinPhotoRating.created_at) >= lo,
               func.coalesce(SkinPhotoRating.updated_at, SkinPhotoRating.created_at) < hi))).all()
    ev += [(u, t, PHOTO_RATE_CATEGORY, None) for u, t in rows if t is not None]
    rows = (await db.execute(
        select(PhotoFlag.user_id, func.coalesce(PhotoFlag.updated_at, PhotoFlag.created_at))
        .where(func.coalesce(PhotoFlag.updated_at, PhotoFlag.created_at) >= lo,
               func.coalesce(PhotoFlag.updated_at, PhotoFlag.created_at) < hi))).all()
    ev += [(u, t, PHOTO_FLAG_CATEGORY, None) for u, t in rows if t is not None]
    # App 数据交付人工复核：从 NAS reviews/*.json 读取（用 reviewer 匹配 username/display_name）
    try:
        import asyncio as _aio
        from pathlib import Path as _Path
        from app.api.v1.app_delivery import REVIEWS_DIR as _REVIEWS_DIR
        user_rows = (await db.execute(select(User.id, User.username, User.display_name))).all()
        uname_map: dict[str, int] = {}
        for _uid, _un, _dn in user_rows:
            if _un:
                uname_map[str(_un).strip().lower()] = int(_uid)
            if _dn:
                uname_map[str(_dn).strip().lower()] = int(_uid)

        from app.core.config import settings as _cfg_settings
        _bg_slots_fp = _Path(_cfg_settings.nas_root) / "_smart_label_meta" / "blind_gold" / "slots.json"

        def _read_app_and_blind_reviews() -> list[tuple[int, datetime, str, int | None]]:
            out_r: list[tuple[int, datetime, str, int | None]] = []
            if _REVIEWS_DIR.exists():
                for f in _REVIEWS_DIR.glob("*.json"):
                    if f.name.startswith("_"):
                        continue
                    try:
                        data = json.loads(f.read_text(encoding="utf-8"))
                    except Exception:
                        continue
                    for rv in (data.get("items") or {}).values():
                        if not isinstance(rv, dict) or not rv.get("verdict"):
                            continue
                        rev_name = str(rv.get("reviewer") or "").strip().lower()
                        uid = uname_map.get(rev_name)
                        if not uid:
                            continue
                        ut = str(rv.get("updated_at") or "").strip()
                        if len(ut) < 19:
                            continue
                        try:
                            dt = datetime.strptime(ut[:19], "%Y-%m-%d %H:%M:%S")
                        except ValueError:
                            continue
                        if lo <= dt < hi:
                            sub_cls = str(rv.get("pred_class_name") or "").strip()
                            if not sub_cls:
                                cid_v = rv.get("pred_class_id")
                                sub_cls = {0: "未佩戴", 1: "静止/休息", 2: "活动", 3: "抓挠"}.get(cid_v, "抓挠")
                            if rv.get("verdict") == "sleep" and sub_cls == "静止/休息":
                                sub_cls = "睡眠/静息"
                            out_r.append((uid, dt, f"{APP_DELIVERY_CATEGORY}::{sub_cls}", None))
            if _bg_slots_fp.is_file():
                try:
                    slots = json.loads(_bg_slots_fp.read_text(encoding="utf-8"))
                    if isinstance(slots, list):
                        for sl in slots:
                            if not isinstance(sl, dict):
                                continue
                            for sg in (sl.get("segments") or []):
                                if not isinstance(sg, dict):
                                    continue
                                tb = str(sg.get("touched_by") or sl.get("updated_by") or sl.get("completed_by") or "").strip().lower()
                                ta = str(sg.get("touched_at") or "").strip()
                                uid = uname_map.get(tb)
                                if uid and len(ta) >= 19:
                                    try:
                                        dt = datetime.fromisoformat(ta).replace(tzinfo=None)
                                        if lo <= dt < hi:
                                            out_r.append((uid, dt, BLIND_GOLD_CATEGORY, None))
                                    except ValueError:
                                        pass
                            if sl.get("completed") and sl.get("completed_by") and sl.get("completed_at"):
                                cb = str(sl["completed_by"]).strip().lower()
                                ca = str(sl["completed_at"]).strip()
                                uid = uname_map.get(cb)
                                if uid and len(ca) >= 19:
                                    try:
                                        dt = datetime.fromisoformat(ca).replace(tzinfo=None)
                                        if lo <= dt < hi:
                                            out_r.append((uid, dt, BLIND_GOLD_CATEGORY, None))
                                    except ValueError:
                                        pass
                except Exception:
                    pass
            return out_r

        ev += await _aio.to_thread(_read_app_and_blind_reviews)
    except Exception:
        pass
    ev.sort(key=lambda e: (e[0], e[1]))
    return ev


def _median(xs: list[float]) -> float | None:
    return round(statistics.median(xs), 1) if xs else None


async def efficiency(db: AsyncSession, date_from: date, date_to: date) -> list[dict]:
    """每个人：各类动作的条数、每条中位耗时、每天的动作数。"""
    lo = datetime.combine(date_from, datetime.min.time())
    hi = datetime.combine(date_to + timedelta(days=1), datetime.min.time())
    ev = await _events(db, lo, hi)
    names = {}
    uids = {e[0] for e in ev}
    if uids:
        names = {uid: (dn or un) for uid, dn, un in (await db.execute(
            select(User.id, User.display_name, User.username).where(User.id.in_(uids)))).all()}
    # 1) 查时间段内测试集核对动作（ModelTestItem.checked_at），精确识别「做的是测试集还是项目」
    from app.models.model_test import ModelTestItem, ModelTestSet
    TEST_CHECK_CATEGORY = "__test_check__"
    ts_check_rows = (await db.execute(
        select(ModelTestItem.checked_by, ModelTestItem.checked_at, ModelTestItem.task_id, ModelTestSet.name)
        .join(ModelTestSet, ModelTestSet.id == ModelTestItem.set_id)
        .where(ModelTestItem.checked_by.is_not(None), ModelTestItem.checked_at >= lo, ModelTestItem.checked_at < hi)
    )).all()
    test_checked_counts: dict[tuple[int, str, str], int] = defaultdict(int)
    task_test_by_user_day: dict[tuple[int, str, int], str] = {}
    for cuid, cat_dt, ctid, sname in ts_check_rows:
        if cuid is None or cat_dt is None:
            continue
        day_s = cat_dt.date().isoformat()
        test_checked_counts[(int(cuid), day_s, sname)] += 1
        if ctid is not None:
            task_test_by_user_day[(int(cuid), day_s, int(ctid))] = sname
        ev.append((int(cuid), cat_dt, TEST_CHECK_CATEGORY, ctid))
    if ts_check_rows:
        ev.sort(key=lambda e: (e[0], e[1]))

    # 2) 查时间段内训练集抽检记录（data_train/*/review.json 的 meta）
    import os as _os, json as _json
    from app.core.config import settings as _settings
    train_checked_counts: dict[tuple[int, str, str], int] = defaultdict(int)
    train_root = _os.path.join(_settings.nas_root, "data_train")
    d_lo_s, d_hi_s = date_from.isoformat(), date_to.isoformat()
    if _os.path.isdir(train_root):
        for ds_name in _os.listdir(train_root):
            rp = _os.path.join(train_root, ds_name, "review.json")
            if not _os.path.isfile(rp):
                continue
            try:
                with open(rp, encoding="utf-8") as _f:
                    rd = _json.load(_f)
                rm = rd.get("meta")
                if not isinstance(rm, dict):
                    continue
                for _k, rv in rm.items():
                    if not isinstance(rv, dict):
                        continue
                    ruid = rv.get("by_id")
                    rat = str(rv.get("at") or "")
                    if ruid is None or len(rat) < 10:
                        continue
                    rday = rat[:10]
                    if d_lo_s <= rday <= d_hi_s:
                        train_checked_counts[(int(ruid), rday, ds_name)] += 1
            except Exception:
                continue

    uids = {e[0] for e in ev} | {u for (u, _, _) in train_checked_counts.keys()}
    if uids:
        names = {uid: (dn or un) for uid, dn, un in (await db.execute(
            select(User.id, User.display_name, User.username).where(User.id.in_(uids)))).all()}

    # 任务 → 项目名 & 任务 → 所属测试集名（兜底：即使还没点「标已核对」，动了测试集里的任务也归到测试集）
    tids = {e[3] for e in ev if e[3] is not None}
    task_proj: dict[int, str] = {}
    task_test_set: dict[int, str] = {}
    if tids:
        task_proj = {tid: pname for tid, pname in (await db.execute(
            select(Task.id, Project.name).join(Project, Project.id == Task.project_id).where(Task.id.in_(tids)))).all()}
        for ttid, sname in (await db.execute(
            select(ModelTestItem.task_id, ModelTestSet.name)
            .join(ModelTestSet, ModelTestSet.id == ModelTestItem.set_id)
            .where(ModelTestItem.task_id.in_(tids))
            .order_by(ModelTestItem.set_id.desc())
        )).all():
            if ttid is not None and int(ttid) not in task_test_set:
                task_test_set[int(ttid)] = sname

    per_user: dict[int, dict] = {}
    prev: dict[int, datetime] = {}
    def _ensure_user(uid: int):
        return per_user.setdefault(uid, {"user_id": uid, "user_name": names.get(uid, str(uid)),
                                      "categories": defaultdict(lambda: {"n": 0, "gaps": []}),
                                      "days": defaultdict(lambda: {"actions": 0, "work_seconds": 0.0, "segments": 0,
                                                                   "cands": 0, "submits": 0, "photo_ratings": 0,
                                                                   "photo_flags": 0, "app_reviews": 0, "first": None,
                                                                   "last": None, "cats": defaultdict(int),
                                                                   "app_review_cats": defaultdict(int),
                                                                   "tasks": set(),
                                                                   "projects": defaultdict(lambda: {
                                                                       "kind": "project", "checked": 0,
                                                                       "segments": 0, "cands": 0, "submits": 0,
                                                                       "photo_ratings": 0, "photo_flags": 0, "app_reviews": 0,
                                                                       "work_seconds": 0.0, "tasks": set()})})})

    for uid, t, cat, _tid in ev:
        u = _ensure_user(uid)
        day_s = t.date().isoformat()
        d = u["days"][day_s]
        if cat == TEST_CHECK_CATEGORY:
            sname = task_test_by_user_day.get((uid, day_s, int(_tid))) if _tid is not None else None
            if not sname and _tid is not None:
                sname = task_test_set.get(int(_tid))
            pj_key = ("test_set", sname or "测试集")
            pj = d["projects"][pj_key]
            pj["kind"] = "test_set"
            pj["checked"] += 1
            if _tid is not None:
                pj["tasks"].add(_tid)
                d["tasks"].add(_tid)
            d["first"] = d["first"] or t
            d["last"] = t
            if uid in prev:
                gap = (t - prev[uid]).total_seconds()
                if 0 <= gap <= GAP_MAX:
                    d["work_seconds"] += gap
                    pj["work_seconds"] += gap
            prev[uid] = t
            continue

        app_sub_cls: str | None = None
        if cat.startswith(f"{APP_DELIVERY_CATEGORY}::"):
            app_sub_cls = cat.split("::", 1)[1] or "抓挠"
            cat = APP_DELIVERY_CATEGORY
        blind_gold = cat == BLIND_GOLD_CATEGORY
        c = u["categories"][cat]
        c["n"] += 1
        d["actions"] += 1
        # 这一天确认了多少：片段（确认 / 改 / 新加，按最后一次动手算，同一段不重复）、判了几条疑似、交了几个任务
        photo = cat in (PHOTO_RATE_CATEGORY, PHOTO_FLAG_CATEGORY)
        app_del = cat == APP_DELIVERY_CATEGORY
        if cat == CAND_CATEGORY:
            d["cands"] += 1
        elif cat == SUBMIT_CATEGORY:
            d["submits"] += 1
        elif cat == PHOTO_RATE_CATEGORY:
            d["photo_ratings"] += 1
        elif cat == PHOTO_FLAG_CATEGORY:
            d["photo_flags"] += 1
        elif app_del:
            d["app_reviews"] += 1
            sub_k = app_sub_cls or "抓挠"
            d["app_review_cats"][sub_k] += 1
            d["cats"][f"复核:{sub_k}"] += 1
        else:
            d["segments"] += 1
            d["cats"][cat] += 1
        if not photo and not app_del and not blind_gold and _tid is not None:
            d["tasks"].add(_tid)
        # 归属判断：看图评级 → photo；App 交付复核 → app_delivery；盲标黄金集 → blind_gold；属于测试集的任务 → test_set；其余 → 普通项目
        if photo:
            pj_key = ("photo", PHOTO_PROJECT)
        elif app_del:
            pj_key = ("app_delivery", APP_DELIVERY_PROJECT)
        elif blind_gold:
            pj_key = ("blind_gold", BLIND_GOLD_PROJECT)
        else:
            ts_name = (
                (task_test_by_user_day.get((uid, day_s, int(_tid))) if _tid is not None else None)
                or (task_test_set.get(int(_tid)) if _tid is not None else None)
            )
            if ts_name:
                pj_key = ("test_set", ts_name)
            else:
                pj_key = ("project", task_proj.get(_tid, "?"))
        pj = d["projects"][pj_key]
        pj["kind"] = pj_key[0]
        if not photo and not app_del and not blind_gold and _tid is not None:
            pj["tasks"].add(_tid)
        if cat == CAND_CATEGORY:
            pj["cands"] += 1
        elif cat == SUBMIT_CATEGORY:
            pj["submits"] += 1
        elif cat == PHOTO_RATE_CATEGORY:
            pj["photo_ratings"] += 1
        elif cat == PHOTO_FLAG_CATEGORY:
            pj["photo_flags"] += 1
        elif app_del:
            pj["app_reviews"] += 1
        else:
            pj["segments"] += 1
        d["first"] = d["first"] or t
        d["last"] = t
        if uid in prev:
            gap = (t - prev[uid]).total_seconds()
            if 0 <= gap <= GAP_MAX:
                c["gaps"].append(gap)
                d["work_seconds"] += gap
                # 间隔归到后一个动作所在的项目上（跟归类别同一个规则）
                pj["work_seconds"] += gap
        prev[uid] = t

    # 3) 补入训练集抽检记录
    for (ruid, rday, ds_name), rcnt in train_checked_counts.items():
        u = _ensure_user(ruid)
        d = u["days"][rday]
        pj = d["projects"][("train_set", ds_name)]
        pj["kind"] = "train_set"
        pj["checked"] += rcnt

    out = []
    for u in per_user.values():
        cats = [{"category": k, "n": v["n"], "median_seconds": _median(v["gaps"]),
                 "mean_seconds": round(sum(v["gaps"]) / len(v["gaps"]), 1) if v["gaps"] else None,
                 "n_timed": len(v["gaps"])}
                for k, v in sorted(u["categories"].items(), key=lambda kv: -kv[1]["n"])]
        days = [{"day": k, "actions": v["actions"], "work_seconds": int(v["work_seconds"]),
                 "segments": v["segments"], "cands": v["cands"], "submits": v["submits"],
                 "photo_ratings": v["photo_ratings"], "photo_flags": v["photo_flags"], "app_reviews": v["app_reviews"],
                 "tasks": len(v["tasks"]),
                 # 第一次 / 最后一次动手（本地时间），中间离开超过 10 分钟的不算进有效工时
                 "first": v["first"].strftime("%H:%M") if v["first"] else None,
                 "last": v["last"].strftime("%H:%M") if v["last"] else None,
                 "categories": dict(sorted(v["cats"].items(), key=lambda kv: -kv[1])),
                 "app_review_cats": dict(sorted(v["app_review_cats"].items(), key=lambda kv: -kv[1])),
                 # 这天动了哪些工作：测试集 / 训练集 / 项目 / 看图评级，按工时+核对数排序
                 "projects": sorted(
                     [{"project": pn, "kind": kind, "checked": x["checked"],
                       "segments": x["segments"], "cands": x["cands"], "submits": x["submits"],
                       "photo_ratings": x["photo_ratings"], "photo_flags": x["photo_flags"], "app_reviews": x["app_reviews"],
                       "work_seconds": int(x["work_seconds"]), "tasks": len(x["tasks"])}
                      for (kind, pn), x in v["projects"].items()],
                     key=lambda x: (-x["work_seconds"], -x["checked"]))}
                for k, v in sorted(u["days"].items())]
        out.append({"user_id": u["user_id"], "user_name": u["user_name"], "categories": cats, "days": days,
                    "total_actions": sum(c["n"] for c in cats),
                    "total_work_seconds": sum(d["work_seconds"] for d in days)})
    out.sort(key=lambda x: -x["total_actions"])
    return out


async def ledger(db: AsyncSession) -> list[dict]:
    """分配台账：一行一个（项目, 标注员）。"""
    rows = (await db.execute(
        select(Task.project_id, Task.assigned_to, func.count(Task.id),
               func.sum(case((Task.status.in_((TaskStatus.SUBMITTED, TaskStatus.APPROVED)), 1), else_=0)),
               func.sum(case((Task.status == TaskStatus.APPROVED, 1), else_=0)),
               func.min(Task.created_at))
        .join(Project, Project.id == Task.project_id)
        .where(Task.assigned_to.is_not(None), Project.is_active.is_(True))
        .group_by(Task.project_id, Task.assigned_to))).all()
    if not rows:
        return await _special_ledger_rows(db)
    pids = {r[0] for r in rows}
    uids = {r[1] for r in rows}
    pnames = dict((await db.execute(select(Project.id, Project.name).where(Project.id.in_(pids)))).all())
    unames = {uid: (dn or un) for uid, dn, un in (await db.execute(
        select(User.id, User.display_name, User.username).where(User.id.in_(uids)))).all()}

    # 分配时间：audit_logs 里的 task.assign（detail 里有 assigned_to）；没有就退回任务创建时间
    assigned_at: dict[tuple[int, int], datetime] = {}
    for pid, det, t in (await db.execute(
            select(AuditLog.target_id, AuditLog.detail, AuditLog.created_at)
            .where(AuditLog.action == "task.assign", AuditLog.target_type == "project",
                   AuditLog.target_id.in_(pids)))).all():
        try:
            uid = int((json.loads(det or "{}") or {}).get("assigned_to"))
        except (TypeError, ValueError):
            continue
        k = (pid, uid)
        if k not in assigned_at or t < assigned_at[k]:
            assigned_at[k] = t

    # 每个（项目, 人）还剩多少：抓挠待确认、疑似待判；最早/最晚动手；最后一次提交
    pending_pairs = (Task.project_id, Task.assigned_to)
    is_scratch = LabelDefinition.display_name.like(f"{SCRATCH_PREFIX}%")
    pend = ((AnnotationLabelItem.source_type == LabelItemSource.ai_generated)
            & (AnnotationLabelItem.ai_confirmed.is_(False)) & (AnnotationLabelItem.is_modified.is_(False))
            & (AnnotationLabelItem.uncertain.is_(False)))
    scratch = {(p, u): (int(n or 0), int(x or 0)) for p, u, n, x in (await db.execute(
        select(*pending_pairs, func.sum(case((is_scratch, 1), else_=0)), func.sum(case((is_scratch & pend, 1), else_=0)))
        .select_from(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .join(LabelDefinition, LabelDefinition.id == AnnotationLabelItem.label_id)
        .where(Task.project_id.in_(pids), Task.assigned_to.is_not(None), AnnotationRecord.round_no == Task.round_no)
        .group_by(*pending_pairs))).all()}
    cands = {(p, u): (int(n), int(x or 0)) for p, u, n, x in (await db.execute(
        select(*pending_pairs, func.count(AiCandidate.id),
               func.sum(case((AiCandidate.status == CandidateStatus.pending, 1), else_=0)))
        .select_from(AiCandidate).join(Task, Task.id == AiCandidate.task_id)
        .where(Task.project_id.in_(pids), Task.assigned_to.is_not(None), AiCandidate.round_no == Task.round_no)
        .group_by(*pending_pairs))).all()}
    touch = {(p, u): (a, b) for p, u, a, b in (await db.execute(
        select(*pending_pairs, func.min(AnnotationLabelItem.touched_at), func.max(AnnotationLabelItem.touched_at))
        .select_from(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .where(Task.project_id.in_(pids), AnnotationLabelItem.touched_at.is_not(None))
        .group_by(*pending_pairs))).all()}
    decided = {(p, u): (utc_to_local(a), utc_to_local(b)) for p, u, a, b in (await db.execute(
        select(Task.project_id, AiCandidate.decided_by, func.min(AiCandidate.decided_at), func.max(AiCandidate.decided_at))
        .select_from(AiCandidate).join(Task, Task.id == AiCandidate.task_id)
        .where(Task.project_id.in_(pids), AiCandidate.decided_at.is_not(None))
        .group_by(Task.project_id, AiCandidate.decided_by))).all()}
    last_submit = {(p, u): utc_to_local(t) for p, u, t in (await db.execute(
        select(*pending_pairs, func.max(AnnotationRecord.submitted_at))
        .select_from(AnnotationRecord).join(Task, Task.id == AnnotationRecord.task_id)
        .where(Task.project_id.in_(pids), Task.assigned_to.is_not(None), AnnotationRecord.submitted_at.is_not(None))
        .group_by(*pending_pairs))).all()}

    out = []
    for pid, uid, n, done, approved, created in rows:
        k = (pid, uid)
        firsts = [x for x in (touch.get(k, (None, None))[0], decided.get(k, (None, None))[0]) if x]
        lasts = [x for x in (touch.get(k, (None, None))[1], decided.get(k, (None, None))[1], last_submit.get(k)) if x]
        s_total, s_pend = scratch.get(k, (0, 0))
        c_total, c_pend = cands.get(k, (0, 0))
        all_done = int(done or 0) >= int(n) and not s_pend and not c_pend
        started = assigned_at.get(k) or created
        finished = last_submit.get(k) if all_done else None
        out.append({
            "project_id": pid, "project_name": pnames.get(pid, str(pid)),
            "user_id": uid, "user_name": unames.get(uid, str(uid)),
            "tasks_total": int(n), "tasks_submitted": int(done or 0), "tasks_approved": int(approved or 0),
            "scratch_total": s_total, "scratch_pending": s_pend,
            "cand_total": c_total, "cand_pending": c_pend,
            "assigned_at": _iso(started), "assigned_logged": k in assigned_at,
            "first_touch": _iso(min(firsts)) if firsts else None,
            "last_touch": _iso(max(lasts)) if lasts else None,
            "finished_at": _iso(finished),
            "days_used": round(((finished or datetime.now()) - started).total_seconds() / 86400, 1) if started else None,
            "done": all_done,
        })
    out.sort(key=lambda r: (r["done"], (r["project_name"] or ""), r["user_name"]), reverse=True)

    # 追加「App 交付 · 人工复核」与「盲标黄金集」台账行（置顶展示，纳入人力分配与工时预估）
    special_rows = await _special_ledger_rows(db)
    return special_rows + out


async def _special_ledger_rows(db: AsyncSession) -> list[dict]:
    import asyncio as _aio
    from pathlib import Path as _Path
    from app.core.config import settings as _cfg_settings
    import app.api.v1.app_delivery as _ad

    user_rows = (await db.execute(select(User.id, User.username, User.display_name))).all()
    uname_map: dict[str, int] = {}
    uid_disp: dict[int, str] = {}
    for _uid, _un, _dn in user_rows:
        uid_disp[int(_uid)] = _dn or _un or str(_uid)
        if _un:
            uname_map[str(_un).strip().lower()] = int(_uid)
        if _dn:
            uname_map[str(_dn).strip().lower()] = int(_uid)

    # 1) 扫描 App 交付复核记录（按人统计总条数、抓挠条数、其他类别条数、首次/最近动手时间）
    def _scan_reviews_by_user() -> dict[int, dict]:
        stats: dict[int, dict] = {}
        if not _ad.REVIEWS_DIR.is_dir():
            return stats
        for fp in sorted(_ad.REVIEWS_DIR.glob("*.json")):
            if fp.name.startswith("_"):
                continue
            try:
                data = json.loads(fp.read_text(encoding="utf-8"))
            except Exception:
                continue
            for rv in (data.get("items") or {}).values():
                if not isinstance(rv, dict) or not rv.get("verdict"):
                    continue
                rname = str(rv.get("reviewer") or "").strip().lower()
                uid = uname_map.get(rname)
                if not uid:
                    continue
                ut = str(rv.get("updated_at") or "").strip()
                dt: datetime | None = None
                if len(ut) >= 19:
                    try:
                        dt = datetime.strptime(ut[:19], "%Y-%m-%d %H:%M:%S")
                    except ValueError:
                        dt = None
                st = stats.setdefault(uid, {"total": 0, "scratch": 0, "other": 0, "first": None, "last": None})
                st["total"] += 1
                cid_v = int(rv.get("pred_class_id") if rv.get("pred_class_id") is not None else 3)
                if cid_v == 3:
                    st["scratch"] += 1
                else:
                    st["other"] += 1
                if dt is not None:
                    if st["first"] is None or dt < st["first"]:
                        st["first"] = dt
                    if st["last"] is None or dt > st["last"]:
                        st["last"] = dt
        return stats

    rev_by_user = await _aio.to_thread(_scan_reviews_by_user)

    # 2) 读取端侧主力模型的日历复核进度（命中内存缓存 <1ms）
    ck = (APP_FLAGSHIP_MODEL, "bridge_short", True)
    hit = _ad._REVIEWS_SUMMARY_CACHE.get(ck)
    if hit:
        summ = hit[1]
    else:
        try:
            summ = await _ad._refresh_reviews_summary(ck)
        except Exception:
            summ = {"by_date": {}}
    by_date = summ.get("by_date") or {}
    days_total = 0
    days_done = 0
    tot_sc = 0
    rev_sc = 0
    for _ds, info in by_date.items():
        dogs = (info or {}).get("dogs") or {}
        if not dogs:
            continue
        days_total += 1
        d_tot = sum(int(d.get("total_scratches") or 0) for d in dogs.values())
        d_rev = sum(int(d.get("reviewed_scratches") or 0) for d in dogs.values())
        d_pend = max(0, d_tot - d_rev)
        tot_sc += d_tot
        rev_sc += min(d_tot, d_rev)
        if d_pend == 0:
            days_done += 1
    pend_sc = max(0, tot_sc - rev_sc)

    special: list[dict] = []
    if rev_by_user:
        # 按复核条数排序，主复核人承担当前主力模型剩余待核进度；其他参与 >=20 条的人也列出已完成贡献
        ranked = sorted(rev_by_user.items(), key=lambda kv: -kv[1]["total"])
        for idx, (uid, st) in enumerate(ranked):
            if idx > 0 and st["total"] < 20:
                continue
            is_primary = (idx == 0)
            first_dt: datetime | None = st["first"]
            last_dt: datetime | None = st["last"]
            row_pend = pend_sc if is_primary else 0
            row_done = (row_pend == 0 and days_total > 0) if is_primary else True
            fin_dt = (last_dt if row_done else None)
            special.append({
                "project_id": -101 if is_primary else (-1000 - uid),
                "project_name": APP_DELIVERY_PROJECT,
                "kind": "app_delivery",
                "task_unit": "天",
                "user_id": uid,
                "user_name": uid_disp.get(uid, str(uid)),
                "tasks_total": days_total if is_primary else st["total"],
                "tasks_submitted": days_done if is_primary else st["total"],
                "tasks_approved": days_done if is_primary else st["total"],
                "scratch_total": tot_sc if is_primary else st["scratch"],
                "scratch_pending": row_pend,
                "cand_total": 0,
                "cand_pending": 0,
                "app_reviewed_total": st["total"],
                "app_reviewed_other": st["other"],
                "assigned_at": _iso(first_dt),
                "assigned_logged": True,
                "first_touch": _iso(first_dt),
                "last_touch": _iso(last_dt),
                "finished_at": _iso(fin_dt),
                "days_used": round(((fin_dt or datetime.now()) - first_dt).total_seconds() / 86400, 1) if first_dt else None,
                "done": row_done,
            })

    # 3) 盲标黄金集：已有人动手或完成的时段计入台账
    bg_fp = _Path(_cfg_settings.nas_root) / "_smart_label_meta" / "blind_gold" / "slots.json"
    if bg_fp.is_file():
        try:
            slots = json.loads(bg_fp.read_text(encoding="utf-8"))
            if isinstance(slots, list) and slots:
                by_bg_user: dict[int, dict] = {}
                for sl in slots:
                    if not isinstance(sl, dict):
                        continue
                    who = str(sl.get("completed_by") or sl.get("updated_by") or "").strip().lower()
                    uid = uname_map.get(who)
                    if not uid:
                        continue
                    b = by_bg_user.setdefault(uid, {"tot": 0, "done": 0, "segs": 0, "first": None, "last": None})
                    b["tot"] += 1
                    if sl.get("completed"):
                        b["done"] += 1
                    b["segs"] += len(sl.get("segments") or [])
                    for ts_s in (sl.get("created_at"), sl.get("updated_at"), sl.get("completed_at")):
                        if ts_s and len(str(ts_s)) >= 19:
                            try:
                                dt = datetime.fromisoformat(str(ts_s)).replace(tzinfo=None)
                                if b["first"] is None or dt < b["first"]:
                                    b["first"] = dt
                                if b["last"] is None or dt > b["last"]:
                                    b["last"] = dt
                            except ValueError:
                                pass
                for uid, b in by_bg_user.items():
                    all_d = b["done"] >= b["tot"]
                    f_dt = b["first"]
                    l_dt = b["last"]
                    special.append({
                        "project_id": -200 - uid,
                        "project_name": BLIND_GOLD_PROJECT,
                        "kind": "blind_gold",
                        "task_unit": "小时",
                        "user_id": uid,
                        "user_name": uid_disp.get(uid, str(uid)),
                        "tasks_total": b["tot"],
                        "tasks_submitted": b["done"],
                        "tasks_approved": b["done"],
                        "scratch_total": b["segs"],
                        "scratch_pending": 0,
                        "cand_total": 0,
                        "cand_pending": 0,
                        "assigned_at": _iso(f_dt),
                        "assigned_logged": True,
                        "first_touch": _iso(f_dt),
                        "last_touch": _iso(l_dt),
                        "finished_at": _iso(l_dt if all_d else None),
                        "days_used": round((((l_dt if all_d else None) or datetime.now()) - f_dt).total_seconds() / 86400, 1) if f_dt else None,
                        "done": all_d,
                    })
        except Exception:
            pass
    return special


async def unassigned_workload(db: AsyncSession) -> list[dict]:
    """还没分给人的活：每个启用项目里 assigned_to 为空的任务有几个、里面抓挠几段、疑似几条。
    分配之前看这个决定给谁、给多少。"""
    rows = (await db.execute(
        select(Task.project_id, Project.name, func.count(Task.id))
        .join(Project, Project.id == Task.project_id)
        .where(Task.assigned_to.is_(None), Project.is_active.is_(True),
               Task.status.in_((TaskStatus.PENDING_ASSIGN, TaskStatus.IN_PROGRESS, TaskStatus.REJECTED)))
        .group_by(Task.project_id, Project.name))).all()
    bg_unass = _blind_gold_unassigned_rows()
    if not rows:
        return bg_unass
    pids = [r[0] for r in rows]
    is_scratch = LabelDefinition.display_name.like(f"{SCRATCH_PREFIX}%")
    pend = ((AnnotationLabelItem.source_type == LabelItemSource.ai_generated)
            & (AnnotationLabelItem.ai_confirmed.is_(False)) & (AnnotationLabelItem.is_modified.is_(False))
            & (AnnotationLabelItem.uncertain.is_(False)))
    scratch = {p: (int(n or 0), int(x or 0)) for p, n, x in (await db.execute(
        select(Task.project_id, func.sum(case((is_scratch, 1), else_=0)), func.sum(case((is_scratch & pend, 1), else_=0)))
        .select_from(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .join(LabelDefinition, LabelDefinition.id == AnnotationLabelItem.label_id)
        .where(Task.project_id.in_(pids), Task.assigned_to.is_(None), AnnotationRecord.round_no == Task.round_no)
        .group_by(Task.project_id))).all()}
    cands = {p: (int(n), int(x or 0)) for p, n, x in (await db.execute(
        select(Task.project_id, func.count(AiCandidate.id),
               func.sum(case((AiCandidate.status == CandidateStatus.pending, 1), else_=0)))
        .select_from(AiCandidate).join(Task, Task.id == AiCandidate.task_id)
        .where(Task.project_id.in_(pids), Task.assigned_to.is_(None), AiCandidate.round_no == Task.round_no)
        .group_by(Task.project_id))).all()}
    out = []
    for pid, name, n in rows:
        s_total, s_pend = scratch.get(pid, (0, 0))
        c_total, c_pend = cands.get(pid, (0, 0))
        out.append({"project_id": pid, "project_name": name, "tasks_left": int(n),
                    "scratch_total": s_total, "scratch_pending": s_pend,
                    "cand_total": c_total, "cand_pending": c_pend})
    out.sort(key=lambda r: r["project_name"], reverse=True)
    return bg_unass + out


def _blind_gold_unassigned_rows() -> list[dict]:
    from pathlib import Path as _Path
    from app.core.config import settings as _cfg_settings
    bg_fp = _Path(_cfg_settings.nas_root) / "_smart_label_meta" / "blind_gold" / "slots.json"
    if not bg_fp.is_file():
        return []
    try:
        slots = json.loads(bg_fp.read_text(encoding="utf-8"))
        if not isinstance(slots, list):
            return []
        pending_slots = [
            s for s in slots
            if isinstance(s, dict) and not s.get("completed") and not s.get("updated_by")
        ]
        if not pending_slots:
            return []
        return [{
            "project_id": -102,
            "project_name": BLIND_GOLD_PROJECT,
            "kind": "blind_gold",
            "tasks_left": len(pending_slots),
            "scratch_total": 0,
            "scratch_pending": 0,
            "cand_total": 0,
            "cand_pending": 0,
        }]
    except Exception:
        return []


def pool_rates(eff: list[dict]) -> dict[str, float | None]:
    """全员每类中位耗时（每人至少 5 条实测才算数）。分配之前没有"这个人"，只能按全员算。"""
    def med_of(user: dict, cat: str) -> float | None:
        for c in user["categories"]:
            if c["category"] == cat and c["median_seconds"] is not None and c["n_timed"] >= 5:
                return c["median_seconds"]
        return None
    return {cat: _median([v for v in (med_of(e, cat) for e in eff) if v is not None])
            for cat in (SCRATCH_PREFIX, CAND_CATEGORY, SUBMIT_CATEGORY, APP_DELIVERY_CATEGORY)}


def hours_for(rates: dict[str, float | None], tasks_left: int, scratch_pending: int, cand_pending: int) -> dict:
    parts = {
        "scratch": scratch_pending * rates[SCRATCH_PREFIX] if rates[SCRATCH_PREFIX] is not None else None,
        "cand": cand_pending * rates[CAND_CATEGORY] if rates[CAND_CATEGORY] is not None else None,
        "tasks": tasks_left * rates[SUBMIT_CATEGORY] if rates[SUBMIT_CATEGORY] is not None else None,
    }
    known = [v for v in parts.values() if v is not None]
    total = sum(known) if known else None
    return {"hours_left": round(total / 3600, 1) if total is not None else None,
            "days_left": round(total / 3600 / 6, 1) if total is not None else None,
            "missing": [k for k, v in parts.items() if v is None]}


def estimate(ledger_rows: list[dict], eff: list[dict]) -> list[dict]:
    """按每个人实测的每条耗时，算每个（项目, 人）剩下的活还要多久。
    没测到那一类的速度（还没做过、或部署前的数据）就用全员中位数，再没有就空着。"""
    def med_of(user: dict | None, cat: str) -> float | None:
        if not user:
            return None
        for c in user["categories"]:
            if c["category"] == cat and c["median_seconds"] is not None and c["n_timed"] >= 5:
                return c["median_seconds"]
        return None

    by_uid = {e["user_id"]: e for e in eff}
    pool = {cat: _median([v for v in (med_of(e, cat) for e in eff) if v is not None])
            for cat in (SCRATCH_PREFIX, CAND_CATEGORY, SUBMIT_CATEGORY, APP_DELIVERY_CATEGORY)}
    # 每个任务除了抓挠/疑似之外的收尾（看别的类别、提交）：拿「提交任务」那一类的中位间隔当每任务固定开销
    out = []
    for r in ledger_rows:
        if r["done"]:
            continue
        u = by_uid.get(r["user_id"])
        if r.get("kind") == "app_delivery":
            own_app = med_of(u, APP_DELIVERY_CATEGORY)
            app_sec = own_app or pool[APP_DELIVERY_CATEGORY] or med_of(u, SCRATCH_PREFIX) or pool[SCRATCH_PREFIX]
            pend_n = int(r.get("scratch_pending") or 0)
            total_s = (pend_n * app_sec) if app_sec is not None else None
            tasks_left = max(0, int(r.get("tasks_total") or 0) - int(r.get("tasks_submitted") or 0))
            out.append({
                "project_id": r["project_id"], "project_name": r["project_name"],
                "kind": "app_delivery",
                "user_id": r["user_id"], "user_name": r["user_name"],
                "tasks_left": tasks_left, "scratch_pending": pend_n, "cand_pending": 0,
                "sec_per_scratch": app_sec, "sec_per_cand": None, "sec_per_task": None,
                "sec_per_app_review": app_sec,
                "using_pool": {"scratch": own_app is None, "cand": False, "tasks": False},
                "minutes_left": round(total_s / 60, 1) if total_s is not None else None,
                "hours_left": round(total_s / 3600, 2) if total_s is not None else None,
                "days_left": round(total_s / 3600 / 6, 2) if total_s is not None else None,
                "missing": [] if app_sec is not None else ["scratch"],
            })
            continue
        s_sec = med_of(u, SCRATCH_PREFIX) or pool[SCRATCH_PREFIX]
        c_sec = med_of(u, CAND_CATEGORY) or pool[CAND_CATEGORY]
        t_sec = med_of(u, SUBMIT_CATEGORY) or pool[SUBMIT_CATEGORY]
        tasks_left = r["tasks_total"] - r["tasks_submitted"]
        parts = {
            "scratch": (r["scratch_pending"] * s_sec) if s_sec is not None else None,
            "cand": (r["cand_pending"] * c_sec) if c_sec is not None else None,
            "tasks": (tasks_left * t_sec) if t_sec is not None else None,
        }
        known = [v for v in parts.values() if v is not None]
        # 每天按 6 小时有效标注时间折算成天
        total = sum(known) if known else None
        out.append({
            "project_id": r["project_id"], "project_name": r["project_name"],
            "user_id": r["user_id"], "user_name": r["user_name"],
            "tasks_left": tasks_left, "scratch_pending": r["scratch_pending"], "cand_pending": r["cand_pending"],
            "sec_per_scratch": s_sec, "sec_per_cand": c_sec, "sec_per_task": t_sec,
            "using_pool": {"scratch": med_of(u, SCRATCH_PREFIX) is None, "cand": med_of(u, CAND_CATEGORY) is None,
                           "tasks": med_of(u, SUBMIT_CATEGORY) is None},
            "hours_left": round(total / 3600, 1) if total is not None else None,
            "days_left": round(total / 3600 / 6, 1) if total is not None else None,
            "missing": [k for k, v in parts.items() if v is None],
        })
    return out

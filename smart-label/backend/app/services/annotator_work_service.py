"""标注员工作量：每一条提交的时间、用时、片段数，给审核页和「标注统计」页用。

一条 = 一个任务的一轮提交（annotation_records 里 submitted_at 不为空的行）。
  提交时间  record.submitted_at
  开始时间  这一轮**人第一次动手**的时刻：人加/改的第一条片段、或第一次判定候选，
            取最早的那个。不能用 record.created_at——AI 预标注一跑就把记录建了，
            那是机器动手的时刻，离人认领可能隔一天（2026-09-30 审核页上「用时 686 分」
            就是这么来的）
  用时      提交 - 开始。跨了饭点/下班的会虚高，前端按单条封顶
  片段数    这一轮的标注条目数
按 record 而不是按任务算，是因为驳回重标会有第二轮，两轮都是工作量。

**时区**：submitted_at / decided_at 写库时用的是 datetime.now(UTC)（存进去是 UTC 的
钟面），而 created_at 那些列是 MySQL 的 func.now()（容器时区，Asia/Shanghai）。两套
混在一张表里，直接相减差 8 小时、直接显示是凌晨 4 点交的活。这里统一换成本地时间
再往外给：UTC 的那几列 + 本机时区偏移。
"""

from __future__ import annotations

from datetime import date, datetime, timedelta

from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.ai_candidate import AiCandidate, CandidateStatus
from app.models.annotation import AnnotationLabelItem, AnnotationRecord, LabelItemSource
from app.models.label import LabelDefinition
from app.models.project import Project
from app.models.sample import Sample
from app.models.task import Task, TaskStatus
from app.models.user import User

SCRATCH_PREFIX = "抓挠"


def local_offset() -> timedelta:
    return datetime.now().astimezone().utcoffset() or timedelta(0)


def utc_to_local(dt: datetime | None) -> datetime | None:
    """写库时用 datetime.now(UTC) 的列：读出来是 UTC 钟面（可能带 tz 也可能不带），换成本地 naive。"""
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone().replace(tzinfo=None)
    return dt + local_offset()


def _work_seconds(started: datetime | None, submitted: datetime | None) -> int | None:
    if started is None or submitted is None:
        return None
    s = (submitted - started).total_seconds()
    return int(s) if s >= 0 else None


def _iso(dt: datetime | None) -> str | None:
    return dt.isoformat(timespec="seconds") if dt else None


async def _first_touch(db: AsyncSession, recs: list[AnnotationRecord]) -> dict[int, datetime]:
    """{record_id: 人第一次动手的本地时间}。人加/改的片段（created_by 不空）和判定候选，取最早。"""
    if not recs:
        return {}
    rec_ids = [r.id for r in recs]
    first: dict[int, datetime] = {}
    for i in range(0, len(rec_ids), 1000):
        rows = (await db.execute(
            select(AnnotationLabelItem.annotation_record_id, func.min(AnnotationLabelItem.created_at))
            .where(AnnotationLabelItem.annotation_record_id.in_(rec_ids[i:i + 1000]),
                   AnnotationLabelItem.created_by.is_not(None))
            .group_by(AnnotationLabelItem.annotation_record_id))).all()
        for rid, t in rows:
            if t is not None:
                first[rid] = t
    # 候选判定：按 (task, round) 对回 record
    by_task_round = {(r.task_id, r.round_no): r.id for r in recs}
    task_ids = list({r.task_id for r in recs})
    for i in range(0, len(task_ids), 1000):
        rows = (await db.execute(
            select(AiCandidate.task_id, AiCandidate.round_no, func.min(AiCandidate.decided_at))
            .where(AiCandidate.task_id.in_(task_ids[i:i + 1000]), AiCandidate.decided_at.is_not(None))
            .group_by(AiCandidate.task_id, AiCandidate.round_no))).all()
        for tid, rn, t in rows:
            rid = by_task_round.get((tid, rn))
            if rid is None or t is None:
                continue
            t = utc_to_local(t)
            if rid not in first or t < first[rid]:
                first[rid] = t
    return first


async def _scratch_counts(db: AsyncSession, recs: list[AnnotationRecord]) -> dict[int, dict]:
    """{record_id: {item_count, scratch_items, scratch_pending}}：这一轮几段、其中抓挠几段、抓挠里 AI 给的还没人确认的几段。"""
    if not recs:
        return {}
    rec_ids = [r.id for r in recs]
    is_scratch = LabelDefinition.display_name.like(f"{SCRATCH_PREFIX}%")
    pending = ((AnnotationLabelItem.source_type == LabelItemSource.ai_generated)
               & (AnnotationLabelItem.ai_confirmed.is_(False))
               & (AnnotationLabelItem.is_modified.is_(False))
               & (AnnotationLabelItem.uncertain.is_(False)))
    out: dict[int, dict] = {}
    for i in range(0, len(rec_ids), 1000):
        rows = (await db.execute(
            select(AnnotationLabelItem.annotation_record_id,
                   func.count(AnnotationLabelItem.id),
                   func.sum(case((is_scratch, 1), else_=0)),
                   func.sum(case((is_scratch & pending, 1), else_=0)))
            .join(LabelDefinition, LabelDefinition.id == AnnotationLabelItem.label_id)
            .where(AnnotationLabelItem.annotation_record_id.in_(rec_ids[i:i + 1000]))
            .group_by(AnnotationLabelItem.annotation_record_id))).all()
        for rid, n, ns, npend in rows:
            out[rid] = {"item_count": int(n), "scratch_items": int(ns or 0), "scratch_pending": int(npend or 0)}
    return out


async def _cand_counts(db: AsyncSession, tasks) -> dict[int, dict]:
    """{task_id: {cand_total, cand_pending}} 当前轮的候选。"""
    if not tasks:
        return {}
    pairs = {(t.id, t.round_no) for t in tasks}
    task_ids = [t.id for t in tasks]
    out: dict[int, dict] = {}
    for i in range(0, len(task_ids), 1000):
        rows = (await db.execute(
            select(AiCandidate.task_id, AiCandidate.round_no, func.count(AiCandidate.id),
                   func.sum(case((AiCandidate.status == CandidateStatus.pending, 1), else_=0)))
            .where(AiCandidate.task_id.in_(task_ids[i:i + 1000]))
            .group_by(AiCandidate.task_id, AiCandidate.round_no))).all()
        for tid, rn, n, npend in rows:
            if (tid, rn) in pairs:
                out[tid] = {"cand_total": int(n), "cand_pending": int(npend or 0)}
    return out


_NO_ITEMS = {"item_count": 0, "scratch_items": 0, "scratch_pending": 0}
_NO_CANDS = {"cand_total": 0, "cand_pending": 0}


async def record_briefs(db: AsyncSession, tasks) -> dict[int, dict]:
    """审核队列用：{task_id: {submitted_at, started_at, work_seconds, item_count,
    scratch_items, scratch_pending, cand_total, cand_pending}}，取每个任务当前轮。"""
    tasks = list(tasks)
    if not tasks:
        return {}
    pairs = {(t.id, t.round_no) for t in tasks}
    recs = [r for r in (await db.execute(
        select(AnnotationRecord).where(AnnotationRecord.task_id.in_([t.id for t in tasks])))).scalars().all()
            if (r.task_id, r.round_no) in pairs]
    first = await _first_touch(db, recs)
    counts = await _scratch_counts(db, recs)
    cands = await _cand_counts(db, tasks)
    out: dict[int, dict] = {t.id: dict(cands.get(t.id, _NO_CANDS)) for t in tasks}
    for r in recs:
        submitted = utc_to_local(r.submitted_at)
        started = first.get(r.id)
        out[r.task_id].update({
            "submitted_at": submitted, "started_at": started,
            "work_seconds": _work_seconds(started, submitted),
            **counts.get(r.id, _NO_ITEMS),
        })
    return out


async def annotator_work(db: AsyncSession, date_from: date, date_to: date,
                         user_id: int | None = None) -> dict:
    """[date_from, date_to]（本地日期）内的提交明细 + 候选判定明细。"""
    off = local_offset()
    lo = datetime.combine(date_from, datetime.min.time()) - off          # 换回 UTC 钟面去查
    hi = datetime.combine(date_to + timedelta(days=1), datetime.min.time()) - off
    q = (
        select(AnnotationRecord, Task, User.id, User.display_name, User.username,
               Project.id, Project.name, Sample.sample_code, Sample.video_duration_sec)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .join(Project, Project.id == Task.project_id)
        .join(Sample, Sample.id == Task.sample_id)
        .outerjoin(User, User.id == Task.assigned_to)
        .where(AnnotationRecord.submitted_at.is_not(None),
               AnnotationRecord.submitted_at >= lo, AnnotationRecord.submitted_at < hi)
        .order_by(AnnotationRecord.submitted_at.asc())
    )
    if user_id is not None:
        q = q.where(Task.assigned_to == user_id)
    rows = (await db.execute(q)).all()
    recs = [r[0] for r in rows]
    tasks_by_id = {r[1].id: r[1] for r in rows}
    first = await _first_touch(db, recs)
    counts = await _scratch_counts(db, recs)
    cands = await _cand_counts(db, list(tasks_by_id.values()))
    submissions = []
    for rec, task, uid, dn, un, pid, pname, code, dur in rows:
        submitted = utc_to_local(rec.submitted_at)
        started = first.get(rec.id)
        submissions.append({
            "task_id": task.id, "round_no": rec.round_no, "status": task.status.value,
            "user_id": uid, "user_name": (dn or un) if uid is not None else None,
            "project_id": pid, "project_name": pname,
            "sample_code": code, "video_duration_sec": dur,
            "submitted_at": _iso(submitted), "started_at": _iso(started),
            "work_seconds": _work_seconds(started, submitted),
            **counts.get(rec.id, _NO_ITEMS),
            **cands.get(task.id, _NO_CANDS),
        })

    # 候选判定：每判一条算一次动作，跟提交任务分开数——一天判 200 条候选和交 5 个任务
    # 是两种工作量，混在一起谁都看不清
    cq = (
        select(AiCandidate.decided_at, AiCandidate.status, AiCandidate.label_name, AiCandidate.task_id,
               User.id, User.display_name, User.username, Project.id, Project.name)
        .join(Task, Task.id == AiCandidate.task_id)
        .join(Project, Project.id == Task.project_id)
        .outerjoin(User, User.id == AiCandidate.decided_by)
        .where(AiCandidate.decided_at.is_not(None), AiCandidate.decided_at >= lo, AiCandidate.decided_at < hi)
        .order_by(AiCandidate.decided_at.asc())
    )
    if user_id is not None:
        cq = cq.where(AiCandidate.decided_by == user_id)
    decisions = [{
        "decided_at": _iso(utc_to_local(d)), "status": st.value if hasattr(st, "value") else str(st),
        "label_name": ln, "task_id": tid,
        "user_id": uid, "user_name": (dn or un) if uid is not None else None,
        "project_id": pid, "project_name": pname,
    } for d, st, ln, tid, uid, dn, un, pid, pname in (await db.execute(cq)).all()]

    # 看皮肤照片评级：给一只狗那一次评一档算一次（改评级会覆盖，按最后一次的时间）。
    # 时间是数据库本地时间（func.now()），跟上面 UTC 的那两种不一样，不用换算
    from app.models.skin_photo_rating import SkinPhotoRating
    llo = datetime.combine(date_from, datetime.min.time())
    lhi = datetime.combine(date_to + timedelta(days=1), datetime.min.time())
    at = func.coalesce(SkinPhotoRating.updated_at, SkinPhotoRating.created_at)
    rq = (select(at, SkinPhotoRating.grade, SkinPhotoRating.folder, SkinPhotoRating.dog_folder,
                 User.id, User.display_name, User.username)
          .join(User, User.id == SkinPhotoRating.user_id)
          .where(at >= llo, at < lhi).order_by(at.asc()))
    if user_id is not None:
        rq = rq.where(SkinPhotoRating.user_id == user_id)
    ratings = [{
        "rated_at": _iso(t), "grade": g, "folder": f, "dog_folder": dog,
        "user_id": uid, "user_name": dn or un,
    } for t, g, f, dog, uid, dn, un in (await db.execute(rq)).all()]
    # App 数据交付人工复核（NAS reviews/*.json）：按复核时间 updated_at 归入 [date_from, date_to]
    app_reviews: list[dict] = []
    try:
        import asyncio as _aio
        import json as _json
        from app.api.v1.app_delivery import REVIEWS_DIR as _REVIEWS_DIR
        u_all = (await db.execute(select(User.id, User.username, User.display_name))).all()
        umap: dict[str, tuple[int, str]] = {}
        for _uid, _un, _dn in u_all:
            label_u = _dn or _un or str(_uid)
            if _un:
                umap[str(_un).strip().lower()] = (int(_uid), label_u)
            if _dn:
                umap[str(_dn).strip().lower()] = (int(_uid), label_u)
        lo_local = datetime.combine(date_from, datetime.min.time())
        hi_local = datetime.combine(date_to + timedelta(days=1), datetime.min.time())

        def _scan_app_revs() -> list[dict]:
            rows_r: list[dict] = []
            if not _REVIEWS_DIR.is_dir():
                return rows_r
            for fp in sorted(_REVIEWS_DIR.glob("*.json")):
                if fp.name.startswith("_"):
                    continue
                try:
                    d = _json.loads(fp.read_text(encoding="utf-8"))
                except Exception:
                    continue
                for rv in (d.get("items") or {}).values():
                    if not isinstance(rv, dict) or not rv.get("verdict"):
                        continue
                    rname = str(rv.get("reviewer") or "").strip().lower()
                    hit_u = umap.get(rname)
                    if not hit_u:
                        continue
                    ruid, rdisp = hit_u
                    if user_id is not None and ruid != user_id:
                        continue
                    ut = str(rv.get("updated_at") or "").strip()
                    if len(ut) < 19:
                        continue
                    try:
                        dt = datetime.strptime(ut[:19], "%Y-%m-%d %H:%M:%S")
                    except ValueError:
                        continue
                    if lo_local <= dt < hi_local:
                        rows_r.append({
                            "reviewed_at": dt.isoformat(timespec="seconds"),
                            "date": str(rv.get("date") or fp.stem),
                            "site": str(rv.get("site") or ""),
                            "dog_name": str(rv.get("dog_name") or ""),
                            "pred_class_name": str(rv.get("pred_class_name") or "抓挠"),
                            "verdict": str(rv.get("verdict") or ""),
                            "user_id": ruid,
                            "user_name": rdisp,
                        })
            rows_r.sort(key=lambda x: x["reviewed_at"])
            return rows_r

        app_reviews = await _aio.to_thread(_scan_app_revs)
    except Exception:
        pass

    return {"submissions": submissions, "candidate_decisions": decisions, "photo_ratings": ratings, "app_reviews": app_reviews}


async def project_progress(db: AsyncSession, only_active: bool = True) -> list[dict]:
    """每个项目：任务交了几个、抓挠片段确认了几段、疑似候选判了几条。
    给「每天必须把抓挠片段和疑似抓挠看完」这个要求一个能看的完成度。"""
    pq = select(Project)
    if only_active:
        pq = pq.where(Project.is_active.is_(True))
    projects = (await db.execute(pq.order_by(Project.name.desc()))).scalars().all()
    if not projects:
        return []
    pids = [p.id for p in projects]
    done_states = (TaskStatus.SUBMITTED, TaskStatus.APPROVED)
    task_rows = (await db.execute(
        select(Task.project_id, func.count(Task.id),
               func.sum(case((Task.status.in_(done_states), 1), else_=0)),
               func.sum(case((Task.status == TaskStatus.APPROVED, 1), else_=0)))
        .where(Task.project_id.in_(pids)).group_by(Task.project_id))).all()
    tasks = {pid: (int(n), int(d or 0), int(a or 0)) for pid, n, d, a in task_rows}

    is_scratch = LabelDefinition.display_name.like(f"{SCRATCH_PREFIX}%")
    pending = ((AnnotationLabelItem.source_type == LabelItemSource.ai_generated)
               & (AnnotationLabelItem.ai_confirmed.is_(False))
               & (AnnotationLabelItem.is_modified.is_(False))
               & (AnnotationLabelItem.uncertain.is_(False)))
    item_rows = (await db.execute(
        select(Task.project_id,
               func.sum(case((is_scratch, 1), else_=0)),
               func.sum(case((is_scratch & pending, 1), else_=0)))
        .select_from(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .join(LabelDefinition, LabelDefinition.id == AnnotationLabelItem.label_id)
        .where(Task.project_id.in_(pids), AnnotationRecord.round_no == Task.round_no)
        .group_by(Task.project_id))).all()
    scratch = {pid: (int(n or 0), int(p or 0)) for pid, n, p in item_rows}

    cand_rows = (await db.execute(
        select(Task.project_id, func.count(AiCandidate.id),
               func.sum(case((AiCandidate.status == CandidateStatus.pending, 1), else_=0)))
        .select_from(AiCandidate).join(Task, Task.id == AiCandidate.task_id)
        .where(Task.project_id.in_(pids), AiCandidate.round_no == Task.round_no)
        .group_by(Task.project_id))).all()
    cands = {pid: (int(n), int(p or 0)) for pid, n, p in cand_rows}

    cats = await _category_stats(db, pids, pending)
    cand_kind_rows = (await db.execute(
        select(Task.project_id, AiCandidate.label_name, func.count(AiCandidate.id),
               func.sum(case((AiCandidate.status == CandidateStatus.pending, 1), else_=0)))
        .select_from(AiCandidate).join(Task, Task.id == AiCandidate.task_id)
        .where(Task.project_id.in_(pids), AiCandidate.round_no == Task.round_no)
        .group_by(Task.project_id, AiCandidate.label_name))).all()
    cand_kinds: dict[int, dict[str, dict[str, int]]] = {}
    for pid, name, n_c, p_c in cand_kind_rows:
        cand_kinds.setdefault(pid, {})[name] = {"n": int(n_c), "pending": int(p_c or 0)}

    out = []
    for p in projects:
        n, done, approved = tasks.get(p.id, (0, 0, 0))
        if n == 0:
            continue
        s_total, s_pending = scratch.get(p.id, (0, 0))
        c_total, c_pending = cands.get(p.id, (0, 0))
        out.append({
            "project_id": p.id, "project_name": p.name,
            "tasks_total": n, "tasks_submitted": done, "tasks_approved": approved,
            "scratch_total": s_total, "scratch_pending": s_pending,
            "cand_total": c_total, "cand_pending": c_pending,
            "categories": cats.get(p.id, []),
            "cand_labels": cand_kinds.get(p.id, {}),
        })
    return out


async def _category_stats(db: AsyncSession, pids: list[int], pending,
                          statuses: list[TaskStatus] | None = None) -> dict[int, list[dict]]:
    """每个项目、每个大类（顶层类别）的片段：几段、多少秒、人确认过几段、AI 给的还没人看几段、在几个任务里。

    审核页要看「整个项目各类标得怎么样」——比如舔几乎没有，就去要求标注员补。按大类汇总：
    子类（舔-前左爪）算进父类（舔）；没挂父类、但名字是「抓挠-头颈耳」这种的，按「-」前面那截归类。
    项目里有、但一段都没有的大类也列出来（n=0）——"没有"本身就是要看的信息。

    statuses 给了就只算这些状态的任务（数据集统计只看审核通过的）。
    confirmed_seconds：人确认 / 改过 / 自己加、且不是待定的那部分时长（导出 scope=reviewed 只取这些）。"""
    labels = (await db.execute(
        select(LabelDefinition).where(LabelDefinition.project_id.in_(pids))
    )).scalars().all()
    by_id = {l.id: l for l in labels}

    def cat_of(lid: int) -> str:
        cur, seen = by_id.get(lid), set()
        while cur is not None and cur.parent_id is not None and cur.parent_id in by_id and cur.id not in seen:
            seen.add(cur.id)
            cur = by_id[cur.parent_id]
        return (cur.display_name if cur else str(lid)).split("-")[0]

    confirmed = ((AnnotationLabelItem.source_type == LabelItemSource.human_added)
                 | AnnotationLabelItem.ai_confirmed.is_(True) | AnnotationLabelItem.is_modified.is_(True))
    rows = (await db.execute(
        select(Task.project_id, AnnotationLabelItem.label_id, func.count(AnnotationLabelItem.id),
               func.sum(AnnotationLabelItem.end_time_ms - AnnotationLabelItem.start_time_ms),
               func.sum(case((confirmed & AnnotationLabelItem.uncertain.is_(False), 1), else_=0)),
               func.sum(case((pending, 1), else_=0)),
               func.count(func.distinct(Task.id)),
               func.sum(case((confirmed & AnnotationLabelItem.uncertain.is_(False),
                              AnnotationLabelItem.end_time_ms - AnnotationLabelItem.start_time_ms), else_=0)))
        .select_from(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .where(Task.project_id.in_(pids), AnnotationRecord.round_no == Task.round_no,
               *([Task.status.in_(statuses)] if statuses else []))
        .group_by(Task.project_id, AnnotationLabelItem.label_id))).all()

    out: dict[int, dict[str, dict]] = {}
    # 先把每个项目里启用的大类都放上（n=0），顺序按标签的排序号
    for l in sorted(labels, key=lambda x: (x.sort_order, x.id)):
        if not l.is_active:
            continue
        c = cat_of(l.id)
        d = out.setdefault(l.project_id, {})
        if c not in d:
            color = next((x.color for x in labels if x.project_id == l.project_id and x.display_name == c), None)
            d[c] = {"name": c, "color": color or l.color, "n": 0, "seconds": 0.0, "confirmed": 0, "pending": 0,
                    "tasks": 0, "sub": {}, "confirmed_seconds": 0.0}
    for pid, lid, n, ms, conf, pend, ntask, conf_ms in rows:
        c = cat_of(lid)
        d = out.setdefault(pid, {}).setdefault(c, {"name": c, "color": by_id[lid].color if lid in by_id else None,
                                                  "n": 0, "seconds": 0.0, "confirmed": 0, "pending": 0,
                                                  "tasks": 0, "sub": {}, "confirmed_seconds": 0.0})
        d["n"] += int(n)
        d["seconds"] += float(ms or 0) / 1000.0
        d["confirmed"] += int(conf or 0)
        d["pending"] += int(pend or 0)
        d["confirmed_seconds"] += float(conf_ms or 0) / 1000.0
        # 同一个任务里好几个子类各算一次，这里是上限；够用来看"分布在多少任务里"
        d["tasks"] += int(ntask)
        name = by_id[lid].display_name if lid in by_id else str(lid)
        d["sub"][name] = d["sub"].get(name, 0) + int(n)
    return {pid: [{**v, "seconds": round(v["seconds"], 1), "confirmed_seconds": round(v["confirmed_seconds"], 1)}
                  for v in d.values()] for pid, d in out.items()}


async def dataset_stats(db: AsyncSession, project_ids: list[int] | None = None) -> dict:
    """可用数据的类别统计：审核通过的任务里各大类多少段、多长、占比——看这批数据类别均不均衡。

    跟导出训练集同一个口径：没指定项目就取全部启用中的项目（停用的是「按日期拆分」后留着对照的原项目，
    算进来会重复）。同时给「其中人确认过」的那部分：审核通过的任务里还可能有没人看过的纯 AI 片段，
    导出时 scope=approved 会带上它们、scope=reviewed 不带。"""
    pq = select(Project.id, Project.name)
    pq = pq.where(Project.id.in_(project_ids)) if project_ids else pq.where(Project.is_active.is_(True))
    projects = (await db.execute(pq)).all()
    pids = [p for p, _ in projects]
    if not pids:
        return {"projects": [], "n_tasks": 0, "categories": []}
    n_tasks = int((await db.execute(
        select(func.count(Task.id)).where(Task.project_id.in_(pids), Task.status == TaskStatus.APPROVED)
    )).scalar() or 0)
    pending = ((AnnotationLabelItem.source_type == LabelItemSource.ai_generated)
               & (AnnotationLabelItem.ai_confirmed.is_(False))
               & (AnnotationLabelItem.is_modified.is_(False))
               & (AnnotationLabelItem.uncertain.is_(False)))
    per = await _category_stats(db, pids, pending, statuses=[TaskStatus.APPROVED])
    merged: dict[str, dict] = {}
    for cats in per.values():
        for c in cats:
            m = merged.setdefault(c["name"], {**c, "n": 0, "seconds": 0.0, "confirmed": 0, "pending": 0,
                                              "tasks": 0, "confirmed_seconds": 0.0, "sub": {}})
            m["color"] = m["color"] or c["color"]
            for k in ("n", "seconds", "confirmed", "pending", "tasks", "confirmed_seconds"):
                m[k] += c[k]
            for k, v in c["sub"].items():
                m["sub"][k] = m["sub"].get(k, 0) + v
    cats = sorted(merged.values(), key=lambda c: -c["seconds"])
    for c in cats:
        c["seconds"] = round(c["seconds"], 1)
        c["confirmed_seconds"] = round(c["confirmed_seconds"], 1)
    return {"projects": [{"id": p, "name": n} for p, n in projects], "n_tasks": n_tasks, "categories": cats}

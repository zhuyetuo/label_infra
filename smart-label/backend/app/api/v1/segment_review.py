"""
片段审核：审核、退回、修改的最小单位是**一条片段**，不是一整个任务。

为什么要它：人手少，不可能把所有项目的片段都标完、审完再用。实际要做的是
「重点补某几类想识别的数据」——挑一个类别（比如 抓挠-头颈耳），跨所有项目、所有
任务把这一类片段一条条看：起止准不准、类别对不对、有没有混进别的动作。
通过的才算高质量数据；导出训练集可以只要这些（scope=seg_approved）。

流程：
  审核员 / 管理员  选类别 → 领一批（领了别人看不到，过期自动放回）→ 逐条
                   「通过」/「退回（写原因）」/ 直接改好起止或类别再通过
  标注员          「退回给我的片段」里逐条改；改了起止 / 类别就自动回到待审，
                   没改也确认没问题的点「改好了」
原来按整个任务提交 / 审核的流程照旧，两套并存。
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user
from app.db.session import get_db
from app.models.annotation import AnnotationLabelItem, AnnotationRecord, LabelItemSource
from app.models.label import LabelDefinition
from app.models.project import Project
from app.models.sample import Sample
from app.models.task import Task
from app.models.user import User, UserRole
from app.schemas.envelope import ok
from app.services import label_tree
from app.services.task_scope import exclude_sensitive, is_privileged

router = APIRouter(prefix="/segments", tags=["segment-review"])

STATUSES = ("pending", "returned", "approved")
# 领一批默认留多久：一个人一天审得完；过了还没处理就放回去给别人
CLAIM_HOURS = 24


def _now() -> datetime:
    return datetime.now()


def _decided_at() -> datetime:
    """ai_candidates.decided_at 这一列按 UTC 存（跟工作台里的决定、提交时间一致），
    读的时候统一 +本地时差。别的 DATETIME 列（touched_at 等）是库本地时间，别混用。"""
    return datetime.now(UTC).replace(tzinfo=None)


def _is_reviewer(user: User) -> bool:
    return user.role in (UserRole.admin, UserRole.super_admin, UserRole.reviewer)


def _base(user: User):
    """当前轮、活跃项目、不是「待定」的片段，按角色限范围。"""
    q = (
        select(AnnotationLabelItem, Task, Sample.sample_code, Project.name)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .join(Sample, Sample.id == Task.sample_id)
        .join(Project, Project.id == Task.project_id)
        .where(
            AnnotationRecord.round_no == Task.round_no,
            Project.is_active.is_(True),
            AnnotationLabelItem.uncertain.is_(False),
        )
    )
    if is_privileged(user):
        return q
    q = exclude_sensitive(q, user)
    if user.role == UserRole.reviewer:
        return q
    # 标注员：只看自己名下任务里的片段（「退回给我的」）
    return q.where(Task.assigned_to == user.id)


def _touched():
    """人碰过的片段：点过「通过」、改过、或者本来就是人加的。没人看过的纯 AI 片段不进审核。"""
    return or_(
        AnnotationLabelItem.ai_confirmed.is_(True),
        AnnotationLabelItem.is_modified.is_(True),
        AnnotationLabelItem.source_type == LabelItemSource.human_added,
    )


def _status_cond(s: str):
    if s == "pending":
        # 打了 🔖 备忘的「先放着」，不进待审队列（清掉备忘就回来）
        return AnnotationLabelItem.seg_status.is_(None) & AnnotationLabelItem.marks.is_(None)
    return AnnotationLabelItem.seg_status == s


def _free_for(user_id: int):
    """没被别人领着的：没人领、领了过期了、或者就是自己领的。"""
    return or_(
        AnnotationLabelItem.seg_claimed_by.is_(None),
        AnnotationLabelItem.seg_claim_expires_at < _now(),
        AnnotationLabelItem.seg_claimed_by == user_id,
    )


def _mine(user_id: int):
    return and_(AnnotationLabelItem.seg_claimed_by == user_id, AnnotationLabelItem.seg_claim_expires_at >= _now())


async def _label_ids(db: AsyncSession, label_id: int | None, label_name: str | None = None) -> set[int] | None:
    """要审的类别 → 标签 id。按**名字**跨项目找：标签是每个项目各一套的，同一个
    「抓挠-头颈耳」在每个项目里 id 都不一样，按 id 只能审一个项目。
    选了「抓挠」也包括它底下的「抓挠-头颈耳」这些细类。"""
    if label_name:
        ids = set((await db.execute(
            select(LabelDefinition.id).where(LabelDefinition.display_name == label_name))).scalars().all())
        return await label_tree.expand_ids(db, ids) if ids else {-1}
    if label_id is None:
        return None
    return await label_tree.expand_ids(db, {label_id})


_DUR = AnnotationLabelItem.end_time_ms - AnnotationLabelItem.start_time_ms


def _order(order: str):
    """long = 最长的先（长片段往往更干净，先审先进数据池）；默认按任务、时间顺序"""
    if order == "long":
        return (_DUR.desc(), AnnotationLabelItem.id)
    return (Task.id, AnnotationLabelItem.start_time_ms)


def _filters(q, *, label_ids, source: str, project_id: int | None, min_sec: float | None = None):
    if min_sec:
        q = q.where(_DUR >= int(min_sec * 1000))
    if label_ids is not None:
        q = q.where(AnnotationLabelItem.label_id.in_(label_ids))
    if source != "all":
        q = q.where(_touched())
    if project_id:
        q = q.where(Task.project_id == project_id)
    return q


@router.get("/returned-summary")
async def returned_summary(db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """退回给我、还没改好的片段有多少，按项目分。

    给标注员的红色数字用（左侧菜单「退回的片段」、项目列表每一行）：审核员退回了
    几十条，不用再私聊一个个通知。标注员只算自己名下任务里的；管理员 / 审核员按可见范围算。"""
    rows = (await db.execute(
        _base(user).where(_status_cond("returned"))
        .with_only_columns(Task.project_id, func.count())
        .group_by(Task.project_id)
    )).all()
    by_project = {int(pid): int(n) for pid, n in rows}
    return ok({"total": sum(by_project.values()), "by_project": by_project})


@router.get("/queue")
async def queue(
    label_id: int | None = None,
    label_name: str | None = None,
    seg_status: str = "pending",
    source: str = "touched",
    project_id: int | None = None,
    mine: bool = False,
    limit: int = 300,
    min_sec: float | None = None,
    order: str = "time",
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """片段列表 + 各状态的条数。mine = 只看我领着的。"""
    if seg_status not in (*STATUSES, "all"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "seg_status 只能是 pending / returned / approved / all")
    label_ids = await _label_ids(db, label_id, label_name)
    base = _filters(_base(user), label_ids=label_ids, source=source, project_id=project_id, min_sec=min_sec)

    q = base
    if seg_status != "all":
        q = q.where(_status_cond(seg_status))
    if mine:
        q = q.where(_mine(user.id))
    elif _is_reviewer(user) and seg_status == "pending":
        # 待审的只列没被别人领走的，免得两个人审同一条
        q = q.where(_free_for(user.id))
    rows = (await db.execute(q.order_by(*_order(order)).limit(max(1, min(limit, 2000))))).all()

    # 各状态多少条（同样的类别 / 来源 / 项目筛选），给页面顶上那排数字
    counts: dict[str, int] = {}
    sub = base.with_only_columns(AnnotationLabelItem.seg_status, func.count()).group_by(AnnotationLabelItem.seg_status)
    for st, n in (await db.execute(sub)).all():
        counts[st or "pending"] = counts.get(st or "pending", 0) + int(n)
    mine_n = (await db.execute(base.with_only_columns(func.count()).where(_mine(user.id)))).scalar_one()

    names = await _label_names(db)
    uids = {r[0].seg_claimed_by for r in rows} | {r[0].seg_reviewed_by for r in rows} | {r[0].review_flag_by for r in rows}
    unames = await _user_names(db, {u for u in uids if u})
    return ok({
        "counts": {s: counts.get(s, 0) for s in STATUSES},
        "mine": int(mine_n),
        "items": [_out(it, task, code, pname, names, unames) for it, task, code, pname in rows],
    })


def _out(it: AnnotationLabelItem, task: Task, sample_code: str, project_name: str,
         names: dict[int, str], unames: dict[int, str]) -> dict:
    claimed = it.seg_claimed_by if (it.seg_claim_expires_at and it.seg_claim_expires_at >= _now()) else None
    return {
        "id": it.id,
        "task_id": task.id,
        "task_status": task.status.value if hasattr(task.status, "value") else str(task.status),
        "project_id": task.project_id,
        "project_name": project_name,
        "sample_code": sample_code,
        "label_id": it.label_id,
        "label_name": names.get(it.label_id, f"#{it.label_id}"),
        "start_time_ms": it.start_time_ms,
        "end_time_ms": it.end_time_ms,
        "source_type": it.source_type.value if hasattr(it.source_type, "value") else str(it.source_type),
        "ai_confirmed": bool(it.ai_confirmed),
        "is_modified": bool(it.is_modified),
        "ai_confidence": it.ai_confidence,
        "ai_model_label": it.ai_model_label,
        "from_candidate_id": it.from_candidate_id,
        "seg_status": it.seg_status or "pending",
        "review_note": it.review_note,
        "review_flag_by_name": unames.get(it.review_flag_by) if it.review_flag_by else None,
        "seg_reviewed_by_name": unames.get(it.seg_reviewed_by) if it.seg_reviewed_by else None,
        "seg_reviewed_at": it.seg_reviewed_at.isoformat(sep=" ", timespec="minutes") if it.seg_reviewed_at else None,
        "claimed_by": claimed,
        "claimed_by_name": unames.get(claimed) if claimed else None,
        "n_boundary_edits": (it.boundary_edits or "").count('"from"'),
    }


async def _label_names(db: AsyncSession) -> dict[int, str]:
    return {i: n for i, n in (await db.execute(select(LabelDefinition.id, LabelDefinition.display_name))).all()}


async def _user_names(db: AsyncSession, ids: set[int]) -> dict[int, str]:
    if not ids:
        return {}
    rows = (await db.execute(select(User.id, User.display_name, User.username).where(User.id.in_(ids)))).all()
    return {i: dn or un for i, dn, un in rows}


class ClaimIn(BaseModel):
    label_id: int | None = None
    # 按名字跨项目领（推荐）；label_id 只领那一个项目的
    label_name: str | None = None
    n: int = Field(30, ge=1, le=500)
    source: str = "touched"
    project_id: int | None = None
    hours: int = Field(CLAIM_HOURS, ge=1, le=168)
    # 只领不短于这么多秒的；order=long 从最长的领起
    min_sec: float | None = Field(None, ge=0)
    order: str = "time"


@router.post("/claim")
async def claim(body: ClaimIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """按类别领一批待审的片段。领了别人在列表里就看不到这些；过期没审完自动放回。"""
    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能领片段来审")
    if body.label_id is None and not body.label_name:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "先选要审的类别")
    label_ids = await _label_ids(db, body.label_id, body.label_name)
    q = _filters(_base(user), label_ids=label_ids, source=body.source, project_id=body.project_id, min_sec=body.min_sec)
    # 只领还没人领（或领了过期）的；自己已经领着的不重复算
    q = q.where(_status_cond("pending"),
                or_(AnnotationLabelItem.seg_claimed_by.is_(None), AnnotationLabelItem.seg_claim_expires_at < _now()))
    ids = [r[0] for r in (await db.execute(
        q.with_only_columns(AnnotationLabelItem.id).order_by(*_order(body.order)).limit(body.n)
    )).all()]
    if ids:
        await db.execute(
            update(AnnotationLabelItem)
            .where(AnnotationLabelItem.id.in_(ids))
            .values(seg_claimed_by=user.id, seg_claim_expires_at=_now() + timedelta(hours=body.hours))
            .execution_options(synchronize_session=False)
        )
        await db.commit()
    return ok({"claimed": len(ids)})


class ReleaseIn(BaseModel):
    ids: list[int] | None = None


@router.post("/release")
async def release(body: ReleaseIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """把我领着的（全部或指定几条）放回去。"""
    stmt = update(AnnotationLabelItem).where(AnnotationLabelItem.seg_claimed_by == user.id)
    if body.ids:
        stmt = stmt.where(AnnotationLabelItem.id.in_(body.ids))
    r = await db.execute(stmt.values(seg_claimed_by=None, seg_claim_expires_at=None)
                         .execution_options(synchronize_session=False))
    await db.commit()
    return ok({"released": r.rowcount})


async def _load(db: AsyncSession, item_id: int, user: User) -> tuple[AnnotationLabelItem, Task]:
    row = (await db.execute(_base(user).where(AnnotationLabelItem.id == item_id))).first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在、不在当前这一轮，或者你看不到")
    return row[0], row[1]


def _check_not_taken(it: AnnotationLabelItem, user: User) -> None:
    # 管理员 / 超级管理员不受「别人领着」限制：复查别人审过的、直接改直接通过（领着的人那边会重新拉到）
    if user.role in (UserRole.admin, UserRole.super_admin):
        return
    if it.seg_claimed_by and it.seg_claimed_by != user.id and it.seg_claim_expires_at and it.seg_claim_expires_at >= _now():
        raise HTTPException(status.HTTP_409_CONFLICT, "这条被别人领去审了")


class DecideIn(BaseModel):
    # approved = 通过 / returned = 退回（要写原因）/ pending = 回到待审（标注员改好了、或撤回结论）
    decision: str
    note: str | None = Field(None, max_length=300)


@router.post("/{item_id}/decide")
async def decide(item_id: int, body: DecideIn, db: AsyncSession = Depends(get_db),
                 user: User = Depends(get_current_user)):
    it, task = await _load(db, item_id, user)
    now = _now()
    if body.decision in ("approved", "returned"):
        if not _is_reviewer(user):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能通过或退回片段")
        _check_not_taken(it, user)
        if body.decision == "returned":
            note = (body.note or "").strip()
            if not note:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "退回要写原因（起止不准 / 类别错了 / 混了别的动作…）")
            it.review_note, it.review_flag_by, it.review_flag_at = note, user.id, now
        else:
            it.review_note = it.review_flag_by = it.review_flag_at = None
            # 审核通过的 AI 片段就算确认过了（不然按片段导出时它还是"没人看过"）
            if it.source_type == LabelItemSource.ai_generated and not it.is_modified:
                it.ai_confirmed = True
        it.seg_status = body.decision
        it.seg_reviewed_by, it.seg_reviewed_at = user.id, now
        # 重新通过 = 重新认可：之前手动移出数据池的作废，跟着「通过」回到池里
        if body.decision == "approved" and it.pool_state == "out":
            it.pool_state = None
        it.seg_claimed_by = it.seg_claim_expires_at = None
    elif body.decision == "pending":
        # 标注员：退回给我的这条改好了（或者看过确认没问题），交回去重审
        if not _is_reviewer(user) and task.assigned_to != user.id:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "这条不在你名下")
        it.seg_status = None
        it.review_note = it.review_flag_by = it.review_flag_at = None
    else:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "decision 只能是 approved / returned / pending")
    it.touched_at, it.touched_by = now, user.id
    await db.commit()
    return ok({"id": it.id, "seg_status": it.seg_status or "pending"})


class EditIn(BaseModel):
    start_time_ms: int = Field(..., ge=0)
    end_time_ms: int = Field(..., ge=0)
    label_id: int | None = None


class SendBackIn(BaseModel):
    note: str | None = Field(None, max_length=300)


@router.post("/{item_id}/send-back-reviewer")
async def send_back_to_reviewer(item_id: int, body: SendBackIn, db: AsyncSession = Depends(get_db),
                                user: User = Depends(get_current_user)):
    """复查发现别人「通过」的这条有问题：撤销通过、领给原来通过它的人（3 天），让他自己重审。
    只有管理员 / 超级管理员能做。note 写进备忘备注，他打开就能看到为什么退回。"""

    if user.role not in (UserRole.admin, UserRole.super_admin):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有管理员能退回别人通过的片段")
    it, _task = await _load(db, item_id, user)
    if it.seg_status != "approved" or not it.seg_reviewed_by:
        raise HTTPException(status.HTTP_409_CONFLICT, "这条不是审核通过的，没有可以退回的人")
    who = it.seg_reviewed_by
    now = _now()
    it.seg_status = None
    it.seg_reviewed_by = it.seg_reviewed_at = None
    it.seg_claimed_by, it.seg_claim_expires_at = who, now + timedelta(days=3)
    if it.pool_state == "in":
        it.pool_state = None
    note = (body.note or "").strip()
    if note:
        it.mark_note = f"复查退回：{note}"[:300]
    it.touched_at, it.touched_by = now, user.id
    await db.commit()
    return ok({"id": it.id, "sent_to": who, "seg_status": "pending"})


@router.put("/{item_id}")
async def edit(item_id: int, body: EditIn, db: AsyncSession = Depends(get_db),
               user: User = Depends(get_current_user)):
    """在片段审核里直接改起止 / 类别。审核员改完接着「通过」；标注员改了就自动交回待审。"""
    from app.services.task_service import _append_boundary_edit

    if body.end_time_ms - body.start_time_ms < 100:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "结束要比开始晚至少 0.1 秒")
    it, task = await _load(db, item_id, user)
    reviewer = _is_reviewer(user)
    if not reviewer and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这条不在你名下")
    if reviewer:
        _check_not_taken(it, user)
    # 有人正开着这个任务在标也照样改：他下次存草稿时，前端拉草稿之后别人改过的片段
    # 不会被他手里的旧版本覆盖（save_draft 的 loaded_at），他那边会重新拉到这里改的
    if body.label_id is not None:
        exists = (await db.execute(select(LabelDefinition.id).where(
            LabelDefinition.id == body.label_id, LabelDefinition.project_id == task.project_id))).scalar_one_or_none()
        if exists is None:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "这个项目里没有这个标签")
    span_changed = (it.start_time_ms, it.end_time_ms) != (body.start_time_ms, body.end_time_ms)
    label_changed = body.label_id is not None and body.label_id != it.label_id
    if span_changed:
        it.boundary_edits = _append_boundary_edit(
            it.boundary_edits, (it.start_time_ms, it.end_time_ms), (body.start_time_ms, body.end_time_ms), user)
        it.start_time_ms, it.end_time_ms = body.start_time_ms, body.end_time_ms
    if label_changed:
        it.label_id = body.label_id
    if span_changed or label_changed:
        if it.source_type == LabelItemSource.ai_generated:
            it.is_modified = True
            it.ai_confirmed = False
        it.touched_at, it.touched_by = _now(), user.id
        if it.pool_state == "in":
            it.pool_state = None          # 手动加进数据池的，改过就要重新认可
        if not reviewer:
            # 标注员改了就算处理过退回意见，交回待审
            it.seg_status = None
            it.review_note = it.review_flag_by = it.review_flag_at = None
        else:
            # 审核员 / 管理员亲手改的就是认可的版本：直接算通过（进数据池），不用再点一次「通过」
            it.seg_status = "approved"
            it.seg_reviewed_by, it.seg_reviewed_at = user.id, _now()
            it.review_note = it.review_flag_by = it.review_flag_at = None
            it.seg_claimed_by = it.seg_claim_expires_at = None
    await db.commit()
    return ok({"id": it.id, "start_time_ms": it.start_time_ms, "end_time_ms": it.end_time_ms,
               "label_id": it.label_id, "seg_status": it.seg_status or "pending"})


class MarksIn(BaseModel):
    marks: list[str] = Field(default_factory=list)
    note: str | None = Field(None, max_length=300)


@router.put("/{item_id}/marks")
async def set_marks(item_id: int, body: MarksIn, db: AsyncSession = Depends(get_db),
                    user: User = Depends(get_current_user)):
    """打标记（复合类别 / 边界拿不准 / 画面跟 IMU 对不上 / 其它）。只看不改的时候也能打：
    标记只是记号，不动类别起止、不改审核状态。任务的标注员和审核员 / 管理员能打"""
    from app.services.task_service import clean_marks

    it, task = await _load(db, item_id, user)
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这条不在你名下")
    it.marks = clean_marks(",".join(body.marks))
    it.mark_note = (body.note or "").strip()[:300] or None
    await db.commit()
    return ok({"id": it.id, "marks": it.marks, "mark_note": it.mark_note})


class SplitIn(BaseModel):
    at_ms: int = Field(..., ge=0)


SPLIT_MIN_MS = 300


@router.delete("/{item_id}")
async def delete_item(item_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """删掉一条片段（重复的、标错不要的）。审核员 / 管理员不用认领，标注员只能删自己名下任务里的。

    标注员正开着这个任务也照样删：他下次存草稿时，前端拉草稿之后被删掉的片段不会被他手里
    的旧版本重建回来（save_draft 的 loaded_at）。
    从「疑似片段」确认来的那条，对应候选一起标成「排除」——不然打开工作台时「补回确认过的
    候选」会按候选再建一条回来。"""
    from app.models.ai_candidate import AiCandidate, CandidateStatus

    it, task = await _load(db, item_id, user)
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这条不在你名下")
    if it.from_candidate_id is not None:
        cand = await db.get(AiCandidate, it.from_candidate_id)
        if cand is not None and cand.status == CandidateStatus.confirmed:
            cand.status = CandidateStatus.rejected
            cand.decided_by, cand.decided_at = user.id, _decided_at()
    await db.delete(it)
    await db.commit()
    return ok({"id": item_id, "deleted": True})


class DedupeIn(BaseModel):
    task_id: int


@router.post("/dedupe")
async def dedupe(body: DedupeIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    task = await db.get(Task, body.task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这个任务不在你名下")
    out = await _dedupe_task(db, task, user)
    await db.commit()
    return ok(out)


@router.post("/carve-motion")
async def carve_motion(body: DedupeIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """把压在具体行为（抓挠/舔/啃…）下面的「活动 / 静止/休息」按重叠处挖空切分成多段，
    让列表与波形跟标注习惯一致，方便逐段核对和调边界。"""
    task = await db.get(Task, body.task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这个任务不在你名下")
    out = await _carve_motion_task(db, task, user)
    await db.commit()
    return ok(out)


class MergeAdjacentIn(BaseModel):
    task_id: int
    groups: list[list[int]] = Field(..., min_length=1)


@router.post("/merge-adjacent")
async def merge_adjacent(body: MergeAdjacentIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """把用户确认的一组或多组相邻同类别片段合并成一条（起止取并集），
    保留最靠谱那条的记录与审核状态，其余条目删掉并妥善处理候选来源。"""
    from app.models.ai_candidate import AiCandidate, CandidateStatus
    from app.services.task_service import _append_boundary_edit

    task = await db.get(Task, body.task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这个任务不在你名下")

    items = (await db.execute(
        select(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
    )).scalars().all()
    by_id = {x.id: x for x in items}
    now = _now()

    def rank(x: AnnotationLabelItem):
        human = bool(x.ai_confirmed or x.is_modified or x.source_type == LabelItemSource.human_added)
        return (x.seg_status == "approved", human, x.end_time_ms - x.start_time_ms, -x.id)

    deleted: set[int] = set()
    cand_to_reject: set[int] = set()
    n_groups = 0
    n_removed = 0

    for raw_ids in body.groups:
        uniq = list(dict.fromkeys(i for i in raw_ids if i in by_id and i not in deleted))
        if len(uniq) < 2:
            continue
        grp = [by_id[i] for i in uniq]
        if len({x.label_id for x in grp}) != 1:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "只能合并同一类别的片段")
        keeper = max(grp, key=rank)
        old = (keeper.start_time_ms, keeper.end_time_ms)
        keeper.start_time_ms = min(x.start_time_ms for x in grp)
        keeper.end_time_ms = max(x.end_time_ms for x in grp)
        keeper.uncertain = all(x.uncertain for x in grp)
        # 合并备忘标记（去重保序）
        merged_marks: list[str] = []
        for x in grp:
            for mk in (x.marks or "").split(","):
                mk = mk.strip()
                if mk and mk not in merged_marks:
                    merged_marks.append(mk)
        if merged_marks:
            keeper.marks = ",".join(merged_marks)
        # 组里只要全部或主条原本已通过，继续保持通过；不把全是待审的强行标成通过
        if all(x.seg_status == "approved" for x in grp):
            keeper.seg_status = "approved"
        if (keeper.start_time_ms, keeper.end_time_ms) != old:
            keeper.boundary_edits = _append_boundary_edit(
                keeper.boundary_edits, old, (keeper.start_time_ms, keeper.end_time_ms), user
            )
            if keeper.source_type == LabelItemSource.ai_generated:
                keeper.is_modified = True
            keeper.touched_at, keeper.touched_by = now, user.id
        for x in grp:
            if x is keeper:
                continue
            deleted.add(x.id)
            n_removed += 1
            if x.from_candidate_id is not None:
                if keeper.from_candidate_id is None:
                    keeper.from_candidate_id = x.from_candidate_id
                else:
                    cand_to_reject.add(x.from_candidate_id)
        n_groups += 1

    for x in items:
        if x.id in deleted:
            await db.delete(x)
    for cid in cand_to_reject:
        cand = await db.get(AiCandidate, cid)
        if cand is not None and cand.status == CandidateStatus.confirmed:
            cand.status = CandidateStatus.rejected
            cand.decided_by, cand.decided_at = user.id, _decided_at()
    await db.commit()
    return ok({"groups_merged": n_groups, "removed": n_removed})


class TrimZeroIn(BaseModel):
    task_id: int
    start_ms: int | None = None
    end_ms: int | None = None
    item_id: int | None = None
    min_zero_ms: int = Field(default=250, ge=50, le=5000)
    min_keep_ms: int = Field(default=200, ge=0, le=5000)


@router.post("/trim-zero-signal")
async def trim_zero_signal(
    body: TrimZeroIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """智能检测三轴加速度全为 0（信号中断）的区间：
      1. 自动将覆盖到零信号的片段切开，剔除全零部分（原已通过的片段保持已通过）；
      2. 在这些零信号区间自动标上「无信号」（device 轨，不参与模型训练，方便标注员一眼识别）。
    """
    import asyncio
    from app.models.sample import Sample
    from app.services import imu_service
    from app.services.media_resolver import resolve_nas_path
    from app.services.task_service import _append_boundary_edit

    task = await db.get(Task, body.task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这个任务不在你名下")
    sample = await db.get(Sample, task.sample_id)
    if sample is None or not sample.imu_csv_path:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "该样本没有 IMU CSV，无法检测无信号区间")

    rec = (await db.execute(
        select(AnnotationRecord).where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
    )).scalar_one_or_none()
    if rec is None:
        return ok({"zero_runs": 0, "items_carved": 0, "items_deleted": 0, "pieces_created": 0, "no_signal_added": 0})

    items = (await db.execute(
        select(AnnotationLabelItem).where(AnnotationLabelItem.annotation_record_id == rec.id)
    )).scalars().all()

    # 确定扫描时间范围
    scan_s = body.start_ms
    scan_e = body.end_ms
    target_item: AnnotationLabelItem | None = None
    if body.item_id is not None:
        target_item = next((x for x in items if x.id == body.item_id), None)
        if target_item is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")
        scan_s = target_item.start_time_ms if scan_s is None else max(scan_s, target_item.start_time_ms)
        scan_e = target_item.end_time_ms if scan_e is None else min(scan_e, target_item.end_time_ms)

    csv_path = resolve_nas_path(sample.imu_csv_path)
    try:
        dropouts = await asyncio.to_thread(
            imu_service.find_zero_signal_spans, csv_path, scan_s, scan_e, body.min_zero_ms
        )
    except imu_service.ImuReadError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    if not dropouts:
        return ok({"zero_runs": 0, "items_carved": 0, "items_deleted": 0, "pieces_created": 0, "no_signal_added": 0})

    # 找到或自动补建该项目的「无信号」(NO_SIGNAL) 标签
    no_sig_lb = (await db.execute(
        select(LabelDefinition).where(
            LabelDefinition.project_id == task.project_id,
            (LabelDefinition.code == "NO_SIGNAL") | (LabelDefinition.display_name == "无信号"),
        )
    )).scalars().first()
    if no_sig_lb is None:
        no_sig_lb = LabelDefinition(
            project_id=task.project_id,
            code="NO_SIGNAL",
            display_name="无信号",
            color="#546E7A",
            track="device",
            sort_order=1460,
            is_active=True,
            created_by=user.id,
        )
        db.add(no_sig_lb)
        await db.flush()

    now = _now()
    items_carved = 0
    items_deleted = 0
    pieces_created = 0

    cand_items = [target_item] if target_item is not None else [
        x for x in items
        if x.label_id != no_sig_lb.id
        and (scan_s is None or x.end_time_ms > scan_s)
        and (scan_e is None or x.start_time_ms < scan_e)
    ]

    for it in cand_items:
        hits = [(zs, ze) for zs, ze in dropouts if ze > it.start_time_ms and zs < it.end_time_ms]
        if not hits:
            continue
        # 从 [it.start_time_ms, it.end_time_ms] 挖掉所有 hits
        pieces: list[tuple[int, int]] = [(it.start_time_ms, it.end_time_ms)]
        for zs, ze in hits:
            nxt: list[tuple[int, int]] = []
            for ps, pe in pieces:
                if ze <= ps or zs >= pe:
                    nxt.append((ps, pe))
                else:
                    if zs > ps:
                        nxt.append((ps, zs))
                    if ze < pe:
                        nxt.append((ze, pe))
            pieces = nxt
        pieces = [(ps, pe) for ps, pe in pieces if pe - ps >= body.min_keep_ms]

        if not pieces:
            await db.delete(it)
            items_deleted += 1
            continue

        old = (it.start_time_ms, it.end_time_ms)
        it.start_time_ms, it.end_time_ms = pieces[0]
        if (it.start_time_ms, it.end_time_ms) != old:
            it.boundary_edits = _append_boundary_edit(it.boundary_edits, old, (it.start_time_ms, it.end_time_ms), user)
            if it.source_type == LabelItemSource.ai_generated:
                it.is_modified = True
            it.touched_at, it.touched_by = now, user.id
        items_carved += 1

        for ps, pe in pieces[1:]:
            db.add(AnnotationLabelItem(
                annotation_record_id=rec.id,
                label_id=it.label_id,
                start_time_ms=ps,
                end_time_ms=pe,
                source_type=it.source_type,
                ai_confidence=it.ai_confidence,
                ai_confirmed=it.ai_confirmed,
                is_modified=True,
                uncertain=it.uncertain,
                uncertain_reason=it.uncertain_reason,
                seg_status=it.seg_status,
                seg_reviewed_by=it.seg_reviewed_by,
                seg_reviewed_at=it.seg_reviewed_at,
                marks=it.marks,
                mark_note=it.mark_note,
                touched_at=now,
                touched_by=user.id,
                created_by=user.id,
            ))
            pieces_created += 1

    # 在检测到的零信号区间自动标上「无信号」（避免与已有无信号片段重复）
    existing_no_sig = [(x.start_time_ms, x.end_time_ms) for x in items if x.label_id == no_sig_lb.id]
    no_signal_added = 0
    for zs, ze in dropouts:
        if any(min(ze, es) - max(zs, ss) >= 150 for ss, es in existing_no_sig):
            continue
        db.add(AnnotationLabelItem(
            annotation_record_id=rec.id,
            label_id=no_sig_lb.id,
            start_time_ms=zs,
            end_time_ms=ze,
            source_type=LabelItemSource.human_added,
            is_modified=False,
            seg_status="approved",
            pool_state="out",
            seg_reviewed_by=user.id,
            seg_reviewed_at=now,
            touched_at=now,
            touched_by=user.id,
            created_by=user.id,
        ))
        existing_no_sig.append((zs, ze))
        no_signal_added += 1

    await db.commit()
    return ok({
        "zero_runs": len(dropouts),
        "items_carved": items_carved,
        "items_deleted": items_deleted,
        "pieces_created": pieces_created,
        "no_signal_added": no_signal_added,
    })


class ResolveOverlapIn(BaseModel):
    winner_id: int
    loser_id: int
    min_keep_ms: int = Field(default=150, ge=0, le=5000)


@router.post("/resolve-overlap")
async def resolve_overlap(
    body: ResolveOverlapIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """解决两条重叠/冲突片段：winner 保持不变，从 loser 中挖掉与 winner 重叠的区间
    （loser 被完全盖住则删除，单侧露出则裁剪，两侧露出则拆成两段；原审核状态保留）。"""
    from app.models.ai_candidate import AiCandidate, CandidateStatus
    from app.services.task_service import _append_boundary_edit

    if body.winner_id == body.loser_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "不能用自己覆盖自己")
    winner, task = await _load(db, body.winner_id, user)
    loser, task2 = await _load(db, body.loser_id, user)
    if winner.annotation_record_id != loser.annotation_record_id or task.id != task2.id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "两条片段不在同一个任务中")
    if not _is_reviewer(user) and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这个任务不在你名下")

    ws, we = winner.start_time_ms, winner.end_time_ms
    ls, le = loser.start_time_ms, loser.end_time_ms
    if min(we, le) <= max(ws, ls):
        return ok({"action": "noop", "winner_id": winner.id, "loser_id": loser.id, "pieces_left": 1})

    pieces: list[tuple[int, int]] = []
    if ws > ls and (ws - ls) >= body.min_keep_ms:
        pieces.append((ls, ws))
    if le > we and (le - we) >= body.min_keep_ms:
        pieces.append((we, le))

    now = _now()
    if not pieces:
        cid = loser.from_candidate_id
        await db.delete(loser)
        if cid is not None:
            cand = await db.get(AiCandidate, cid)
            if cand is not None and cand.status == CandidateStatus.confirmed:
                cand.status = CandidateStatus.rejected
                cand.decided_by, cand.decided_at = user.id, _decided_at()
        await db.commit()
        return ok({"action": "deleted", "winner_id": winner.id, "loser_id": loser.id, "pieces_left": 0})

    old = (loser.start_time_ms, loser.end_time_ms)
    loser.start_time_ms, loser.end_time_ms = pieces[0]
    loser.boundary_edits = _append_boundary_edit(loser.boundary_edits, old, pieces[0], user)
    if loser.source_type == LabelItemSource.ai_generated:
        loser.is_modified = True
    loser.touched_at, loser.touched_by = now, user.id

    for ps, pe in pieces[1:]:
        db.add(AnnotationLabelItem(
            annotation_record_id=loser.annotation_record_id,
            label_id=loser.label_id,
            start_time_ms=ps,
            end_time_ms=pe,
            source_type=loser.source_type,
            ai_confidence=loser.ai_confidence,
            ai_confirmed=loser.ai_confirmed,
            is_modified=True,
            uncertain=loser.uncertain,
            uncertain_reason=loser.uncertain_reason,
            seg_status=loser.seg_status,
            seg_reviewed_by=loser.seg_reviewed_by,
            seg_reviewed_at=loser.seg_reviewed_at,
            marks=loser.marks,
            mark_note=loser.mark_note,
            touched_at=now,
            touched_by=user.id,
            created_by=user.id,
        ))

    await db.commit()
    return ok({
        "action": "split" if len(pieces) > 1 else "trimmed",
        "winner_id": winner.id,
        "loser_id": loser.id,
        "pieces_left": len(pieces),
    })


class DedupeProjectIn(BaseModel):
    project_id: int


@router.post("/dedupe-project")
async def dedupe_project(body: DedupeProjectIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """整个项目一键去重：每个任务（当前这一轮）各跑一遍上面那套，只给审核员 / 管理员。
    返回合计 + 动过的任务，同类别冲突（要人看画面的）只报数"""
    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能整个项目去重")
    tasks = (await db.execute(select(Task).where(Task.project_id == body.project_id).order_by(Task.id))).scalars().all()
    tot = {"tasks": len(tasks), "tasks_changed": 0, "merged": 0, "removed_parent": 0, "conflicts_left": 0, "changed": []}
    for t in tasks:
        r = await _dedupe_task(db, t, user)
        # 每个任务做完就提交：原来整个项目几百个任务在一个事务里，做完才提交——
        # 这期间被改到的片段全锁着，别人点「保存起止」/ 存草稿要干等锁（几十秒），全部项目一起去重时全站卡住
        await db.commit()
        tot["merged"] += r["merged"]
        tot["removed_parent"] += r["removed_parent"]
        tot["conflicts_left"] += r["conflicts_left"]
        if r["merged"] or r["removed_parent"]:
            tot["tasks_changed"] += 1
            tot["changed"].append({"task_id": t.id, **r})
    await db.commit()
    return ok(tot)


async def _trim_zero_signal_task(
    db: AsyncSession,
    task: Task,
    user: User,
    min_zero_ms: int = 300,
    min_keep_ms: int = 300,
    precomputed_dropouts: list[tuple[int, int]] | None = None,
) -> dict:
    """单个任务自动检测三轴全 0 无信号区间，切开重叠片段并标出「无信号」。无 CSV 或读失败静默跳过。"""
    import asyncio
    from app.models.sample import Sample
    from app.services import imu_service
    from app.services.media_resolver import resolve_nas_path
    from app.services.task_service import _append_boundary_edit

    empty = {"zero_runs": 0, "items_carved": 0, "items_deleted": 0, "pieces_created": 0, "no_signal_added": 0}
    if precomputed_dropouts is not None and not precomputed_dropouts:
        return empty
    rec = (await db.execute(
        select(AnnotationRecord).where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
    )).scalar_one_or_none()
    if rec is None:
        return empty
    items = (await db.execute(
        select(AnnotationLabelItem).where(AnnotationLabelItem.annotation_record_id == rec.id)
    )).scalars().all()
    if not items:
        return empty

    if precomputed_dropouts is not None:
        dropouts = precomputed_dropouts
    else:
        sample = await db.get(Sample, task.sample_id)
        if sample is None or not sample.imu_csv_path:
            return empty
        try:
            csv_path = resolve_nas_path(sample.imu_csv_path)
            dropouts = await asyncio.to_thread(imu_service.find_zero_signal_spans, csv_path, None, None, min_zero_ms)
        except Exception:  # noqa: BLE001 单个样本无文件/损坏不阻断批量任务
            return empty
    if not dropouts:
        return empty

    no_sig_lb = (await db.execute(
        select(LabelDefinition).where(
            LabelDefinition.project_id == task.project_id,
            (LabelDefinition.code == "NO_SIGNAL") | (LabelDefinition.display_name == "无信号"),
        )
    )).scalars().first()
    if no_sig_lb is None:
        no_sig_lb = LabelDefinition(
            project_id=task.project_id,
            code="NO_SIGNAL",
            display_name="无信号",
            color="#546E7A",
            track="device",
            sort_order=1460,
            is_active=True,
            created_by=user.id,
        )
        db.add(no_sig_lb)
        await db.flush()

    now = _now()
    items_carved = 0
    items_deleted = 0
    pieces_created = 0

    for it in [x for x in items if x.label_id != no_sig_lb.id]:
        hits = [(zs, ze) for zs, ze in dropouts if ze > it.start_time_ms and zs < it.end_time_ms]
        if not hits:
            continue
        pieces: list[tuple[int, int]] = [(it.start_time_ms, it.end_time_ms)]
        for zs, ze in hits:
            nxt: list[tuple[int, int]] = []
            for ps, pe in pieces:
                if ze <= ps or zs >= pe:
                    nxt.append((ps, pe))
                else:
                    if zs > ps:
                        nxt.append((ps, zs))
                    if ze < pe:
                        nxt.append((ze, pe))
            pieces = nxt
        pieces = [(ps, pe) for ps, pe in pieces if pe - ps >= min_keep_ms]
        if not pieces:
            await db.delete(it)
            items_deleted += 1
            continue
        old = (it.start_time_ms, it.end_time_ms)
        it.start_time_ms, it.end_time_ms = pieces[0]
        if (it.start_time_ms, it.end_time_ms) != old:
            it.boundary_edits = _append_boundary_edit(it.boundary_edits, old, (it.start_time_ms, it.end_time_ms), user)
            if it.source_type == LabelItemSource.ai_generated:
                it.is_modified = True
            it.touched_at, it.touched_by = now, user.id
        items_carved += 1
        for ps, pe in pieces[1:]:
            db.add(AnnotationLabelItem(
                annotation_record_id=rec.id,
                label_id=it.label_id,
                start_time_ms=ps,
                end_time_ms=pe,
                source_type=it.source_type,
                ai_confidence=it.ai_confidence,
                ai_confirmed=it.ai_confirmed,
                is_modified=True,
                uncertain=it.uncertain,
                uncertain_reason=it.uncertain_reason,
                seg_status=it.seg_status,
                seg_reviewed_by=it.seg_reviewed_by,
                seg_reviewed_at=it.seg_reviewed_at,
                marks=it.marks,
                mark_note=it.mark_note,
                touched_at=now,
                touched_by=user.id,
                created_by=user.id,
            ))
            pieces_created += 1

    existing_no_sig = [(x.start_time_ms, x.end_time_ms) for x in items if x.label_id == no_sig_lb.id]
    no_signal_added = 0
    for zs, ze in dropouts:
        if any(min(ze, es) - max(zs, ss) >= 150 for ss, es in existing_no_sig):
            continue
        db.add(AnnotationLabelItem(
            annotation_record_id=rec.id,
            label_id=no_sig_lb.id,
            start_time_ms=zs,
            end_time_ms=ze,
            source_type=LabelItemSource.human_added,
            is_modified=False,
            seg_status="approved",
            pool_state="out",
            seg_reviewed_by=user.id,
            seg_reviewed_at=now,
            touched_at=now,
            touched_by=user.id,
            created_by=user.id,
        ))
        existing_no_sig.append((zs, ze))
        no_signal_added += 1

    await db.flush()
    return {
        "zero_runs": len(dropouts),
        "items_carved": items_carved,
        "items_deleted": items_deleted,
        "pieces_created": pieces_created,
        "no_signal_added": no_signal_added,
    }


async def _merge_adjacent_task(
    db: AsyncSession,
    task: Task,
    user: User,
    max_gap_ms: int = 1500,
) -> dict:
    """单个任务自动合并相邻同类别非存疑片段（0 <= gap <= max_gap_ms，且中间不被同轨/互斥轨/无信号隔断）。"""
    from collections import defaultdict
    from app.models.ai_candidate import AiCandidate, CandidateStatus
    from app.services.label_tracks import track_of as _track_of
    from app.services.task_service import _append_boundary_edit

    items = (await db.execute(
        select(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
    )).scalars().all()
    if len(items) < 2:
        return {"groups_merged": 0, "removed": 0}

    lrows = (await db.execute(
        select(LabelDefinition.id, LabelDefinition.display_name, LabelDefinition.parent_id, LabelDefinition.track)
        .where(LabelDefinition.project_id == task.project_id)
    )).all()
    lname = {i: n for i, n, _p, _tr in lrows}
    parent = {i: p for i, _n, p, _tr in lrows}
    own_track = {i: tr for i, _n, _p, tr in lrows}
    ltrack = {i: _track_of(parent, own_track, i, lname) for i, _n, _p, _tr in lrows}

    def rank(x: AnnotationLabelItem):
        human = bool(x.ai_confirmed or x.is_modified or x.source_type == LabelItemSource.human_added)
        return (x.seg_status == "approved", human, x.end_time_ms - x.start_time_ms, -x.id)

    deleted_ids: set[int] = set()
    cand_to_reject: set[int] = set()
    groups_merged = 0
    removed = 0
    now = _now()

    valid_items = [x for x in items if not x.uncertain]
    by_lid: dict[int, list[AnnotationLabelItem]] = defaultdict(list)
    for x in valid_items:
        by_lid[x.label_id].append(x)

    def _blocks_merge(my_lid: int, my_tr: str | None, gap_lo: int, gap_hi: int) -> bool:
        if gap_hi <= gap_lo:
            return False
        for o in items:
            if o.id in deleted_ids or o.label_id == my_lid:
                continue
            if min(o.end_time_ms, gap_hi) <= max(o.start_time_ms, gap_lo):
                continue
            o_tr = ltrack.get(o.label_id)
            if (
                o_tr == "device"
                or (my_tr is not None and o_tr == my_tr)
                or (my_tr == "motion" and o_tr in ("behavior", ""))
                or (my_tr in ("behavior", "") and o_tr == "motion")
            ):
                return True
        return False

    for lid, arr in by_lid.items():
        if len(arr) < 2:
            continue
        arr.sort(key=lambda x: (x.start_time_ms, x.end_time_ms))
        my_tr = ltrack.get(lid)
        cur_grp = [arr[0]]
        groups: list[list[AnnotationLabelItem]] = []
        for nxt in arr[1:]:
            gap_lo, gap_hi = cur_grp[-1].end_time_ms, nxt.start_time_ms
            gap = gap_hi - gap_lo
            if 0 <= gap <= max_gap_ms and not _blocks_merge(lid, my_tr, gap_lo, gap_hi):
                cur_grp.append(nxt)
            else:
                if len(cur_grp) >= 2:
                    groups.append(cur_grp)
                cur_grp = [nxt]
        if len(cur_grp) >= 2:
            groups.append(cur_grp)

        for grp in groups:
            keeper = max(grp, key=rank)
            old = (keeper.start_time_ms, keeper.end_time_ms)
            keeper.start_time_ms = min(x.start_time_ms for x in grp)
            keeper.end_time_ms = max(x.end_time_ms for x in grp)
            merged_marks: list[str] = []
            for x in grp:
                for mk in (x.marks or "").split(","):
                    mk = mk.strip()
                    if mk and mk not in merged_marks:
                        merged_marks.append(mk)
            if merged_marks:
                keeper.marks = ",".join(merged_marks)
            if all(x.seg_status == "approved" for x in grp):
                keeper.seg_status = "approved"
            if (keeper.start_time_ms, keeper.end_time_ms) != old:
                keeper.boundary_edits = _append_boundary_edit(
                    keeper.boundary_edits, old, (keeper.start_time_ms, keeper.end_time_ms), user
                )
                if keeper.source_type == LabelItemSource.ai_generated:
                    keeper.is_modified = True
                keeper.touched_at, keeper.touched_by = now, user.id
            for x in grp:
                if x is keeper:
                    continue
                deleted_ids.add(x.id)
                await db.delete(x)
                removed += 1
                if x.from_candidate_id is not None:
                    if keeper.from_candidate_id is None:
                        keeper.from_candidate_id = x.from_candidate_id
                    else:
                        cand_to_reject.add(x.from_candidate_id)
            groups_merged += 1

    for cid in cand_to_reject:
        cand = await db.get(AiCandidate, cid)
        if cand is not None and cand.status == CandidateStatus.confirmed:
            cand.status = CandidateStatus.rejected
            cand.decided_by, cand.decided_at = user.id, _decided_at()
    await db.flush()
    return {"groups_merged": groups_merged, "removed": removed}


class SmartCleanProjectIn(BaseModel):
    project_id: int
    max_gap_ms: int = Field(1500, ge=0, le=10000)


class SmartCleanStartIn(BaseModel):
    project_ids: list[int] | None = None
    task_ids: list[int] | None = None
    scope: str | None = None
    max_gap_ms: int = Field(1500, ge=0, le=10000)


@router.get("/smart-clean/scan")
async def smart_clean_scan_get(db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """获取最近一次每日自动检测结果；若尚未生成则立刻扫一次（约 1~3 秒）。"""
    from app.services import smart_clean_service as scs

    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能查看检测结果")
    cached = scs.load_cached_scan()
    if cached is not None:
        return ok(cached)
    return ok(await scs.scan_all_projects(db))


@router.post("/smart-clean/scan")
async def smart_clean_scan_now(db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """手动触发一次全量快速检测（只查 DB，约 1~3 秒）。"""
    from app.services import smart_clean_service as scs

    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能触发检测")
    return ok(await scs.scan_all_projects(db))


@router.post("/smart-clean/start")
async def smart_clean_start(body: SmartCleanStartIn, user: User = Depends(get_current_user)):
    """后台启动一键批量智能处理（不阻塞请求），前端轮询 /smart-clean/progress 看任务级实时进度。"""
    from app.services import smart_clean_service as scs

    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能执行批量智能处理")
    started = await scs.start_smart_clean(
        body.project_ids, user.id, max_gap_ms=body.max_gap_ms,
        task_ids=body.task_ids, scope=body.scope,
    )
    return ok({"started": started, "progress": scs.get_progress()})


@router.get("/smart-clean/progress")
async def smart_clean_progress(user: User = Depends(get_current_user)):
    """查询后台批量智能处理的实时进度。"""
    from app.services import smart_clean_service as scs

    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "无权限")
    return ok(scs.get_progress())


@router.post("/smart-clean/cancel")
async def smart_clean_cancel(user: User = Depends(get_current_user)):
    """停止正在运行的后台批量智能处理（当前任务收尾后停下）。"""
    from app.services import smart_clean_service as scs

    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "无权限")
    return ok({"cancelled": scs.request_cancel()})


@router.post("/smart-clean-project")
async def smart_clean_project(
    body: SmartCleanProjectIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """整个项目一键批量智能处理（5 步流水线）：
      1. 自动去无信号（切开三轴全 0 断流区并标出「无信号」）
      2. 自动去重（同类重叠合并 + 删被细类盖住的粗类 + 挖空活动）
      3. 自动合并（间隔 ≤ max_gap_ms 的相邻同类碎片）
      4. 再自动去重
      5. 再自动合并
    按任务逐个提交，避免长事务锁表。"""
    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能执行批量智能处理")
    tasks = (await db.execute(select(Task).where(Task.project_id == body.project_id).order_by(Task.id))).scalars().all()
    tot = {
        "tasks": len(tasks),
        "tasks_changed": 0,
        "zero_runs": 0,
        "zero_carved": 0,
        "zero_deleted": 0,
        "no_signal_added": 0,
        "dedupe_merged": 0,
        "removed_parent": 0,
        "carved_motion": 0,
        "adj_groups_merged": 0,
        "adj_removed": 0,
        "conflicts_left": 0,
    }
    for t in tasks:
        z = await _trim_zero_signal_task(db, t, user)
        c1 = await _carve_motion_task(db, t, user)
        d1 = await _dedupe_task(db, t, user, approve=False, preserve_status=True)
        m1 = await _merge_adjacent_task(db, t, user, max_gap_ms=body.max_gap_ms)
        d2 = await _dedupe_task(db, t, user, approve=False, preserve_status=True)
        m2 = await _merge_adjacent_task(db, t, user, max_gap_ms=body.max_gap_ms)
        c2 = await _carve_motion_task(db, t, user)
        await db.commit()

        tot["zero_runs"] += z["zero_runs"]
        tot["zero_carved"] += z["items_carved"]
        tot["zero_deleted"] += z["items_deleted"]
        tot["no_signal_added"] += z["no_signal_added"]
        tot["dedupe_merged"] += d1["merged"] + d2["merged"]
        tot["removed_parent"] += d1["removed_parent"] + d2["removed_parent"]
        tot["carved_motion"] += c1["carved"] + d1.get("carved_motion", 0) + d2.get("carved_motion", 0) + c2["carved"]
        tot["adj_groups_merged"] += m1["groups_merged"] + m2["groups_merged"]
        tot["adj_removed"] += m1["removed"] + m2["removed"]
        tot["conflicts_left"] += d2["conflicts_left"]

        if (
            z["items_carved"] or z["items_deleted"] or z["no_signal_added"]
            or c1["carved"] or c2["carved"]
            or d1["merged"] or d1["removed_parent"] or d1.get("carved_motion", 0)
            or m1["groups_merged"]
            or d2["merged"] or d2["removed_parent"] or d2.get("carved_motion", 0)
            or m2["groups_merged"]
        ):
            tot["tasks_changed"] += 1

    return ok(tot)


def _subtract_spans(
    start_ms: int,
    end_ms: int,
    cutters: list[tuple[int, int]],
    min_piece_ms: int = 300,
) -> list[tuple[int, int]]:
    """从 [start_ms, end_ms] 中挖掉所有 cutters 区间，保留时长 ≥ min_piece_ms 的剩余子段。"""
    clipped = sorted(
        (max(start_ms, cs), min(end_ms, ce))
        for cs, ce in cutters
        if min(end_ms, ce) > max(start_ms, cs)
    )
    if not clipped:
        return [(start_ms, end_ms)]
    merged: list[list[int]] = []
    for cs, ce in clipped:
        if merged and cs <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], ce)
        else:
            merged.append([cs, ce])
    out: list[tuple[int, int]] = []
    cur = start_ms
    for cs, ce in merged:
        if cs - cur >= min_piece_ms:
            out.append((cur, cs))
        cur = max(cur, ce)
    if end_ms - cur >= min_piece_ms:
        out.append((cur, end_ms))
    return out


async def _carve_motion_task(db: AsyncSession, task: Task, user: User) -> dict:
    """把当前这一轮里压在具体行为（behavior / 无轨具体行为）下面的 motion 轨（活动 / 静止/休息）
    按重叠区间挖空切分成多段。保留原来的来源、置信度、审核状态，不擅自标通过。"""
    from app.services.label_tracks import OVERLAP_MIN_MS, track_of
    from app.services.task_service import _append_boundary_edit

    items = (await db.execute(
        select(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
        .order_by(AnnotationLabelItem.start_time_ms, AnnotationLabelItem.id)
    )).scalars().all()
    if not items:
        return {"carved": 0, "created": 0, "removed": 0}
    labels = (await db.execute(select(LabelDefinition).where(LabelDefinition.project_id == task.project_id))).scalars().all()
    parent_of = {l.id: l.parent_id for l in labels}
    own = {l.id: l.track for l in labels}
    names = {l.id: getattr(l, "display_name", "") for l in labels}

    def _is_rest_name(name: str) -> bool:
        s = (name or "").strip()
        return s in {"静止/休息", "静止", "休息", "睡觉", "睡眠"} or s.startswith("静止/")

    def _is_activity_name(name: str) -> bool:
        s = (name or "").strip()
        return s == "活动" or s.startswith("活动-")

    behaviors = [
        (x.start_time_ms, x.end_time_ms)
        for x in items
        if track_of(parent_of, own, x.label_id, names) in ("behavior", "", "device")
    ]
    activities = [
        (x.start_time_ms, x.end_time_ms)
        for x in items
        if track_of(parent_of, own, x.label_id, names) == "motion" and _is_activity_name(names.get(x.label_id, ""))
    ]
    if not behaviors and not activities:
        return {"carved": 0, "created": 0, "removed": 0}

    now = _now()
    carved = 0
    created = 0
    removed = 0
    for m in items:
        if track_of(parent_of, own, m.label_id, names) != "motion":
            continue
        # 静止/休息 既让位给具体行为，也让位给 活动（重叠部分归活动）
        cutters = (behaviors + activities) if _is_rest_name(names.get(m.label_id, "")) else behaviors
        hits = [
            (bs, be)
            for bs, be in cutters
            if min(m.end_time_ms, be) - max(m.start_time_ms, bs) >= OVERLAP_MIN_MS
        ]
        if not hits:
            continue
        pieces = _subtract_spans(m.start_time_ms, m.end_time_ms, hits, min_piece_ms=SPLIT_MIN_MS)
        carved += 1
        if not pieces:
            await db.delete(m)
            removed += 1
            continue
        old = (m.start_time_ms, m.end_time_ms)
        m.start_time_ms, m.end_time_ms = pieces[0]
        if (m.start_time_ms, m.end_time_ms) != old:
            m.boundary_edits = _append_boundary_edit(m.boundary_edits, old, (m.start_time_ms, m.end_time_ms), user)
            if m.source_type == LabelItemSource.ai_generated:
                m.is_modified = True
            m.touched_at, m.touched_by = now, user.id
        for ps, pe in pieces[1:]:
            db.add(AnnotationLabelItem(
                annotation_record_id=m.annotation_record_id,
                label_id=m.label_id,
                start_time_ms=ps,
                end_time_ms=pe,
                source_type=m.source_type,
                ai_confidence=m.ai_confidence,
                ai_confirmed=m.ai_confirmed,
                is_modified=True if m.source_type == LabelItemSource.ai_generated else m.is_modified,
                uncertain=m.uncertain,
                uncertain_reason=m.uncertain_reason,
                marks=m.marks,
                mark_note=m.mark_note,
                seg_status=m.seg_status,
                seg_reviewed_by=m.seg_reviewed_by,
                seg_reviewed_at=m.seg_reviewed_at,
                created_by=m.created_by,
                touched_at=now,
                touched_by=user.id,
            ))
            created += 1
    await db.flush()
    return {"carved": carved, "created": created, "removed": removed}


async def _dedupe_task(
    db: AsyncSession,
    task: Task,
    user: User,
    approve: bool = True,
    preserve_status: bool = False,
) -> dict:
    """一键去重（当前这一轮）：
      · 同一类别互相重叠（≥0.2s）的：并成一条，起止取并集。留「最靠谱」的那条——审核通过的 >
        人确认 / 改过 / 人加的 > 时长长的，其余删掉
      · 父子类别压在一起（抓挠 + 抓挠-躯干），细的盖住了粗的八成以上：删粗的
      · 同一轨的不同类别（类别冲突）不动：得人看画面判断，只报个数
    审核员 / 管理员不用认领；标注员只能动自己名下的。并过之后起止变了的，跟片段接口的改一样处理
    （审核员改的算通过；改了就离开手动加入的数据池）。
    approve=False：只合并、不把改过的段标成审核通过（训练数据集里的一键去重用）。
    数据集是旧快照，去重不等于有人看过内容，顺手标通过会把没人复审的数据混进数据池。"""
    from app.models.ai_candidate import AiCandidate, CandidateStatus
    from app.services.label_tracks import OVERLAP_MIN_MS, conflict_checker, track_of
    from app.services.task_service import _append_boundary_edit

    reviewer = _is_reviewer(user)
    items = (await db.execute(
        select(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
    )).scalars().all()
    labels = (await db.execute(select(LabelDefinition).where(LabelDefinition.project_id == task.project_id))).scalars().all()
    parent_of = {l.id: l.parent_id for l in labels}
    own = {l.id: l.track for l in labels}
    now = _now()

    def rank(x: AnnotationLabelItem):
        human = bool(x.ai_confirmed or x.is_modified or x.source_type == LabelItemSource.human_added)
        return (x.seg_status == "approved", human, x.end_time_ms - x.start_time_ms, -x.id)

    deleted: set[int] = set()
    cand_to_reject: set[int] = set()

    def drop(x: AnnotationLabelItem, keeper: AnnotationLabelItem | None):
        deleted.add(x.id)
        if x.from_candidate_id is not None:
            # 出处挪给留下的那条（它没有的话），不然打开工作台「补回确认过的候选」会按候选再建一条
            if keeper is not None and keeper.from_candidate_id is None:
                keeper.from_candidate_id = x.from_candidate_id
            else:
                cand_to_reject.add(x.from_candidate_id)

    def touched(x: AnnotationLabelItem, old: tuple[int, int]):
        if (x.start_time_ms, x.end_time_ms) == old:
            return
        x.boundary_edits = _append_boundary_edit(x.boundary_edits, old, (x.start_time_ms, x.end_time_ms), user)
        if x.source_type == LabelItemSource.ai_generated:
            x.is_modified = True
        x.touched_at, x.touched_by = now, user.id
        if preserve_status:
            # 批量智能处理专用：严格保留原审核状态——原本已人工审核通过的保持通过（可进数据池），
            # 原本未审核通过的绝不自动标通过（不进数据池）
            return
        if x.pool_state == "in":
            x.pool_state = None
        # 起止变了，之前的人工复审结论作废——要重新看一眼
        x.pool_review = None
        x.pool_review_by = x.pool_review_at = None
        if reviewer and approve:
            x.seg_status = "approved"
            x.seg_reviewed_by, x.seg_reviewed_at = user.id, now
        else:
            x.seg_status = None

    # 1) 同类别重叠的并成一条
    n_merged = 0
    by_label: dict[int, list[AnnotationLabelItem]] = {}
    for x in items:
        by_label.setdefault(x.label_id, []).append(x)
    for group in by_label.values():
        group.sort(key=lambda x: x.start_time_ms)
        cluster: list[AnnotationLabelItem] = []
        end = -1

        def flush():
            nonlocal n_merged
            if len(cluster) < 2:
                return
            keeper = max(cluster, key=rank)
            old = (keeper.start_time_ms, keeper.end_time_ms)
            keeper.start_time_ms = min(c.start_time_ms for c in cluster)
            keeper.end_time_ms = max(c.end_time_ms for c in cluster)
            keeper.uncertain = all(c.uncertain for c in cluster)
            for c in cluster:
                if c is not keeper:
                    drop(c, keeper)
                    n_merged += 1
            touched(keeper, old)

        for x in group:
            if cluster and x.start_time_ms <= end - OVERLAP_MIN_MS:
                cluster.append(x)
                end = max(end, x.end_time_ms)
            else:
                flush()
                cluster, end = [x], x.end_time_ms
        flush()

    # 2) 父子类别重叠（≥0.2s）：
    #    - 粗类只跟同一种细类有交集（如 抓挠 15s + 抓挠-头颈耳 7s）：合并成一条细类，起止取并集
    #    - 粗类同时压着多种不同细类（如 抓挠-头颈耳 + 抓挠-躯干）：细类合计盖住粗类八成以上时删粗类
    def ancestors(i: int) -> set[int]:
        out: set[int] = set()
        cur = parent_of.get(i)
        while cur is not None and cur not in out:
            out.add(cur)
            cur = parent_of.get(cur)
        return out

    alive = [x for x in items if x.id not in deleted]
    n_parent = 0
    for coarse in alive:
        if coarse.id in deleted:
            continue
        dur = max(1, coarse.end_time_ms - coarse.start_time_ms)
        fines = [
            fine for fine in alive
            if fine.id not in deleted
            and fine is not coarse
            and coarse.label_id in ancestors(fine.label_id)
            and min(coarse.end_time_ms, fine.end_time_ms) - max(coarse.start_time_ms, fine.start_time_ms) >= OVERLAP_MIN_MS
        ]
        if not fines:
            continue
        if len({f.label_id for f in fines}) == 1:
            keeper = max(fines, key=rank)
            old = (keeper.start_time_ms, keeper.end_time_ms)
            group_all = [coarse, *fines]
            keeper.start_time_ms = min(x.start_time_ms for x in group_all)
            keeper.end_time_ms = max(x.end_time_ms for x in group_all)
            keeper.uncertain = all(x.uncertain for x in group_all)
            # 若粗段原本已审核通过，合并后的细段继续保持通过（保留原审核信息）
            if coarse.seg_status == "approved" and keeper.seg_status != "approved" and (approve or preserve_status):
                keeper.seg_status = "approved"
                keeper.seg_reviewed_by = coarse.seg_reviewed_by or user.id
                keeper.seg_reviewed_at = coarse.seg_reviewed_at or now
            drop(coarse, keeper)
            n_parent += 1
            for f in fines:
                if f is not keeper:
                    drop(f, keeper)
                    n_merged += 1
            touched(keeper, old)
        else:
            # 多种不同细类盖在粗类上：算细类并集覆盖粗类的比例，≥80% 删粗类保留各细类
            spans = sorted(
                (max(coarse.start_time_ms, f.start_time_ms), min(coarse.end_time_ms, f.end_time_ms))
                for f in fines
            )
            cov, cur_end = 0, -1
            for s0, e0 in spans:
                if s0 > cur_end:
                    cov += e0 - s0
                    cur_end = e0
                elif e0 > cur_end:
                    cov += e0 - cur_end
                    cur_end = e0
            if cov >= 0.8 * dur:
                drop(coarse, fines[0])
                n_parent += 1

    for x in items:
        if x.id in deleted:
            await db.delete(x)
    for cid in cand_to_reject:
        cand = await db.get(AiCandidate, cid)
        if cand is not None and cand.status == CandidateStatus.confirmed:
            cand.status = CandidateStatus.rejected
            cand.decided_by, cand.decided_at = user.id, _decided_at()
    await db.flush()
    carve_res = await _carve_motion_task(db, task, user)

    # 3) 剩下的同轨不同类冲突：在运动轨挖空（含休息让位给活动）后再统计
    conflicts = conflict_checker(labels)
    alive = (await db.execute(
        select(AnnotationLabelItem)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
        .order_by(AnnotationLabelItem.start_time_ms, AnnotationLabelItem.id)
    )).scalars().all()
    conflict_ids: set[int] = set()
    for i, a in enumerate(alive):
        for b in alive[i + 1:]:
            if b.start_time_ms >= a.end_time_ms:
                break
            if min(a.end_time_ms, b.end_time_ms) - b.start_time_ms < OVERLAP_MIN_MS:
                continue
            if track_of(parent_of, own, a.label_id) == track_of(parent_of, own, b.label_id) and conflicts(a.label_id, b.label_id):
                conflict_ids.update((a.id, b.id))

    return {
        "merged": n_merged,
        "removed_parent": n_parent,
        "carved_motion": carve_res["carved"],
        "conflicts_left": len(conflict_ids),
    }


class CreateIn(BaseModel):
    task_id: int
    label_id: int
    start_time_ms: int = Field(..., ge=0)
    end_time_ms: int = Field(..., ge=0)


@router.post("/create")
async def create(body: CreateIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """审核员 / 管理员在「查看标注」（只读）里直接补一段，不用认领整个任务。

    直接落进当前这一轮的记录；跟「直接改」一样，亲手标的就算认可的版本——直接通过。
    标注员正开着这个任务也不怕：touched_by 是别人、touched_at 在他拉草稿之后，
    他下次存草稿不会把这条当成「前端没有」删掉（save_draft 的 loaded_at）。"""
    from app.services.task_service import _get_or_create_record

    if not _is_reviewer(user):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能在查看里直接新建片段，标注员请先认领任务")
    if body.end_time_ms - body.start_time_ms < 100:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "结束要比开始晚至少 0.1 秒")
    q = (select(Task).join(Project, Project.id == Task.project_id)
         .where(Task.id == body.task_id, Project.is_active.is_(True)))
    task = (await db.execute(exclude_sensitive(q, user))).scalar_one_or_none()
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在，或者你看不到")
    exists = (await db.execute(select(LabelDefinition.id).where(
        LabelDefinition.id == body.label_id, LabelDefinition.project_id == task.project_id))).scalar_one_or_none()
    if exists is None:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "这个项目里没有这个标签")
    rec = await _get_or_create_record(db, task)
    now = _now()
    it = AnnotationLabelItem(
        annotation_record_id=rec.id,
        label_id=body.label_id,
        start_time_ms=body.start_time_ms,
        end_time_ms=body.end_time_ms,
        source_type=LabelItemSource.human_added,
        is_modified=False,
        ai_confirmed=False,
        uncertain=False,
        created_by=user.id,
        touched_at=now,
        touched_by=user.id,
        seg_status="approved",
        seg_reviewed_by=user.id,
        seg_reviewed_at=now,
    )
    db.add(it)
    await db.commit()
    return ok({"id": it.id, "start_time_ms": it.start_time_ms, "end_time_ms": it.end_time_ms,
               "label_id": it.label_id, "seg_status": "approved"})


@router.post("/{item_id}/split")
async def split(item_id: int, body: SplitIn, db: AsyncSession = Depends(get_db),
                user: User = Depends(get_current_user)):
    """把一条片段从 at_ms 拆成两条（审核员要求「应该拆成几段」时用）。类别不变，
    左半段是原来那条（起止调整记一笔），右半段新建。两条都回到待审：
    标注员拆完就算处理了退回意见；审核员拆完再对两条各自下结论。"""
    from app.services.task_service import _append_boundary_edit

    it, task = await _load(db, item_id, user)
    reviewer = _is_reviewer(user)
    if not reviewer and task.assigned_to != user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这条不在你名下")
    if reviewer:
        _check_not_taken(it, user)
    at = body.at_ms
    if at - it.start_time_ms < SPLIT_MIN_MS or it.end_time_ms - at < SPLIT_MIN_MS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "拆分点离起点或终点太近（两边至少 0.3 秒）")
    now = _now()
    old_end = it.end_time_ms
    it.boundary_edits = _append_boundary_edit(it.boundary_edits, (it.start_time_ms, old_end), (it.start_time_ms, at), user)
    it.end_time_ms = at
    if it.source_type == LabelItemSource.ai_generated:
        it.is_modified = True
        it.ai_confirmed = False
    it.seg_status = None
    if it.pool_state == "in":
        it.pool_state = None
    it.review_note = it.review_flag_by = it.review_flag_at = None
    it.seg_claimed_by = it.seg_claim_expires_at = None
    it.touched_at, it.touched_by = now, user.id
    right = AnnotationLabelItem(
        annotation_record_id=it.annotation_record_id,
        label_id=it.label_id,
        start_time_ms=at,
        end_time_ms=old_end,
        source_type=LabelItemSource.human_added,
        is_modified=False,
        ai_confirmed=False,
        uncertain=False,
        created_by=user.id,
        touched_at=now,
        touched_by=user.id,
    )
    db.add(right)
    await db.commit()
    return ok({"left": {"id": it.id, "start_time_ms": it.start_time_ms, "end_time_ms": it.end_time_ms},
               "right": {"id": right.id, "start_time_ms": right.start_time_ms, "end_time_ms": right.end_time_ms},
               "label_id": it.label_id})


@router.post("/{item_id}/ai-split")
async def ai_split_item(
    item_id: int,
    mode: str = "auto",
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """用最新专模（小型犬用 #92 纯小狗3轴专模，中大型犬用 #91 全场景6轴）自动把超长脏片段细分成抓挠 + 活动子段。"""
    from app.models.dog import Dog
    from app.models.sample import Sample
    from app.services import dog_name_service as DN
    from app.services.model_eval_service import (
        SampleInferenceRun,
        _run_segments,
        start_eval_run,
        eval_run_progress,
    )
    import asyncio

    item, task = await _load(db, item_id, user)
    S, E = int(item.start_time_ms), int(item.end_time_ms)
    min_ms = 2500 if mode == "bark" else 4000
    if E - S < min_ms:
        raise HTTPException(400, f"片段时长不足 {min_ms / 1000:.1f} 秒，无需 AI 自动细分")

    smp = await db.get(Sample, task.sample_id)
    if not smp:
        raise HTTPException(404, "样本不存在")

    # 检查项目标签：若显式 mode=bark，或当前片段本身已是「吠叫」标签，走 0.25s 3轴脉冲包络切吠叫通道
    from app.models.label import LabelDefinition as _LD
    _plbls = (await db.execute(select(_LD).where(_LD.project_id == task.project_id))).scalars().all()
    _bark_lid = next((int(x.id) for x in _plbls if "吠叫" in x.display_name), None)
    _still_lid = next((int(x.id) for x in _plbls if "静止" in x.display_name or "休息" in x.display_name), None)
    _act_lid_fast = next((int(x.id) for x in _plbls if x.display_name == "活动"), None) or next((int(x.id) for x in _plbls if "活动" in x.display_name), int(item.label_id))
    _use_bark = (mode == "bark") or (mode == "auto" and _bark_lid is not None and int(item.label_id) == _bark_lid)

    if _use_bark:
        import csv as _csv
        import math as _math
        from datetime import datetime as _dt
        from pathlib import Path as _Path
        from app.core.config import settings as _settings

        if not smp.imu_csv_path:
            raise HTTPException(400, "该样本缺少 IMU CSV，无法按波形切分吠叫")
        csv_full = _Path(_settings.nas_root) / smp.imu_csv_path.lstrip("/")
        if not csv_full.is_file():
            raise HTTPException(404, "IMU CSV 文件不存在")

        ts_b: list[int] = []
        mag_b: list[float] = []
        t0_dt = None
        with csv_full.open("r", encoding="utf-8", errors="ignore") as _f:
            rdr = _csv.DictReader(_f)
            cols = rdr.fieldnames or []
            tc = next((c for c in cols if "time" in c.lower() or "ts" in c.lower()), None)
            ac = [c for c in cols if "acc" in c.lower()][:3]
            if tc and len(ac) == 3:
                for row in rdr:
                    try:
                        raw_t = row[tc]
                        if t0_dt is None:
                            t0_dt = _dt.fromisoformat(raw_t.replace("Z", "+00:00"))
                        dt_cur = _dt.fromisoformat(raw_t.replace("Z", "+00:00"))
                        rel_ms = int((dt_cur - t0_dt).total_seconds() * 1000)
                        if rel_ms < S - 500:
                            continue
                        if rel_ms > E + 500:
                            break
                        ax, ay, az = float(row[ac[0]]), float(row[ac[1]]), float(row[ac[2]])
                        ts_b.append(rel_ms)
                        mag_b.append(_math.sqrt(ax * ax + ay * ay + az * az))
                    except Exception:
                        continue

        if len(ts_b) < 15:
            raise HTTPException(400, "该时段 IMU 采样点过少，无法切分吠叫")

        # 0.25s 滑窗计算 3 轴合成加速度标准差，提取高能吠叫脉冲段
        bin_ms = 250
        bins_t: list[int] = []
        bins_std: list[float] = []
        il, ir, nb = 0, 0, len(ts_b)
        ct = S
        while ct < E:
            ce = min(E, ct + bin_ms)
            while il < nb and ts_b[il] < ct:
                il += 1
            while ir < nb and ts_b[ir] < ce:
                ir += 1
            vals = mag_b[il:ir]
            if len(vals) >= 3:
                mu = sum(vals) / len(vals)
                sd = _math.sqrt(sum((v - mu) ** 2 for v in vals) / len(vals))
            else:
                sd = 0.0
            bins_t.append(ct)
            bins_std.append(sd)
            ct += bin_ms

        # 脉冲阈值：0.14g（真实吠叫 0.2~1.7g，静默停顿 <0.06g）
        raw_barks: list[tuple[int, int]] = []
        in_b = False
        bs = S
        for idx_b, sd in enumerate(bins_std):
            t_cur = bins_t[idx_b]
            if sd >= 0.14:
                if not in_b:
                    bs = t_cur
                    in_b = True
            else:
                if in_b:
                    raw_barks.append((bs, min(E, t_cur)))
                    in_b = False
        if in_b:
            raw_barks.append((bs, E))

        # 合并间隔 < 450ms 的相邻脉冲，保留时长 >= 350ms 的有效吠叫段
        merged_barks: list[tuple[int, int]] = []
        for ba, bb in raw_barks:
            if merged_barks and ba - merged_barks[-1][1] < 450:
                merged_barks[-1] = (merged_barks[-1][0], max(merged_barks[-1][1], bb))
            else:
                merged_barks.append((ba, bb))
        merged_barks = [(ba, bb) for ba, bb in merged_barks if bb - ba >= 350]

        def _gap_mean_std(ga: int, gb: int) -> float:
            vs = [bins_std[j] for j, tj in enumerate(bins_t) if ga <= tj < gb]
            return (sum(vs) / len(vs)) if vs else 0.0

        target_bark_lid = _bark_lid if _bark_lid is not None else int(item.label_id)
        pieces_b: list[tuple[int, int, int, str]] = []
        cur_b = S
        for ba, bb in merged_barks:
            if ba - cur_b >= 1500:
                g_std = _gap_mean_std(cur_b, ba)
                if g_std <= 0.065 and _still_lid is not None:
                    pieces_b.append((cur_b, ba, _still_lid, "静止/休息"))
                else:
                    pieces_b.append((cur_b, ba, _act_lid_fast, "活动"))
            pieces_b.append((ba, bb, target_bark_lid, "吠叫"))
            cur_b = max(cur_b, bb)
        if E - cur_b >= 1500:
            g_std = _gap_mean_std(cur_b, E)
            if g_std <= 0.065 and _still_lid is not None:
                pieces_b.append((cur_b, E, _still_lid, "静止/休息"))
            else:
                pieces_b.append((cur_b, E, _act_lid_fast, "活动"))

        if not pieces_b:
            return ok({"replaced_id": item.id, "model": "0.25s脉冲包络(吠叫)", "n_created": 0, "n_bark": 0, "items": [], "note": "未检测到明显吠叫脉冲"})

        # 复用统一树形目录 + 防候选复活写入逻辑
        rec_id = item.annotation_record_id
        created_by = item.created_by or user.id
        sibs = (await db.execute(select(AnnotationLabelItem).where(
            AnnotationLabelItem.annotation_record_id == rec_id,
            AnnotationLabelItem.id != item.id,
            AnnotationLabelItem.start_time_ms < E,
            AnnotationLabelItem.end_time_ms > S,
        ))).scalars().all()
        def _iou_b(a1: int, b1: int, a2: int, b2: int) -> float:
            inter = max(0, min(b1, b2) - max(a1, a2))
            union = max(b1, b2) - min(a1, a2)
            return (inter / union) if union > 0 else 0.0

        from app.models.ai_candidate import AiCandidate, CandidateStatus
        replaced_cands: list[int] = []
        if item.from_candidate_id is not None:
            replaced_cands.append(int(item.from_candidate_id))
        kept_sibs: list[AnnotationLabelItem] = []
        for sb in sibs:
            if int(sb.label_id) == int(item.label_id) and _iou_b(S, E, int(sb.start_time_ms), int(sb.end_time_ms)) >= 0.80:
                if sb.from_candidate_id is not None:
                    replaced_cands.append(int(sb.from_candidate_id))
                await db.delete(sb)
            else:
                kept_sibs.append(sb)

        span_tag = f"{S // 1000}-{E // 1000}"
        prev_lbl = str(item.ai_model_label or "")
        if prev_lbl.startswith("S:"):
            cand_lin = f"{prev_lbl}>{span_tag}"
            if len(cand_lin) > 40:
                parts = cand_lin[2:].split(">")
                while len("S:" + ">".join(parts)) > 40 and len(parts) > 1:
                    parts.pop(0)
                cand_lin = "S:" + ">".join(parts)
            lineage_label = cand_lin[:40]
        else:
            lineage_label = f"S:{span_tag}"[:40]
        orig_ai_lid = int(item.ai_label_id or item.label_id)

        await db.delete(item)
        new_items: list[AnnotationLabelItem] = []
        kept_pieces: list[tuple[int, int, int, str]] = []
        for a, b, lid, kind in pieces_b:
            if any(int(sb.label_id) == lid and _iou_b(int(a), int(b), int(sb.start_time_ms), int(sb.end_time_ms)) >= 0.85 for sb in kept_sibs):
                continue
            ni = AnnotationLabelItem(
                annotation_record_id=rec_id,
                label_id=lid,
                ai_label_id=orig_ai_lid,
                start_time_ms=int(a),
                end_time_ms=int(b),
                source_type=LabelItemSource.ai_generated,
                is_modified=False,
                ai_confirmed=False,
                ai_model_label=lineage_label,
                created_by=created_by,
            )
            db.add(ni)
            new_items.append(ni)
            kept_pieces.append((a, b, lid, kind))

        if replaced_cands:
            for cid in set(replaced_cands):
                c_obj = await db.get(AiCandidate, cid)
                if c_obj is not None:
                    c_obj.status = CandidateStatus.rejected
                    c_obj.decided_by = user.id
                    c_obj.decided_at = datetime.now(timezone.utc)

        await db.commit()
        for ni in new_items:
            await db.refresh(ni)

        n_bark = sum(1 for _, _, _, k in kept_pieces if k == "吠叫")
        n_still = sum(1 for _, _, _, k in kept_pieces if k == "静止/休息")
        n_act = sum(1 for _, _, _, k in kept_pieces if k == "活动")
        return ok({
            "replaced_id": item_id,
            "model": "0.25s脉冲包络(吠叫)",
            "n_created": len(new_items),
            "n_scratch": 0,
            "n_shake": 0,
            "n_bark": n_bark,
            "n_still": n_still,
            "n_activity": n_act,
            "items": [
                {"id": ni.id, "start_time_ms": ni.start_time_ms, "end_time_ms": ni.end_time_ms, "label_id": ni.label_id, "kind": k}
                for ni, (_, _, _, k) in zip(new_items, kept_pieces)
            ],
        })

    # 按狗体型自动选专模
    idx = await DN.dog_index(db)
    prof = await DN.dog_profiles(db)
    did = await DN.sample_dog_id(db, smp.sample_code, smp.dog_id, smp.video_cam1_path, idx=idx, profiles=prof)
    dog = await db.get(Dog, did) if did else None
    is_small = bool(dog and dog.size == "小")
    mode_sc = "srv:train93@viterbi_strict" if is_small else "srv:train92@viterbi_strict"
    mode_sh = "srv:train92@viterbi_strict"  # #91 9分类模型，甩头/抖身 F1 82.8% 全场第一
    model_label = "#92小狗+#91甩头" if is_small else "#91全场景"
    needed_modes = list(dict.fromkeys([mode_sc, mode_sh]))

    # 查缓存，缺哪个就即时补跑哪个
    existing_runs: dict[str, SampleInferenceRun] = {}
    for m in needed_modes:
        r = (await db.execute(select(SampleInferenceRun).where(
            SampleInferenceRun.sample_id == smp.id,
            SampleInferenceRun.model_tag == "dl_cnn_best",
            SampleInferenceRun.mode == m,
        ))).scalar_one_or_none()
        if r is not None:
            existing_runs[m] = r

    missing_modes = [m for m in needed_modes if m not in existing_runs]
    if missing_modes:
        started = await start_eval_run([smp.id], missing_modes, force=False)
        if started:
            for _ in range(90):
                await asyncio.sleep(1)
                prog = eval_run_progress()
                if prog.get("status") in ("done", "idle", "failed", "cancelled") or (prog.get("total", 0) > 0 and prog.get("done", 0) >= prog.get("total", 0)):
                    break
        for m in missing_modes:
            r = (await db.execute(select(SampleInferenceRun).where(
                SampleInferenceRun.sample_id == smp.id,
                SampleInferenceRun.model_tag == "dl_cnn_best",
                SampleInferenceRun.mode == m,
            ))).scalar_one_or_none()
            if r is not None:
                existing_runs[m] = r

    run_sc = existing_runs.get(mode_sc)
    if run_sc is None:
        raise HTTPException(502, f"模型 {model_label} 推理失败或正忙，请稍后重试")

    pred_sc_all, _, _ = await _run_segments([smp], {smp.id: run_sc}, None)
    raw_sc = pred_sc_all.get(smp.id, [])

    run_sh = existing_runs.get(mode_sh)
    if run_sh is not None and run_sh.id == run_sc.id:
        raw_sh = raw_sc
    elif run_sh is not None:
        pred_sh_all, _, _ = await _run_segments([smp], {smp.id: run_sh}, None)
        raw_sh = pred_sh_all.get(smp.id, [])
    else:
        raw_sh = []

    def _merge_spans(spans: list[tuple[int, int]], gap_ms: int) -> list[tuple[int, int]]:
        spans.sort()
        out: list[tuple[int, int]] = []
        for a, b in spans:
            if out and a <= out[-1][1] + gap_ms:
                out[-1] = (out[-1][0], max(out[-1][1], b))
            else:
                out.append((a, b))
        return out

    sc_spans: list[tuple[int, int]] = []
    for seg in raw_sc:
        a, b = max(int(seg.start_ms), S), min(int(seg.end_ms), E)
        if b - a >= 500 and "抓挠" in str(getattr(seg, "label", "") or ""):
            sc_spans.append((a, b))
    merged_sc = _merge_spans(sc_spans, 500)

    # 若严格模式 0 检出，自动退回宽松模式（viterbi_precise）再捞一次疑似抓挠
    if not merged_sc and "@viterbi_strict" in mode_sc:
        mode_fb = mode_sc.replace("@viterbi_strict", "@viterbi_precise")
        run_fb = (await db.execute(select(SampleInferenceRun).where(
            SampleInferenceRun.sample_id == smp.id,
            SampleInferenceRun.model_tag == "dl_cnn_best",
            SampleInferenceRun.mode == mode_fb,
        ))).scalar_one_or_none()
        if run_fb is None:
            started_fb = await start_eval_run([smp.id], [mode_fb], force=False)
            if started_fb:
                for _ in range(45):
                    await asyncio.sleep(1)
                    prog = eval_run_progress()
                    if prog.get("status") in ("done", "idle", "failed", "cancelled") or (prog.get("total", 0) > 0 and prog.get("done", 0) >= prog.get("total", 0)):
                        break
            run_fb = (await db.execute(select(SampleInferenceRun).where(
                SampleInferenceRun.sample_id == smp.id,
                SampleInferenceRun.model_tag == "dl_cnn_best",
                SampleInferenceRun.mode == mode_fb,
            ))).scalar_one_or_none()
        if run_fb is not None:
            pred_fb_all, _, _ = await _run_segments([smp], {smp.id: run_fb}, None)
            fb_spans: list[tuple[int, int]] = []
            for seg in pred_fb_all.get(smp.id, []):
                a, b = max(int(seg.start_ms), S), min(int(seg.end_ms), E)
                if b - a >= 500 and "抓挠" in str(getattr(seg, "label", "") or ""):
                    fb_spans.append((a, b))
            if fb_spans:
                merged_sc = _merge_spans(fb_spans, 500)
                model_label = f"{model_label}(宽松补捞)"

    sh_spans: list[tuple[int, int]] = []
    for seg in raw_sh:
        a, b = max(int(seg.start_ms), S), min(int(seg.end_ms), E)
        lbl_str = str(getattr(seg, "label", "") or "")
        if b - a >= 300 and ("甩头" in lbl_str or "抖身" in lbl_str or "甩身体" in lbl_str):
            sh_spans.append((a, b))

    # 补充：直接扫 3 轴加速度高能尖峰（Viterbi 4s 窗常会吞掉抓挠中夹杂的 1s 短甩身）
    ts_ms_list: list[int] = []
    xyz_list: list[tuple[float, float, float]] = []
    try:
        if smp.imu_csv_path:
            import csv as _csv
            import math as _math
            from datetime import datetime as _dt
            from pathlib import Path as _Path
            from app.core.config import settings as _settings
            csv_full = _Path(_settings.nas_root) / smp.imu_csv_path.lstrip("/")
            if csv_full.is_file():
                mag_list: list[float] = []
                t0_dt = None
                with csv_full.open("r", encoding="utf-8", errors="ignore") as _f:
                    rdr = _csv.DictReader(_f)
                    cols = rdr.fieldnames or []
                    tc = next((c for c in cols if "time" in c.lower() or "ts" in c.lower()), None)
                    ac = [c for c in cols if "acc" in c.lower()][:3]
                    if tc and len(ac) == 3:
                        for row in rdr:
                            try:
                                raw_t = row[tc]
                                if t0_dt is None:
                                    t0_dt = _dt.fromisoformat(raw_t.replace("Z", "+00:00"))
                                dt_cur = _dt.fromisoformat(raw_t.replace("Z", "+00:00"))
                                rel_ms = int((dt_cur - t0_dt).total_seconds() * 1000)
                                if rel_ms < S - 1000:
                                    continue
                                if rel_ms > E + 1000:
                                    break
                                ax, ay, az = float(row[ac[0]]), float(row[ac[1]]), float(row[ac[2]])
                                ts_ms_list.append(rel_ms)
                                mag_list.append(_math.sqrt(ax * ax + ay * ay + az * az))
                                xyz_list.append((ax, ay, az))
                            except Exception:
                                continue
                if len(mag_list) >= 20:
                    smags = sorted(mag_list)
                    p90 = smags[int(len(smags) * 0.90)]
                    # 0.5s 滑窗步长 0.25s 检测高能甩身尖峰
                    win_ms, step_ms = 500, 250
                    idx_l, idx_r = 0, 0
                    n_pts = len(ts_ms_list)
                    raw_bursts: list[tuple[int, int]] = []
                    cur_t = S
                    while cur_t + win_ms <= E:
                        while idx_l < n_pts and ts_ms_list[idx_l] < cur_t:
                            idx_l += 1
                        while idx_r < n_pts and ts_ms_list[idx_r] < cur_t + win_ms:
                            idx_r += 1
                        if idx_r - idx_l >= 5:
                            w = mag_list[idx_l:idx_r]
                            mx = max(w)
                            mean = sum(w) / len(w)
                            sd = _math.sqrt(sum((v - mean) ** 2 for v in w) / len(w))
                            if ((mx >= 3.5 and sd >= 0.70) or mx >= 4.5) and mx >= max(3.2, 2.0 * p90):
                                raw_bursts.append((max(S, cur_t - 200), min(E, cur_t + win_ms + 200)))
                        cur_t += step_ms
                    for ba, bb in _merge_spans(raw_bursts, 600):
                        if 400 <= (bb - ba) <= 4000:
                            sh_spans.append((ba, bb))
    except Exception:
        pass

    merged_sh = _merge_spans(sh_spans, 500)

    # 找本项目的「活动」与「甩头/抖身」标签 id
    proj_labels = (await db.execute(
        select(LabelDefinition).where(LabelDefinition.project_id == task.project_id)
    )).scalars().all()
    act_lid = next((int(x.id) for x in proj_labels if x.display_name == "活动"), None)
    if act_lid is None:
        raise HTTPException(400, "当前项目缺少「活动」标签，无法自动拆分")
    shake_lid = next(
        (int(x.id) for x in proj_labels if x.display_name in ("甩头/抖身", "甩身体", "甩头", "抖身", "甩头/抖身-甩头")),
        None,
    )
    if shake_lid is None:
        shake_lid = next(
            (int(x.id) for x in proj_labels if "甩头" in x.display_name or "抖身" in x.display_name or "甩身" in x.display_name),
            None,
        )

    # 若原段本身就是抓挠子类别（如 抓挠-头颈耳），保留原细分标签；若原段是「活动」等非抓挠段，则自动贴项目里的「抓挠」标签
    orig_lbl_name = next((x.display_name for x in proj_labels if int(x.id) == int(item.label_id)), "")
    if "抓挠" in orig_lbl_name:
        scratch_lid = int(item.label_id)
    else:
        scratch_lid = (
            next((int(x.id) for x in proj_labels if x.display_name == "抓挠"), None)
            or next((int(x.id) for x in proj_labels if "抓挠" in x.display_name), int(item.label_id))
        )

    # 若项目有「甩头/抖身」标签，把甩身子从抓挠里优先切出来，避免抓挠夹杂甩身子
    events: list[tuple[int, int, int, str]] = []
    if shake_lid is not None and merged_sh:
        for sa, sb in merged_sh:
            events.append((sa, sb, shake_lid, "甩头/抖身"))
        # 从抓挠区间里扣掉甩头/抖身区间
        for a, b in merged_sc:
            parts = [(a, b)]
            for sa, sb in merged_sh:
                nxt: list[tuple[int, int]] = []
                for pa, pb in parts:
                    if sb <= pa or sa >= pb:
                        nxt.append((pa, pb))
                    else:
                        if sa - pa >= 500:
                            nxt.append((pa, sa))
                        if pb - sb >= 500:
                            nxt.append((sb, pb))
                parts = nxt
            for pa, pb in parts:
                events.append((pa, pb, scratch_lid, "抓挠"))
    else:
        for a, b in merged_sc:
            events.append((a, b, scratch_lid, "抓挠"))

    # Step 2: 短时包络切谷（解决 4s CNN 窗粘连 0.6~2s 停顿间隙的问题，把连续多阵抓挠切回独立单阵）
    if len(ts_ms_list) >= 30 and len(xyz_list) == len(ts_ms_list):
        import math as _m2
        refined_events: list[tuple[int, int, int, str]] = []
        n_all = len(ts_ms_list)
        for ea, eb, elid, ekind in events:
            if ekind != "抓挠" or (eb - ea) < 8000:
                refined_events.append((ea, eb, elid, ekind))
                continue
            # 0.5s 滑窗、0.1s 步长计算 3 轴合成振荡标准差
            grid_t: list[int] = []
            env_v: list[float] = []
            il, ir = 0, 0
            while il < n_all and ts_ms_list[il] < ea:
                il += 1
            cur_g = ea
            while cur_g + 400 <= eb:
                while il < n_all and ts_ms_list[il] < cur_g:
                    il += 1
                while ir < n_all and ts_ms_list[ir] < cur_g + 500:
                    ir += 1
                if ir - il >= 5:
                    cnt = ir - il
                    sx = sy = sz = 0.0
                    for k in range(il, ir):
                        x0, y0, z0 = xyz_list[k]
                        sx += x0; sy += y0; sz += z0
                    mx, my, mz = sx / cnt, sy / cnt, sz / cnt
                    vx = vy = vz = 0.0
                    for k in range(il, ir):
                        x0, y0, z0 = xyz_list[k]
                        vx += (x0 - mx) ** 2; vy += (y0 - my) ** 2; vz += (z0 - mz) ** 2
                    env_v.append(_m2.sqrt((vx + vy + vz) / cnt))
                else:
                    env_v.append(0.0)
                grid_t.append(cur_g)
                cur_g += 100
            if len(env_v) >= 20:
                senv = sorted(env_v)
                p75 = senv[int(len(senv) * 0.75)]
                thr = max(0.14, p75 * 0.48)
                bursts: list[tuple[int, int]] = []
                in_b, b0 = False, ea
                for gt, ev in zip(grid_t, env_v):
                    if ev >= thr and not in_b:
                        in_b, b0 = True, gt
                    elif ev < thr and in_b:
                        in_b = False
                        bursts.append((b0, min(eb, gt + 400)))
                if in_b:
                    bursts.append((b0, eb))
                # 合并 < 500ms 的极短抖动间隙，过滤 < 1200ms 的碎点
                mb: list[tuple[int, int]] = []
                for ba, bb in bursts:
                    if mb and ba - mb[-1][1] < 500:
                        mb[-1] = (mb[-1][0], max(mb[-1][1], bb))
                    else:
                        mb.append((ba, bb))
                mb = [(ba, bb) for ba, bb in mb if bb - ba >= 1200]
                if len(mb) >= 2:
                    for ba, bb in mb:
                        refined_events.append((ba, bb, elid, ekind))
                    continue
            refined_events.append((ea, eb, elid, ekind))
        events = refined_events

    events.sort(key=lambda x: (x[0], x[1]))

    pieces: list[tuple[int, int, int, str]] = []
    cur = S
    for a, b, lid, kind in events:
        if a - cur >= 1000:
            pieces.append((cur, a, act_lid, "活动"))
        pieces.append((a, b, lid, kind))
        cur = max(cur, b)
    if E - cur >= 1000:
        pieces.append((cur, E, act_lid, "活动"))
    if not pieces:
        pieces.append((S, E, act_lid, "活动"))

    rec_id = item.annotation_record_id
    created_by = item.created_by or user.id

    # 先查同记录下与 [S, E] 重叠的已有片段，清理同类的完全重复副本并避免新拆子段产生重复
    sibs = (await db.execute(select(AnnotationLabelItem).where(
        AnnotationLabelItem.annotation_record_id == rec_id,
        AnnotationLabelItem.id != item.id,
        AnnotationLabelItem.start_time_ms < E,
        AnnotationLabelItem.end_time_ms > S,
    ))).scalars().all()

    def _iou(a1: int, b1: int, a2: int, b2: int) -> float:
        inter = max(0, min(b1, b2) - max(a1, a2))
        union = max(b1, b2) - min(a1, a2)
        return (inter / union) if union > 0 else 0.0

    # 收集被替换片段及同类重叠旧段的 from_candidate_id，防止打开工作台时「补回确认过的候选」把它复活
    from app.models.ai_candidate import AiCandidate, CandidateStatus
    replaced_cands: list[int] = []
    if item.from_candidate_id is not None:
        replaced_cands.append(int(item.from_candidate_id))

    kept_sibs: list[AnnotationLabelItem] = []
    for sb in sibs:
        if int(sb.label_id) == int(item.label_id) and _iou(S, E, int(sb.start_time_ms), int(sb.end_time_ms)) >= 0.80:
            if sb.from_candidate_id is not None:
                replaced_cands.append(int(sb.from_candidate_id))
            await db.delete(sb)
        else:
            kept_sibs.append(sb)

    # 记录多级细分谱系（S:18-52 → S:18-52>33-52 → S:...，≤40字符）并保留原类别 ai_label_id 防止非抓挠子段被筛掉
    span_tag = f"{S // 1000}-{E // 1000}"
    prev_lbl = str(item.ai_model_label or "")
    if prev_lbl.startswith("S:"):
        cand_lineage = f"{prev_lbl}>{span_tag}"
        if len(cand_lineage) > 40:
            parts = cand_lineage[2:].split(">")
            while len("S:" + ">".join(parts)) > 40 and len(parts) > 1:
                parts.pop(0)
            cand_lineage = "S:" + ">".join(parts)
        lineage_label = cand_lineage[:40]
    else:
        lineage_label = f"S:{span_tag}"[:40]
    orig_ai_lid = int(item.ai_label_id or item.label_id)

    await db.delete(item)
    new_items: list[AnnotationLabelItem] = []
    kept_pieces: list[tuple[int, int, int, str]] = []
    for a, b, lid, kind in pieces:
        # 已有同类高度重合段（IoU >= 0.85）则跳过，不制造重复段
        if any(int(sb.label_id) == lid and _iou(int(a), int(b), int(sb.start_time_ms), int(sb.end_time_ms)) >= 0.85 for sb in kept_sibs):
            continue
        ni = AnnotationLabelItem(
            annotation_record_id=rec_id,
            label_id=lid,
            ai_label_id=orig_ai_lid,
            start_time_ms=int(a),
            end_time_ms=int(b),
            source_type=LabelItemSource.ai_generated,
            is_modified=False,
            ai_confirmed=False,
            ai_model_label=lineage_label,
            created_by=created_by,
        )
        db.add(ni)
        new_items.append(ni)
        kept_pieces.append((a, b, lid, kind))
    pieces = kept_pieces

    # 继承或排除候选，杜绝刷新后复活原段
    if replaced_cands:
        uniq_cands = list(dict.fromkeys(replaced_cands))
        if new_items:
            new_items[0].from_candidate_id = uniq_cands[0]
            extra_cands = uniq_cands[1:]
        else:
            extra_cands = uniq_cands
        for cid in extra_cands:
            cand = await db.get(AiCandidate, cid)
            if cand is not None and cand.status == CandidateStatus.confirmed:
                cand.status = CandidateStatus.rejected
                cand.decided_by, cand.decided_at = user.id, _decided_at()

    await db.commit()
    for ni in new_items:
        await db.refresh(ni)

    n_sc = sum(1 for x in pieces if x[3] == "抓挠")
    n_sh = sum(1 for x in pieces if x[3] == "甩头/抖身")
    n_act = sum(1 for x in pieces if x[3] == "活动")
    return ok({
        "n_scratch": n_sc,
        "n_shake": n_sh,
        "n_activity": n_act,
        "model_label": model_label,
        "created_ids": [ni.id for ni in new_items],
    })


class AiSplitRevertIn(BaseModel):
    item_ids: list[int] = Field(..., min_length=1)


@router.post("/ai-split-revert")
async def ai_split_revert(
    body: AiSplitRevertIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """把 AI细分 目录下的多条子段合回原来的 1 条片段（支持 L2→L1 逐级还原）。"""
    items = (await db.execute(
        select(AnnotationLabelItem).where(AnnotationLabelItem.id.in_(body.item_ids))
    )).scalars().all()
    if not items:
        raise HTTPException(404, "未找到要还原的子段")
    rec_ids = {int(x.annotation_record_id) for x in items}
    if len(rec_ids) != 1:
        raise HTTPException(400, "子段不属于同一条标注记录")
    rec_id = next(iter(rec_ids))
    # 找到共同的目录前缀，连同当前列表里被筛选藏起来的同目录子段一起查全并合并
    prev_lbl = str(items[0].ai_model_label or "")
    restored_model_lbl: str | None = None
    tag_s_ms: int | None = None
    tag_e_ms: int | None = None
    if prev_lbl.startswith("S:"):
        # 取所有传入子段的最短公共前缀作为被还原目录
        all_parts = [[p for p in str(x.ai_model_label or "")[2:].split(">") if p] for x in items if str(x.ai_model_label or "").startswith("S:")]
        min_len = min((len(p) for p in all_parts), default=0)
        prefix_parts = all_parts[0][:min_len] if (all_parts and min_len > 0) else []
        if prefix_parts:
            grp_prefix = "S:" + ">".join(prefix_parts)
            # 把同一目录下所有子段（含被筛选隐藏的）一并查出来
            all_sibs = (await db.execute(
                select(AnnotationLabelItem).where(
                    AnnotationLabelItem.annotation_record_id == rec_id,
                    or_(
                        AnnotationLabelItem.ai_model_label == grp_prefix,
                        AnnotationLabelItem.ai_model_label.like(f"{grp_prefix}>%"),
                    ),
                )
            )).scalars().all()
            if all_sibs:
                items = list({int(x.id): x for x in [*items, *all_sibs]}.values())
            last_seg = prefix_parts[-1]
            if "-" in last_seg:
                try:
                    a_s, b_s = last_seg.split("-", 1)
                    tag_s_ms, tag_e_ms = int(a_s) * 1000, int(b_s) * 1000
                except Exception:
                    pass
            if len(prefix_parts) > 1:
                restored_model_lbl = "S:" + ">".join(prefix_parts[:-1])

    min_s = min(int(x.start_time_ms) for x in items)
    max_e = max(int(x.end_time_ms) for x in items)
    # 若曾删过其中某条子段或裁掉短间隙，用目录记录的原起止兜底还原完整区间
    if tag_s_ms is not None and tag_s_ms < min_s:
        min_s = tag_s_ms
    if tag_e_ms is not None and tag_e_ms > max_e:
        max_e = tag_e_ms
    # 还原类别：优先用保留的 ai_label_id（即原段类别）
    orig_lid = next((int(x.ai_label_id) for x in items if x.ai_label_id is not None), int(items[0].label_id))
    from app.models.ai_candidate import AiCandidate, CandidateStatus
    cands = list(dict.fromkeys(int(x.from_candidate_id) for x in items if x.from_candidate_id is not None))
    created_by = items[0].created_by or user.id
    for x in items:
        await db.delete(x)
    restored = AnnotationLabelItem(
        annotation_record_id=rec_id,
        label_id=orig_lid,
        ai_label_id=orig_lid if restored_model_lbl else None,
        from_candidate_id=cands[0] if cands else None,
        start_time_ms=min_s,
        end_time_ms=max_e,
        source_type=LabelItemSource.human_added if not restored_model_lbl else LabelItemSource.ai_generated,
        is_modified=False,
        ai_confirmed=False,
        ai_model_label=restored_model_lbl,
        created_by=created_by,
    )
    for cid in cands[1:]:
        cand = await db.get(AiCandidate, cid)
        if cand is not None and cand.status == CandidateStatus.confirmed:
            cand.status = CandidateStatus.rejected
            cand.decided_by, cand.decided_at = user.id, _decided_at()
    db.add(restored)
    await db.commit()
    await db.refresh(restored)
    return ok({"id": restored.id, "start_time_ms": min_s, "end_time_ms": max_e, "label_id": orig_lid})

"""
疑似抓挠候选：AI 预标注（稳定版/v2）为了准会滤掉一部分真抓挠，label_service 用低门槛
再抽一遍（模型低置信 / 频谱像抓挠但没判）返回 candidates，存在 ai_candidates 里。

候选不进任务草稿——标注员在工作台里看「疑似抓挠」列表，跳过去看两秒视频，确认就变成
一条正式的人工片段（写进当前轮草稿），排除就记一笔。两种决定都是重训模型时最有价值的
数据：确认 = 模型漏检的正样本，排除 = 误报的负样本。
"""

import json
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user
from app.db.session import get_db
from app.models.ai_candidate import SPECIAL_REASONS, AiCandidate, CandidateStatus
from app.models.annotation import AnnotationLabelItem, AnnotationRecord, LabelItemSource, RecordSourceType
from app.models.label import LabelDefinition
from app.models.sample import Sample
from app.models.task import Task
from app.models.user import User, UserRole
from app.schemas.envelope import ok
from app.services import vision_index_service as vindex
from app.services import vision_sam_client
from app.services.grooming_labels import alias_names
from app.services.task_scope import apply_task_scope

router = APIRouter(prefix="/candidates", tags=["candidates"])


def _out(c: AiCandidate) -> dict:
    return {
        "id": c.id, "task_id": c.task_id, "round_no": c.round_no, "label_name": c.label_name,
        "start_time_ms": c.start_time_ms, "end_time_ms": c.end_time_ms,
        "confidence": c.confidence, "spec": c.spec, "reason": c.reason, "model": c.model,
        # 模型看到了什么 + 为什么这么判：人复核时的第一眼信息，不对的话不用点开视频就能排掉
        "evidence": c.evidence,
        "status": c.status.value, "decided_by": c.decided_by,
        # 确认成了哪个类别（空 = 就是抓挠）：列表里要显示「已确认 → 甩身体」
        "decided_label_id": c.decided_label_id,
        "uncertain_reason": c.uncertain_reason,
        "decided_at": c.decided_at.isoformat() if c.decided_at else None,
        # 审核标的「这条判断有问题」
        "review_note": c.review_note,
        "review_flag_by": c.review_flag_by,
        "boundary_edits": _edits(c.boundary_edits),
    }


def _edits(raw: str | None) -> list:
    try:
        v = json.loads(raw) if raw else []
    except ValueError:
        return []
    return v if isinstance(v, list) else []


async def _visible_task(db: AsyncSession, task_id: int, user: User) -> Task:
    task = (
        await db.execute(apply_task_scope(select(Task).where(Task.id == task_id), user).limit(1))
    ).scalar_one_or_none()
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在或无权访问")
    return task


@router.get("")
async def list_candidates(
    task_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
):
    """某个任务当前轮的候选，可疑程度高的排前面（频谱来源优先，再按置信度倒序）。"""
    task = await _visible_task(db, task_id, user)
    rows = (
        await db.execute(
            select(AiCandidate)
            .where(AiCandidate.task_id == task.id, AiCandidate.round_no == task.round_no)
            .order_by(AiCandidate.start_time_ms)
        )
    ).scalars().all()
    return ok([_out(c) for c in rows])


@router.delete("/similar")
async def clear_similar(task_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """把这个任务当前轮里**还没判过的**「画面相似」候选全删掉。

    找相似常常只是试一下参数，找错了一堆没必要一条条排除；已经确认 / 排除 / 待定的
    是人的判断，不动。返回删了几条。
    """
    task = await _visible_task(db, task_id, user)
    rows = (await db.execute(
        select(AiCandidate).where(AiCandidate.task_id == task.id, AiCandidate.round_no == task.round_no,
                                  AiCandidate.reason == "similar", AiCandidate.status == CandidateStatus.pending)
    )).scalars().all()
    for r in rows:
        await db.delete(r)
    await db.commit()
    return ok({"deleted": len(rows)})


class DecideIn(BaseModel):
    decision: str  # confirmed / rejected / uncertain / pending
    label_id: int | None = None  # 确认时写进草稿用哪个标签，留空按 label_name 找
    uncertain_reason: str | None = None  # 待定时是哪一种：no_view / ambiguous / needs_split


@router.post("/repair-items")
async def repair_items(task_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """
    补回"确认过、但草稿里没有对应片段"的候选。

    为什么会缺：确认/改类别是这里直接往草稿里写一条，而工作台那边紧接着又用它
    本地那份列表（还不知道刚写的这条）存了一次草稿——存草稿是 replace-in-place，
    不在列表里的条目会被删掉，于是刚建的片段立刻就没了。前端的顺序已经改过来了，
    这里负责把之前丢掉的补回来。

    候选行上信息是全的（时间、确认成了哪个类别、置信度），重建是确定的；
    已经有对应片段的不重复建，可以反复调。
    """
    task = await _visible_task(db, task_id, user)
    cands = (
        await db.execute(
            select(AiCandidate).where(
                AiCandidate.task_id == task_id,
                AiCandidate.round_no == task.round_no,
                AiCandidate.status == CandidateStatus.confirmed,
            )
        )
    ).scalars().all()
    if not cands:
        return ok({"repaired": 0})

    record = (
        await db.execute(
            select(AnnotationRecord).where(
                AnnotationRecord.task_id == task_id, AnnotationRecord.round_no == task.round_no
            )
        )
    ).scalar_one_or_none()
    if record is None:
        record = AnnotationRecord(task_id=task_id, round_no=task.round_no, source_type=RecordSourceType.ai_revised)
        db.add(record)
        await db.flush()

    # 已有的片段：按候选 id 认一遍，**再按「同起止 + 同类别」认一遍**。
    #
    # 只按 from_candidate_id 认的话会跟草稿那边的去重打架：存草稿时同标签同起止
    # 的只留一条（留 id 小的），要是被留下的那条恰好没挂 from_candidate_id，
    # 这里就以为"这条候选的片段丢了"，又补一条回去——人存完草稿看着干净了，
    # 关掉重开又变回两行，来回拉锯。
    rows_ = (
        await db.execute(
            select(AnnotationLabelItem.from_candidate_id, AnnotationLabelItem.label_id,
                   AnnotationLabelItem.start_time_ms, AnnotationLabelItem.end_time_ms).where(
                AnnotationLabelItem.annotation_record_id == record.id,
            )
        )
    ).all()
    have = {cid for cid, _l, _s, _e in rows_ if cid is not None}
    have_span = {(l, s_, e_) for _cid, l, s_, e_ in rows_}
    n = 0
    for c in cands:
        if c.id in have:
            continue
        label_id = c.decided_label_id
        if label_id is None:
            label_id = (
                await db.execute(
                    select(LabelDefinition.id).where(
                        LabelDefinition.project_id == task.project_id,
                        (LabelDefinition.display_name.in_(alias_names(c.label_name))) | (LabelDefinition.code == c.label_name),
                    ).limit(1)
                )
            ).scalar_one_or_none()
        if label_id is None:
            continue
        if (label_id, c.start_time_ms, c.end_time_ms) in have_span:
            continue        # 同类别同起止的已经有了，只是没挂着这条候选的 id
        db.add(
            AnnotationLabelItem(
                annotation_record_id=record.id,
                label_id=label_id,
                start_time_ms=c.start_time_ms,
                end_time_ms=c.end_time_ms,
                source_type=LabelItemSource.human_added,
                is_modified=False,
                ai_confidence=c.confidence, ai_model_label=c.ai_model_label,
                ai_confirmed=False,
                from_candidate_id=c.id,
                created_by=c.decided_by or user.id,
            )
        )
        n += 1
    if n:
        await db.commit()
    return ok({"repaired": n})


class ReviewNoteIn(BaseModel):
    note: str | None = Field(None, max_length=300)


class SpanIn(BaseModel):
    start_time_ms: int = Field(..., ge=0)
    end_time_ms: int = Field(..., ge=0)


@router.put("/{candidate_id}/span")
async def set_span(
    candidate_id: int,
    body: SpanIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """在波形上调疑似片段的起止。跟改片段一个规矩：自己认领在标的任务能改，管理员都能改。
    每改一次记一笔（从多少改到多少、谁、什么时候）。"""
    from app.models.task import TaskStatus
    from app.services.task_service import _append_boundary_edit

    if body.end_time_ms - body.start_time_ms < 100:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "结束要比开始晚至少 0.1 秒")
    cand = await db.get(AiCandidate, candidate_id)
    if cand is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "候选不存在")
    task = await _visible_task(db, cand.task_id, user)
    if cand.round_no != task.round_no:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这条候选不在当前这一轮里（任务已经进入新一轮？刷新一下）")
    mine = task.status == TaskStatus.IN_PROGRESS and task.locked_by == user.id
    # 专项的起止不进任务标注，谁判谁就能调，不用认领
    if not mine and cand.reason not in SPECIAL_REASONS and user.role not in (UserRole.admin, UserRole.super_admin):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有正在标这个任务的人（或管理员）能改起止")
    old = (cand.start_time_ms, cand.end_time_ms)
    new = (body.start_time_ms, body.end_time_ms)
    if old != new:
        cand.boundary_edits = _append_boundary_edit(cand.boundary_edits, old, new, user)
        cand.start_time_ms, cand.end_time_ms = new
        await db.commit()
        await db.refresh(cand)
    return ok(_out(cand))


class SplitIn(BaseModel):
    at_ms: int = Field(..., ge=0)


@router.post("/{candidate_id}/split")
async def split_candidate(
    candidate_id: int,
    body: SplitIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """专项片段里混着几个动作（抓挠一会、休息一会、又抓、再甩身体）：在某个时刻切成前后两段，
    各自去判。只切还没判的专项片段；切出来的后一段照抄来源 / 说明，状态待判，起止各记一笔调整。"""
    from app.services.task_service import _append_boundary_edit

    cand = await db.get(AiCandidate, candidate_id)
    if cand is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "候选不存在")
    task = await _visible_task(db, cand.task_id, user)
    if cand.round_no != task.round_no:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这条候选不在当前这一轮里（刷新一下）")
    if cand.reason not in SPECIAL_REASONS:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "只有专项片段能切开")
    if cand.status != CandidateStatus.pending:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "已经判过了，先撤回再切")
    at = int(body.at_ms)
    if at - cand.start_time_ms < 500 or cand.end_time_ms - at < 500:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "切点要离两头各至少 0.5 秒（把视频播到这一段中间要切的地方）")
    old_end = cand.end_time_ms
    piece = AiCandidate(
        task_id=cand.task_id, round_no=cand.round_no, label_name=cand.label_name,
        start_time_ms=at, end_time_ms=old_end, confidence=cand.confidence, spec=cand.spec,
        reason=cand.reason, model=cand.model, evidence=cand.evidence, status=CandidateStatus.pending,
        boundary_edits=_append_boundary_edit(None, (cand.start_time_ms, old_end), (at, old_end), user),
    )
    cand.boundary_edits = _append_boundary_edit(cand.boundary_edits, (cand.start_time_ms, old_end), (cand.start_time_ms, at), user)
    cand.end_time_ms = at
    db.add(piece)
    await db.commit()
    await db.refresh(cand)
    await db.refresh(piece)
    return ok({"left": _out(cand), "right": _out(piece)})


@router.put("/{candidate_id}/review-note")
async def set_review_note(
    candidate_id: int,
    body: ReviewNoteIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """给一条疑似片段的判断标「有问题」（或清掉）。规则跟已标注片段上的一样：
    管理员 / 审核员能标能清；标注员只能在自己认领的任务里清掉。不改判断本身。"""
    cand = await db.get(AiCandidate, candidate_id)
    if cand is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "候选不存在")
    task = await _visible_task(db, cand.task_id, user)
    if cand.round_no != task.round_no:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这条候选不在当前这一轮里（任务已经进入新一轮？刷新一下）")
    note = (body.note or "").strip() or None
    privileged = user.role in (UserRole.admin, UserRole.super_admin, UserRole.reviewer)
    if not privileged and not (note is None and task.locked_by == user.id):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "只有审核员 / 管理员能标「有问题」；标注员只能在自己认领的任务里清掉")
    cand.review_note = note
    cand.review_flag_by = user.id if note else None
    cand.review_flag_at = datetime.now(UTC).replace(tzinfo=None) if note else None
    await db.commit()
    await db.refresh(cand)
    return ok(_out(cand))


@router.post("/{candidate_id}/decide")
async def decide(
    candidate_id: int,
    body: DecideIn,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    if body.decision not in ("confirmed", "rejected", "uncertain", "pending"):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "decision 只能是 confirmed/rejected/uncertain/pending"
        )
    cand = await db.get(AiCandidate, candidate_id)
    if cand is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "候选不存在")
    task = await _visible_task(db, cand.task_id, user)

    if body.decision == "confirmed":
        label_id = body.label_id
        if label_id is None:
            # 同名标签在一个项目里可能不止一条（停用的旧的 + 现在这条）。
            # 不加顺序的话 limit(1) 挑哪条看数据库心情——两次确认挑中不同的 id，
            # 下面按 label_id 找重叠就找不着，于是同一段时间会出现两行一模一样的
            label_id = (
                await db.execute(
                    select(LabelDefinition.id).where(
                        LabelDefinition.project_id == task.project_id,
                        (LabelDefinition.display_name.in_(alias_names(cand.label_name))) | (LabelDefinition.code == cand.label_name),
                    ).order_by(LabelDefinition.is_active.desc(), LabelDefinition.id).limit(1)
                )
            ).scalar_one_or_none()
        if label_id is None:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"项目里没有「{cand.label_name}」标签，先去标签管理里加")
        # 专项（模型调整用）：判断只记在这条疑似片段上——是漏标的（确认）、其实是别的（改成别的）、
        # 起止 / 复合动作 / 看不清（待定原因）、不是（排除）。不往任务标注里写，所以不用认领、不用提交，
        # 也不会撞上提交时的时间重叠检查
        if cand.reason not in SPECIAL_REASONS:
            record = (
                await db.execute(
                    select(AnnotationRecord).where(
                        AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no
                    )
                )
            ).scalar_one_or_none()
            if record is None:
                record = AnnotationRecord(task_id=task.id, round_no=task.round_no, source_type=RecordSourceType.ai_revised)
                db.add(record)
                await db.flush()
            # 同类别已经有一条压在这段时间上，就把它撑开，别再加一条。
            #
            # 「疑似抓挠」候选常常跟 AI 已经出的抓挠片段指向同一次动作——确认一下就
            # 多出一条一模一样的，两条都留着的后果不是"多一行"：这些片段是原样送去
            # 算「今天抓了几次、共多久」的，同一次抓挠被算成两次，C 值跟着虚高。
            # 皮肤评估是拿来判断要不要干预的，数字虚高比没有数字更糟。
            #
            # 只在**真正重叠**时并（严格 < ，不含紧挨着的）：22:00:05 结束、
            # 22:00:05 开始的两条很可能就是分开的两次，并了反而少算。
            # 「同类别」按**名字**算，不是按 label_id：一个项目里同名的标签可能有两条
            # （停用的旧的 + 现在这条），按 id 比的话，挂在另一条 id 上的那行就看不见，
            # 于是同一段时间留下两行一模一样的——界面上完全分不出差别，人只会以为是 bug
            same_name = [label_id, *(
                await db.execute(
                    select(LabelDefinition.id).where(
                        LabelDefinition.project_id == task.project_id,
                        LabelDefinition.display_name.in_(
                            select(LabelDefinition.display_name).where(LabelDefinition.id == label_id)),
                    )
                )
            ).scalars()]
            dup = (
                await db.execute(
                    select(AnnotationLabelItem).where(
                        AnnotationLabelItem.annotation_record_id == record.id,
                        AnnotationLabelItem.label_id.in_(set(same_name)),
                        AnnotationLabelItem.start_time_ms < cand.end_time_ms,
                        AnnotationLabelItem.end_time_ms > cand.start_time_ms,
                    )
                )
            ).scalars().first()
            if dup is not None:
                dup.start_time_ms = min(dup.start_time_ms, cand.start_time_ms)
                dup.end_time_ms = max(dup.end_time_ms, cand.end_time_ms)
                # 记上出处：点错了还能退回候选重新判断，跟新建那条一个待遇
                if dup.from_candidate_id is None:
                    dup.from_candidate_id = cand.id
                # 人特意从候选里确认出来的，算人碰过——否则它还挂着"没人看过的AI片段"，
                # 按片段取的导出会把它跳过，等于白确认一场
                dup.ai_confirmed = True
                cand.status = CandidateStatus(body.decision)
                # 重新判断过了：审核标的问题算处理过
                cand.review_note = cand.review_flag_by = cand.review_flag_at = None
                cand.decided_label_id = label_id
                cand.uncertain_reason = None
                cand.decided_by = user.id
                cand.decided_at = datetime.now(UTC).replace(tzinfo=None)
                await db.commit()
                await db.refresh(cand)
                return ok(_out(cand))

            db.add(
                AnnotationLabelItem(
                    annotation_record_id=record.id,
                    label_id=label_id,
                    start_time_ms=cand.start_time_ms,
                    end_time_ms=cand.end_time_ms,
                    # 人工从候选里确认出来的 = 模型漏检、人补上的，算人工片段
                    source_type=LabelItemSource.human_added,
                    is_modified=False,
                    ai_confidence=cand.confidence, ai_model_label=cand.ai_model_label,
                    ai_confirmed=False,
                    # 记住出处，回头点错了能退回候选重新判断
                    from_candidate_id=cand.id,
                    # 候选阶段调过的起止也算这条的调整记录
                    boundary_edits=cand.boundary_edits,
                    created_by=user.id,
                )
            )

    cand.status = CandidateStatus(body.decision)
    # 重新判断过了：审核标的问题算处理过
    cand.review_note = cand.review_flag_by = cand.review_flag_at = None
    # 记下确认成了哪个类别：抓挠以外的说明是"人纠正过的误报"，统计里要分开看
    cand.decided_label_id = label_id if body.decision == "confirmed" else None
    # 待定原因；不是待定就清掉，别留个孤零零的原因在库里
    cand.uncertain_reason = body.uncertain_reason if body.decision == "uncertain" else None
    cand.decided_by = user.id if body.decision != "pending" else None
    cand.decided_at = datetime.now(UTC).replace(tzinfo=None) if body.decision != "pending" else None
    await db.commit()
    await db.refresh(cand)
    return ok(_out(cand))


class SimilarIn(BaseModel):
    """以图搜图 / 一句话搜 → 候选。t_s 和 text 二选一。"""
    task_id: int
    label_name: str
    cam: str = "cam1"
    t_s: float | None = None
    text: str | None = None
    scope: str = "project"     # project / task / all（所有项目）
    top_k: int = 60
    min_score: float = 0.0
    # 相邻命中隔多久以内算同一段（秒）。小了一次舔拆成十几条，大了两次不同的舔并成一条
    gap_s: float = 15.0
    # 标签项目里还没有：管理员可以顺手建（找相似的时候常常就是在攒一个新类别）
    create_label: bool = False
    # 去共同背景：每一帧减掉它自己那一路的平均向量。默认开
    center: bool = True
    # 姿态相似占多少（0~1）；不传用视觉服务默认。没姿态模型时自动只看画面
    pose_w: float | None = None
    # 只要"鼻子够到了这个部位"的帧（几何硬条件，不是相似度）。认不出的部位名不筛
    part: str | None = Field(None, max_length=40)
    # 只搜这几个「场地·机位」（gouchang2/cam1 这样的 key）。空 = 全搜。
    # 命中常常挤在某一个机位上（那个角度的画面互相最像），人想单看某一路时用它
    scopes: list[str] = Field(default_factory=list, max_length=50)
    # 只搜不写：先把命中摆出来看
    dry_run: bool = False
    # 「先看命中」里人手动去掉的帧：[[路径, 秒], …]。一眼看出不是同一个动作的挑出来扔掉，
    # 剩下的再写候选。去掉的帧不进合段，整段都被去掉的那一段不写
    drop: list[tuple[str, float]] = Field(default_factory=list, max_length=2000)
    # 「先看命中」里勾中的帧，连同这一帧标成哪个类别：[[路径, 秒, 类别名], …]。
    # 给了就**只写这些**，而且各按各的类别写——检索出来的常常混着别的动作
    pick: list[tuple[str, float, str]] = Field(default_factory=list, max_length=2000)


@router.post("/similar")
async def find_similar(body: SimilarIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """在工作台里看到一帧（比如舔尾巴），把项目里长得像的几秒全挑出来当候选。

    靠的是画面向量索引（项目页「建画面索引」先建好），不问大模型、不花钱。
    候选 reason=similar，标签是这里选的；跟已有同标签重叠的不重复写。
    """
    task = await _visible_task(db, body.task_id, user)
    if body.cam not in ("cam1", "cam2", "cam3"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "cam 只能是 cam1 / cam2 / cam3")
    if body.scope not in ("project", "task", "all"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "scope 只能是 project / task / all")
    if not (1 <= body.top_k <= 2000):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "top_k 要在 1~2000")
    label = (await db.execute(select(LabelDefinition.id).where(
        LabelDefinition.project_id == task.project_id, LabelDefinition.display_name == body.label_name,
        LabelDefinition.is_active.is_(True)).limit(1))).scalar_one_or_none()
    created_label = False
    if label is None and body.dry_run:
        pass    # 只看不写，标签有没有无所谓
    elif label is None:
        name = body.label_name.strip()
        if not body.create_label or user.role not in (UserRole.admin, UserRole.super_admin) or not name:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                f"项目里没有「{body.label_name}」标签（管理员可以在弹窗里勾「没有就新建」）")
        if len(name) > 50:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "标签名最长 50 字")
        # code 用名字本身：项目内唯一即可，跟标签管理页手工建的一样
        exists = (await db.execute(select(LabelDefinition.id).where(
            LabelDefinition.project_id == task.project_id, LabelDefinition.code == name).limit(1))).scalar_one_or_none()
        if exists is not None:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"项目里已有 code 为「{name}」的标签（可能被停用了），去标签管理里看看")
        db.add(LabelDefinition(project_id=task.project_id, code=name, display_name=name, sort_order=200, created_by=user.id))
        await db.commit()
        created_label = True
    # 逐帧标的那些类别必须项目里都有：写进去之后再发现某个类别不存在，候选就成了
    # 点不动的死行——确认时找不到标签，只能删掉重来
    if body.pick and not body.dry_run:
        want = {lab for _p, _t, lab in body.pick if lab and lab != body.label_name}
        if want:
            have = set((await db.execute(select(LabelDefinition.display_name).where(
                LabelDefinition.project_id == task.project_id,
                LabelDefinition.display_name.in_(want),
                LabelDefinition.is_active.is_(True)))).scalars())
            missing = sorted(want - have)
            if missing:
                raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                                    f"项目里没有这些标签：{'、'.join(missing)}（先去标签管理里加，或换成已有的类别）")
    params = vindex.SimilarParams(label_name=body.label_name, cam=body.cam, t_s=body.t_s, text=body.text,
                                  scope=body.scope, top_k=body.top_k, min_score=body.min_score,
                                  gap_s=max(0.0, min(120.0, body.gap_s)), center=body.center, dry_run=body.dry_run,
                                  pose_w=(max(0.0, min(1.0, body.pose_w)) if body.pose_w is not None else None),
                                  part=body.part, scopes=tuple(body.scopes[:50]),
                                  drop=tuple((p, float(t)) for p, t in body.drop),
                                  pick=tuple((p, float(t), lab) for p, t, lab in body.pick))
    try:
        r = await vindex.find_similar(db, task, params)
        r["created_label"] = created_label
        return ok(r)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    except vision_sam_client.SamUnavailable as e:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(e)) from e


class SimilarPreviewIn(BaseModel):
    task_id: int
    cam: str = "cam1"
    t_s: float


@router.post("/similar/preview")
async def similar_preview(body: SimilarPreviewIn, db: AsyncSession = Depends(get_db),
                          user: User = Depends(get_current_user)):
    """找相似之前看一眼样例：这一帧框到了哪几只狗、拿哪一块去搜。

    以图搜图是"先框狗、再拿框里那块算向量"，框错了（没框到、框到别的东西）搜出来
    全是错的；这里把框画给人看，不对就换一帧。
    """
    task = await _visible_task(db, body.task_id, user)
    if body.cam not in ("cam1", "cam2", "cam3"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "cam 只能是 cam1 / cam2 / cam3")
    sample = await db.get(Sample, task.sample_id)
    path = vindex.video_path_of(sample, body.cam) if sample else None
    if not path:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"这个任务的样本没有 {body.cam} 视频")
    # 隐私遮罩：检测 / 抠图都在遮罩版上做；返回的 path 还是原路径（缩略图接口自己再判断一次）
    from app.services import privacy_mask

    use = await privacy_mask.pick_video(db, user, path)
    try:
        r = await vision_sam_client.embed_preview(use, max(0.0, body.t_s))
        r["path"] = path        # 前端拿它再请求这一帧的抠图 / 姿态大图（缩略图接口按 path 取）
        return ok(r)
    except vision_sam_client.SamUnavailable as e:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(e)) from e


@router.post("/similar/thumb-token")
async def similar_thumb_token(task_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """<img> 带不了 Authorization 头：换一个短期 token 拼进缩略图地址里（跟视频流一个办法）。"""
    from app.core.media_token import issue_media_token, variant_for

    task = await _visible_task(db, task_id, user)
    return ok({"token": issue_media_token(task.id, variant_for(user))})


class ThumbTokensIn(BaseModel):
    task_ids: list[int] = Field(default_factory=list, max_length=500)


@router.post("/similar/thumb-tokens")
async def similar_thumb_tokens(body: ThumbTokensIn, db: AsyncSession = Depends(get_db),
                               user: User = Depends(get_current_user)):
    """一次换好几个任务的缩略图 token。

    「大模型看视频找动作」筛选那一屏里，一屏的段横跨几十上百个任务，一个一个换 token
    就是几十上百个请求——光是发请求就比取图还慢。看不到的任务直接不给，不报错。
    """
    from app.core.media_token import issue_media_token, variant_for

    out: dict[str, str] = {}
    v = variant_for(user)
    for tid in dict.fromkeys(body.task_ids):
        try:
            task = await _visible_task(db, tid, user)
        except HTTPException:
            continue
        out[str(task.id)] = issue_media_token(task.id, v)
    return ok({"tokens": out})


@router.get("/similar/thumb")
async def similar_thumb(task_id: int, path: str, t: float, token: str, crop: bool = True,
                        view: str | None = None, max_side: int | None = None, db: AsyncSession = Depends(get_db)):
    """命中那一帧的缩略图。view：mask 抠掉背景的那块（拿去比的就是它）/ raw 那块原图 /
    pose 那块画上关键点骨架 / box 整帧带检测框；不给按 crop（True=mask，False=box）。
    path 必须是库里登记的样本视频。"""
    if view is not None and view not in ("mask", "raw", "pose", "box"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "view 只能是 mask / raw / pose / box")
    from fastapi.responses import Response

    from app.core.media_token import media_token_variant

    variant = media_token_variant(task_id, token)
    if variant is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "缩略图 token 无效或过期")
    task = await db.get(Task, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    # 找相似可以跨项目：path 是库里任何一份样本登记的视频就行（不能是任意文件路径）
    known = (await db.execute(select(Sample.id).where(
        (Sample.video_cam1_path == path) | (Sample.video_cam2_path == path) | (Sample.video_cam3_path == path)
    ).limit(1))).scalar_one_or_none()
    if known is None:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "这个视频不是库里登记的样本视频")
    # 隐私遮罩：开了的项目里只从遮罩版取帧（超级管理员的 token 除外）
    from app.services import privacy_mask

    path = await privacy_mask.pick_video(db, None, path, exempt_user=(variant == "s"))
    try:
        # max_side：样例大图要看得清（900），命中那排缩略图用默认 320
        data = await vision_sam_client.embed_thumb(path, max(0.0, t), crop=crop, view=view,
                                                   max_side=max(64, min(1920, max_side)) if max_side else None)
    except vision_sam_client.SamUnavailable as e:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(e)) from e
    return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})

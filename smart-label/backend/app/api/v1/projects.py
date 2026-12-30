"""
项目管理。同一份数据在不同业务场景下要标的东西不一样，所以任务和标签都挂在
项目下，项目之间标签互不干扰。所有登录用户都能读（标注/审核页要按项目筛），
只有管理员能增删改。
"""

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user, require_role
from app.db.session import get_db
import json

from app.models.ai_candidate import AiCandidate, CandidateStatus
from app.models.audit_log import AuditLog
from app.models.label import LabelDefinition
from app.models.label_template import LabelTemplate, LabelTemplateItem
from app.models.project import Project
from app.models.sample import Sample
from app.models.task import Task, TaskStatus, TaskType
from app.models.user import User, UserRole
from app.schemas.envelope import ok
from app.services.ai_prelabel_service import get_progress as get_prelabel_progress
from app.services.ai_prelabel_service import list_run_history as list_prelabel_history
from app.services.ai_prelabel_service import cancel_project_prelabel, start_project_prelabel, start_project_prelabel_pipeline, summarize_project_models
from app.services import llm_provider_service, vision_sam_client
from app.services import vision_index_service as vindex
from app.services import vision_seek_service as vseek
from app.services.task_scope import visible_project_ids
from app.services.task_service import purge_task_children
from app.schemas.project import (
    ProjectAssignRequest,
    ProjectAssignResult,
    ProjectCreate,
    ProjectOut,
    ProjectPrelabelRequest,
    ProjectUpdate,
    ProjectVisionSeekRequest,
)

router = APIRouter(prefix="/projects", tags=["projects"])


@router.get("")
async def list_projects(db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """管理员看全部；标注员/审核员只看得到有自己任务的项目。"""
    query = select(Project)
    allowed = await visible_project_ids(db, user)
    if allowed is not None:
        if not allowed:
            return ok([])
        query = query.where(Project.id.in_(allowed))
    result = await db.execute(query.order_by(Project.created_at.desc()))
    return ok([ProjectOut.model_validate(p).model_dump() for p in result.scalars().all()])


@router.post("", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def create_project(
    body: ProjectCreate, db: AsyncSession = Depends(get_db), admin: User = Depends(get_current_user)
):
    exists = (await db.execute(select(Project).where(Project.name == body.name))).scalar_one_or_none()
    if exists is not None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "项目名已存在")
    project = Project(**body.model_dump(), created_by=admin.id)
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return ok(ProjectOut.model_validate(project).model_dump())


class AutoDailyProjectConfigIn(BaseModel):
    enabled: bool | None = None
    primary_mode: str | None = None
    aux_modes: list[str] | None = None
    template_id: int | None = None
    clear_template: bool = False
    assigned_to: int | None = None
    clear_assigned_to: bool = False
    earliest_hour: int | None = Field(None, ge=0, le=23)
    earliest_minute: int | None = Field(None, ge=0, le=59)
    quiet_minutes: int | None = Field(None, ge=0, le=60)
    require_all_sites: bool | None = None
    auto_supplement: bool | None = None
    auto_from_date: str | None = None


class AutoDailyProjectRunIn(BaseModel):
    dates: list[str] | None = None
    force_ignore_nas: bool = False
    trigger: str = "manual"


@router.get("/auto-daily", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def get_auto_daily_project_status(db: AsyncSession = Depends(get_db)):
    from app.services import auto_daily_project_service as adps
    return ok(await adps.get_dashboard_status(db))


@router.post("/auto-daily", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def update_auto_daily_project_config(
    body: AutoDailyProjectConfigIn,
    db: AsyncSession = Depends(get_db),
):
    import asyncio, re
    from app.services import auto_daily_project_service as adps

    patch: dict = {}
    if body.enabled is not None:
        patch["enabled"] = bool(body.enabled)
    if body.primary_mode is not None and body.primary_mode.strip():
        patch["primary_mode"] = body.primary_mode.strip()
    if body.aux_modes is not None:
        patch["aux_modes"] = [str(m).strip() for m in body.aux_modes if str(m).strip()]
    if body.clear_template:
        patch["template_id"] = None
    elif body.template_id is not None:
        patch["template_id"] = int(body.template_id)
    if body.clear_assigned_to:
        patch["assigned_to"] = None
    elif body.assigned_to is not None:
        patch["assigned_to"] = int(body.assigned_to)
    if body.earliest_hour is not None:
        patch["earliest_hour"] = int(body.earliest_hour)
    if body.earliest_minute is not None:
        patch["earliest_minute"] = int(body.earliest_minute)
    if body.quiet_minutes is not None:
        patch["quiet_minutes"] = int(body.quiet_minutes)
    if body.require_all_sites is not None:
        patch["require_all_sites"] = bool(body.require_all_sites)
    if body.auto_supplement is not None:
        patch["auto_supplement"] = bool(body.auto_supplement)
    if body.auto_from_date is not None:
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", body.auto_from_date.strip()):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "起始日期格式必须为 YYYY-MM-DD")
        patch["auto_from_date"] = body.auto_from_date.strip()

    if patch:
        await asyncio.to_thread(adps.save_config, patch)
    return ok(await adps.get_dashboard_status(db))


@router.post("/auto-daily/run", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def trigger_auto_daily_project_run(
    body: AutoDailyProjectRunIn,
    db: AsyncSession = Depends(get_db),
    admin: User = Depends(get_current_user),
):
    from app.services import auto_daily_project_service as adps

    res = await adps.run_for_dates(
        dates=body.dates,
        force_ignore_nas=bool(body.force_ignore_nas),
        trigger=(body.trigger if body.trigger in ("manual", "schedule") else "manual"),
        actor_user_id=admin.id,
    )
    dash = await adps.get_dashboard_status(db)
    return ok({**res, "dashboard": dash})


@router.patch("/{project_id}", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def update_project(project_id: int, body: ProjectUpdate, db: AsyncSession = Depends(get_db)):
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    for field, value in body.model_dump(exclude_unset=True).items():
        setattr(project, field, value)
    await db.commit()
    await db.refresh(project)
    return ok(ProjectOut.model_validate(project).model_dump())




class SyncPrelabelIn(BaseModel):
    overwrite_ai: bool = False



@router.get("/jobs-status")
async def projects_jobs_status(ids: str = "", db: AsyncSession = Depends(get_db)):
    """批量返回所有项目的预标注 / 视觉找动作 / 画面索引状态（把原来 108×3=324 个并发请求合并为 1 次）。"""
    import asyncio, json as _json
    from app.models.audit_log import AuditLog

    pids = [int(x) for x in ids.split(",") if x.strip().isdigit()]
    if not pids:
        return ok({"prelabel": {}, "seek": {}, "index": {}})

    seek_svc, embed_svc = await asyncio.gather(
        vision_sam_client.seek_status(),
        vision_sam_client.embed_status(),
        return_exceptions=True,
    )
    if isinstance(seek_svc, Exception):
        seek_svc = {"available": False}
    if isinstance(embed_svc, Exception):
        embed_svc = {"available": False}

    prelabel_out: dict[str, dict] = {}
    seek_out: dict[str, dict] = {}
    index_out: dict[str, dict] = {}
    idle_pids: list[int] = []

    for pid in pids:
        pp = get_prelabel_progress(pid).to_dict()
        prelabel_out[str(pid)] = pp
        if pp.get("status") == "idle":
            idle_pids.append(pid)

        sp = vseek.get_progress(pid).to_dict()
        sp["service"] = seek_svc
        seek_out[str(pid)] = sp

        ip = vindex.get_progress(pid).to_dict()
        ip["service"] = embed_svc
        index_out[str(pid)] = ip

    if idle_pids:
        rows = (
            await db.execute(
                select(AuditLog)
                .where(AuditLog.action == "project.ai_prelabel", AuditLog.target_id.in_(idle_pids))
                .order_by(AuditLog.id.desc())
            )
        ).scalars().all()
        seen: set[int] = set()
        for r in rows:
            tid = r.target_id
            if tid is None or tid in seen:
                continue
            seen.add(tid)
            try:
                last = _json.loads(r.detail or "{}")
            except ValueError:
                last = {}
            finished = r.created_at.timestamp() if r.created_at else None
            prelabel_out[str(tid)].update(
                status=("cancelled" if last.get("status") == "running" else last.get("status", "done")),
                total=last.get("total", 0),
                processed=last.get("total", 0),
                succeeded=last.get("succeeded", 0),
                skipped=last.get("skipped", 0),
                failed=last.get("failed", 0),
                elapsed_sec=last.get("elapsed_sec", 0.0),
                ai_wait_sec=last.get("ai_wait_sec", 0.0),
                batches_done=last.get("batches", 0),
                unmatched_labels=last.get("unmatched_labels", []),
                error_message=last.get("error_message"),
                failure_reasons=last.get("failure_reasons") or [],
                finished_at=finished,
            )

    models_map = await summarize_project_models(db, pids)
    for pid in pids:
        if pid in models_map:
            prelabel_out[str(pid)]["models"] = models_map[pid]

    return ok({"prelabel": prelabel_out, "seek": seek_out, "index": index_out})


@router.get("/stale-check", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def projects_stale_check(db: AsyncSession = Depends(get_db)):
    """自动检测哪些日期项目有新补传/新入库/变动数据，提示建议补跑或重跑 AI 辅助标注。"""
    import re
    from datetime import date as _date
    from sqlalchemy import text
    from app.services import collector_hub_service as hub

    date_re = re.compile(r"^\d{4}-\d{2}-\d{2}$")
    proj_rows = (
        await db.execute(text("SELECT id, name FROM projects WHERE is_active = 1 ORDER BY name DESC"))
    ).all()
    date_projs = [(int(pid), str(pname)) for pid, pname in proj_rows if date_re.match(str(pname or ""))]
    if not date_projs:
        return ok({"checked": 0, "stale_count": 0, "items": []})

    pids = [pid for pid, _ in date_projs]
    dates = [pname for _, pname in date_projs]

    # 1. Existing tasks per project & sample_ids already in each project
    task_rows = (
        await db.execute(
            text("SELECT project_id, id, sample_id, status, created_at FROM tasks WHERE project_id IN :pids"),
            {"pids": tuple(pids)},
        )
    ).all()
    proj_tasks: dict[int, list[tuple]] = {pid: [] for pid in pids}
    proj_sample_ids: dict[int, set[int]] = {pid: set() for pid in pids}
    for pid, tid, sid, st, cat in task_rows:
        proj_tasks[int(pid)].append((int(tid), int(sid), str(st), cat))
        proj_sample_ids[int(pid)].add(int(sid))

    # 2. All samples in DB on those session_dates
    samp_rows = (
        await db.execute(
            text("SELECT id, session_date FROM samples WHERE session_date IN :dts"),
            {"dts": tuple(dates)},
        )
    ).all()
    samples_by_date: dict[str, set[int]] = {}
    for sid, sdt in samp_rows:
        samples_by_date.setdefault(str(sdt), set()).add(int(sid))

    # 3. Latest AI prelabel audit log per project
    pre_rows = (
        await db.execute(
            text(
                "SELECT target_id, MAX(created_at) FROM audit_logs "
                "WHERE action = 'project.ai_prelabel' AND target_id IN :pids GROUP BY target_id"
            ),
            {"pids": tuple(pids)},
        )
    ).all()
    last_pre_by_pid = {int(pid): dt for pid, dt in pre_rows if dt is not None}

    # 4. Tasks that already have at least one annotation record (AI or human)
    rec_rows = (
        await db.execute(
            text(
                "SELECT DISTINCT t.id FROM tasks t "
                "JOIN annotation_records ar ON ar.task_id = t.id "
                "WHERE t.project_id IN :pids"
            ),
            {"pids": tuple(pids)},
        )
    ).all()
    has_ann_tids = {int(r[0]) for r in rec_rows}

    # 5. Collector sync status: detect dates that still have unsynced/missing files on collector PCs
    collector_pending_by_date: dict[str, list[dict]] = {}
    try:
        sync_st = hub.get_sync_status()
        for row in (sync_st.get("rows") or []):
            ddir = str(row.get("day_dir") or "")
            m = re.match(r"^(\d{4})[_-](\d{2})[_-](\d{2})", ddir)
            if not m:
                continue
            d_iso = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
            miss = int(row.get("nas_missing") or 0)
            if miss > 0:
                collector_pending_by_date.setdefault(d_iso, []).append({
                    "collector": str(row.get("collector_id") or ""),
                    "missing": miss,
                    "total": int(row.get("valid_files") or 0),
                })
    except Exception:
        pass

    items = []
    for pid, d_iso in date_projs:
        tlist = proj_tasks.get(pid, [])
        n_tasks = len(tlist)
        all_s = samples_by_date.get(d_iso, set())
        in_p = proj_sample_ids.get(pid, set())
        missing_in_proj = len(all_s - in_p)
        last_pre = last_pre_by_pid.get(pid)

        new_after_pre = 0
        if last_pre is not None:
            for tid, _sid, st, cat in tlist:
                if cat is not None and cat > last_pre and tid not in has_ann_tids and st in ("pending", "unclaimed", "in_progress"):
                    new_after_pre += 1

        # Also count untouched tasks without any annotation in projects that ALREADY ran AI prelabel
        unlabeled_in_prelabeled = 0
        if last_pre is not None:
            for tid, _sid, st, _cat in tlist:
                if tid not in has_ann_tids and st in ("pending", "unclaimed"):
                    unlabeled_in_prelabeled += 1

        new_unprelabeled = max(new_after_pre, unlabeled_in_prelabeled)
        cpend = collector_pending_by_date.get(d_iso, [])
        cpend_total = sum(x["missing"] for x in cpend)

        if missing_in_proj == 0 and new_unprelabeled == 0 and cpend_total == 0:
            continue

        reasons = []
        if cpend_total > 0:
            reasons.append(f"采集机尚有 {cpend_total} 个漏传文件未到 NAS")
        if missing_in_proj > 0:
            reasons.append(f"样本库新增 {missing_in_proj} 个样本尚未加入该项目")
        if new_unprelabeled > 0:
            reasons.append(f"项目内有 {new_unprelabeled} 个新增/未预标任务")

        items.append({
            "project_id": pid,
            "project_name": d_iso,
            "n_tasks": n_tasks,
            "missing_samples_count": missing_in_proj,
            "new_unprelabeled_tasks": new_unprelabeled,
            "collector_pending_files": cpend_total,
            "collector_pending_detail": cpend,
            "last_prelabel_at": last_pre.strftime("%Y-%m-%d %H:%M") if last_pre else None,
            "reasons": reasons,
        })

    return ok({
        "checked": len(date_projs),
        "stale_count": len(items),
        "items": items[:30],
    })


@router.post("/{project_id}/sync-and-prelabel", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def sync_and_prelabel_project(
    project_id: int,
    body: SyncPrelabelIn,
    db: AsyncSession = Depends(get_db),
    admin: User = Depends(get_current_user),
):
    """一键将同日期新入库的样本补建为该项目任务，并自动触发 AI 预标注（默认仅补跑新增/未标任务）。"""
    import re
    from sqlalchemy import text
    from app.models.task import Task, TaskStatus, TaskType

    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")

    added_tasks = 0
    if re.match(r"^\d{4}-\d{2}-\d{2}$", str(project.name or "")):
        d_iso = str(project.name)
        existing_sids = {
            int(r[0])
            for r in (
                await db.execute(text("SELECT sample_id FROM tasks WHERE project_id = :pid"), {"pid": project_id})
            ).all()
        }
        all_sids = [
            int(r[0])
            for r in (
                await db.execute(text("SELECT id FROM samples WHERE session_date = :d ORDER BY id"), {"d": d_iso})
            ).all()
        ]
        to_add = [sid for sid in all_sids if sid not in existing_sids]
        new_tasks: list[Task] = []
        for sid in to_add:
            t_obj = Task(project_id=project_id, sample_id=sid, task_type=TaskType.ai_assisted, status=TaskStatus.PENDING_ASSIGN, created_by=admin.id)
            db.add(t_obj)
            new_tasks.append(t_obj)
        if to_add:
            await db.commit()
            added_tasks = len(to_add)

    # 非全量重跑时，只针对「刚补入的任务 + 项目里尚未有任何草稿片段的待认领/标注中任务」按本项目已有的主+辅模型流水线全部跑齐
    target_ids: list[int] | None = None
    if not body.overwrite_ai:
        unprelabeled = (
            await db.execute(
                text("""
                    SELECT t.id FROM tasks t
                    LEFT JOIN annotation_records ar ON ar.task_id = t.id AND ar.round_no = t.round_no
                    LEFT JOIN annotation_label_items ali ON ali.annotation_record_id = ar.id
                    WHERE t.project_id = :pid
                      AND t.status IN ('PENDING_ASSIGN', 'IN_PROGRESS')
                    GROUP BY t.id
                    HAVING COUNT(ali.id) = 0
                """),
                {"pid": project_id},
            )
        ).fetchall()
        target_ids = [int(r[0]) for r in unprelabeled]

    models_info = (await summarize_project_models(db, [project_id])).get(project_id)
    pipeline_labels: list[str] = []
    if models_info and models_info.get("primary"):
        pri = models_info["primary"]
        aux_list = models_info.get("aux") or []
        steps: list[dict] = [{
            "task_ids": target_ids,
            "overwrite_ai": body.overwrite_ai,
            "mode": pri.get("mode"),
            "keep_human": False,
            "neg_only": False,
            "supplement_only": False,
        }]
        pipeline_labels.append(pri["label"])
        for a in aux_list:
            kind = a.get("kind") or "补漏"
            steps.append({
                "task_ids": target_ids,
                "overwrite_ai": False,
                "mode": a.get("mode"),
                "keep_human": kind == "疑似",
                "neg_only": kind == "负例",
                "supplement_only": kind not in ("疑似", "负例"),
            })
            pipeline_labels.append(a["label"])
        started = await start_project_prelabel_pipeline(project_id, steps)
    else:
        started = await start_project_prelabel(
            project_id,
            task_ids=target_ids,
            overwrite_ai=body.overwrite_ai,
        )
    return ok({"added_tasks": added_tasks, "started": started, "queued": not started, "models": pipeline_labels})


@router.post("/{project_id}/split-by-date", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def split_project_by_date(project_id: int, db: AsyncSession = Depends(get_db),
                                admin: User = Depends(get_current_user)):
    """把混了好多天数据的老项目按采集日期拆成一天一个项目。任务是搬过去的（标注、审核
    都跟着走），标签整套克隆；老项目搬空后保留、停用。见 project_split_service。"""
    from app.services import project_split_service as pss

    try:
        out = await pss.split_by_date(db, project_id, admin.id)
    except pss.SplitError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e
    await db.commit()
    return ok(out)


@router.post("/{project_id}/unsplit", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def unsplit_project(project_id: int, db: AsyncSession = Depends(get_db)):
    """撤销「按日期拆分」：拆出来的子项目整个删掉，老项目回到原样（第一版搬走的任务也搬回来）。"""
    from app.services import project_split_service as pss

    try:
        out = await pss.unsplit(db, project_id)
    except pss.SplitError as e:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(e)) from e
    await db.commit()
    return ok(out)


@router.post("/{project_id}/assign", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def assign_project(project_id: int, body: ProjectAssignRequest, db: AsyncSession = Depends(get_db),
                         admin: User = Depends(get_current_user)):
    """
    把整个项目的任务一次性指派给某人：一个项目往往就是一批要一起干的活儿，
    逐个任务点太麻烦。

    默认只改还没被认领的任务（PENDING_ASSIGN）——已经有人在标或已提交的
    不动，免得把别人做了一半的活儿抢走。确实要整体换人时传 include_claimed。
    已审核通过的任务任何情况下都不动，那是归档数据。
    """
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")

    if body.user_id is not None:
        target = await db.get(User, body.user_id)
        if target is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "用户不存在")
        if not target.is_active:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "该账号已停用，不能指派任务")

    movable = (
        [TaskStatus.PENDING_ASSIGN, TaskStatus.IN_PROGRESS, TaskStatus.SUBMITTED, TaskStatus.REJECTED]
        if body.include_claimed
        else [TaskStatus.PENDING_ASSIGN]
    )
    total = (
        await db.execute(select(func.count()).select_from(Task).where(Task.project_id == project_id))
    ).scalar_one()

    values: dict = {"assigned_to": body.user_id, "reclaimed_from": None, "reclaimed_at": None}
    if body.include_claimed:
        # 换人就得把旧的软锁一起清掉，否则新人认领不了（claim 要求 PENDING_ASSIGN）
        values.update({"status": TaskStatus.PENDING_ASSIGN, "locked_by": None, "lock_expires_at": None})

    result = await db.execute(
        update(Task).where(Task.project_id == project_id, Task.status.in_(movable)).values(**values)
    )
    assigned = result.rowcount or 0
    # 分配日志：人力管理页按它算"什么时候把这个项目分给了谁、几天做完"
    if body.user_id is not None and assigned:
        db.add(AuditLog(user_id=admin.id, action="task.assign", target_type="project", target_id=project_id,
                        detail=json.dumps({"assigned_to": body.user_id, "n": assigned}, ensure_ascii=False)))
    await db.commit()
    return ok(ProjectAssignResult(assigned=assigned, skipped=total - assigned).model_dump())


@router.post("/{project_id}/ai-prelabel", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def start_ai_prelabel(project_id: int, body: ProjectPrelabelRequest, db: AsyncSession = Depends(get_db)):
    """
    给项目下的任务批量做 AI 预标注（后台跑，用 GET .../ai-prelabel/status 轮询进度）。
    一个个认领再进去点"AI预标注"太慢，这里一次把整个项目还没人动过的任务都跑掉。
    只碰待认领/标注中且没有人工痕迹的任务；overwrite_ai=true 时连已经有 AI 片段
    （但没人改过/确认过）的也重新跑一遍，比如换了模型想刷新。
    """
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    started = await start_project_prelabel(
        project_id, task_ids=body.task_ids, overwrite_ai=body.overwrite_ai, mode=body.mode,
        keep_human=body.keep_human, neg_only=body.neg_only, supplement_only=body.supplement_only,
    )
    return ok({"started": started, "queued": not started})


@router.post("/{project_id}/vision-seek", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def start_vision_seek(project_id: int, body: ProjectVisionSeekRequest, db: AsyncSession = Depends(get_db)):
    """用大模型看视频找动作（后台跑，GET .../vision-seek/status 轮询）。

    vision_service 先在本地筛出"有狗且在动"的几秒窗，再抽帧问视觉大模型（API），
    像的写成候选（reason=vision），工作台「疑似片段」里确认。dry_run 只筛不问，
    先看会送多少段再决定花不花这个钱。
    """
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    # all = 这份样本能对上 IMU 的那几路全跑（狗场的公共区会被排掉：那一路六只狗
    # 同框，找到的对不上这条 IMU）
    if body.cam not in ("cam1", "cam2", "cam3", "all"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "cam 只能是 cam1 / cam2 / cam3 / all")
    if not (1 <= body.max_clips <= 2000):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "max_clips 要在 1~2000 之间")
    if body.provider:
        # 选了哪家就用哪家配的 key；配错在这里就报，别等后台跑起来才发现
        try:
            await llm_provider_service.resolve(db, body.provider, body.model)
        except ValueError as e:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
        st = await vision_sam_client.seek_status()
        if not st.get("providers") and not body.dry_run:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE,
                                st.get("error") or "视觉服务连不上或版本太旧（不支持选模型），先 git pull 重启它")
    else:
        st = await vision_sam_client.seek_status()
        if not st.get("available") and not body.dry_run:
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, st.get("error") or "大模型看视频找动作不可用")
    params = vseek.SeekParams(labels=body.labels, part_depth=body.part_depth, cam=body.cam,
                              scopes=tuple(body.scopes[:100]),
                              max_clips=body.max_clips, min_conf=body.min_conf, dry_run=body.dry_run,
                              provider=body.provider, model=body.model, review=body.review)
    started = await vseek.start(project_id, body.task_ids, params)
    if not started:
        raise HTTPException(status.HTTP_409_CONFLICT, "这个项目正在找，等它跑完")
    return ok({"started": True})


@router.get("/{project_id}/vision-seek/status")
async def vision_seek_status(project_id: int):
    d = vseek.get_progress(project_id).to_dict()
    d["service"] = await vision_sam_client.seek_status()
    return ok(d)


@router.get("/{project_id}/vision-seek/found")
async def vision_seek_found(project_id: int, limit: int = 2000):
    """review 模式跑完之后，待人筛的那些段。状态接口只报个数，列表走这儿取一次。"""
    p = vseek.get_progress(project_id)
    return ok({"found": p.found[: max(1, min(limit, 5000))], "total": len(p.found), "review": p.review})


class SeekPickIn(BaseModel):
    """人筛完，勾中的那些段。类别是这一屏上现场改过的，以这里带的为准。"""
    picks: list[dict] = Field(default_factory=list, max_length=5000)


@router.post("/{project_id}/vision-seek/write", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def write_vision_seek(project_id: int, body: SeekPickIn, db: AsyncSession = Depends(get_db)):
    """把人勾中的段写成候选。**只加不删**——这是人一条条挑出来的，谁也没说要动别的。"""
    from app.services.vision_seek_service import VisionCandidate, add_vision_candidates

    prog = vseek.get_progress(project_id)
    by_task: dict[int, list[VisionCandidate]] = {}
    for p_ in body.picks:
        try:
            tid = int(p_["task_id"])
            s_ms, e_ms = int(p_["start_ms"]), int(p_["end_ms"])
            name = str(p_["label_name"]).strip()
        except (KeyError, TypeError, ValueError):
            continue
        if not name or e_ms <= s_ms:
            continue
        by_task.setdefault(tid, []).append(VisionCandidate(
            label_name=name, start_time_ms=s_ms, end_time_ms=e_ms,
            confidence=p_.get("confidence"), spec=None, reason="vision",
            model=prog.llm, evidence=p_.get("evidence")))
    written = 0
    for tid, cands in by_task.items():
        task = await db.get(Task, tid)
        if task is None or task.project_id != project_id:
            continue        # 不是这个项目的：跳过，别让一个乱传的 id 写到别处去
        # 这个项目里没有的类别不写：写进去确认时找不到标签，成了点不动的死行
        names = set((await db.execute(select(LabelDefinition.display_name).where(
            LabelDefinition.project_id == project_id, LabelDefinition.is_active.is_(True)))).scalars())
        cands = [c for c in cands if c.label_name in names]
        written += await add_vision_candidates(db, task, cands, model=prog.llm)
    await db.commit()
    # 写过的从待筛列表里去掉：再点开这一屏时，剩的才是还没处理的
    done = {(int(p_["task_id"]), int(p_["start_ms"])) for p_ in body.picks
            if p_.get("task_id") is not None and p_.get("start_ms") is not None}
    prog.found = [f for f in prog.found if (f["task_id"], f["start_ms"]) not in done]
    return ok({"written": written, "left": len(prog.found)})


@router.post("/{project_id}/vision-seek/cancel", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def cancel_vision_seek(project_id: int):
    """停：正在问的那个视频会跑完，之后的不再发。"""
    return ok({"stopped": vseek.cancel(project_id)})


@router.post("/{project_id}/vision-seek/pause", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def pause_vision_seek(project_id: int):
    """暂停：正在问的那个视频问完就停，后面的不开始；「继续」接着跑。

    这一步是花钱的（每段问一次大模型），能随时按住比建索引那边更要紧——
    看到前几条结果不对就该停下来改问法，而不是把钱花完再说。
    """
    return ok({"paused": vseek.pause(project_id), **vseek.get_progress(project_id).to_dict()})


@router.post("/{project_id}/vision-seek/resume", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def resume_vision_seek(project_id: int):
    return ok({"resumed": vseek.resume(project_id), **vseek.get_progress(project_id).to_dict()})


class VisionIndexIn(BaseModel):
    task_ids: list[int] | None = None
    # 档位：fine = 每秒一帧（慢、全）/ fast = 只解关键帧（快、稀）。
    # 快档这批素材约 12 秒一帧，**短动作会整个漏掉**，只适合"找到第一张样例"和粗筛。
    # 精档是快档的超集：已经有精档的路再要快档会原样返回，不会被降级
    mode: str = Field("fine", pattern="^(fine|fast)$")
    # all = 样本有几路建几路。cam1/2/3 是**样本里的槽位**（该狗自己房间的机位 / 公共区机位），
    # 不是现场的 1~7 号摄像头编号
    cam: str = "all"
    force: bool = False


class ProjectSearchIn(BaseModel):
    """项目级「一句话找画面」：不挑任务、不要样例帧，直接一句英文搜整个项目。"""
    text: str = Field(min_length=1, max_length=300)
    top_k: int = 60
    min_score: float = 0.0
    gap_s: float = 15.0
    center: bool = True
    pose_w: float | None = None
    part: str | None = Field(None, max_length=40)
    # 只搜这几个「场地·机位」（gouchang2/cam1 这样的 key）。空 = 全搜
    scopes: list[str] = Field(default_factory=list)


@router.post("/{project_id}/similar-search")
async def project_similar_search(project_id: int, body: ProjectSearchIn,
                                 db: AsyncSession = Depends(get_db),
                                 user: User = Depends(get_current_user)):
    """一句话在整个项目里找画面。**只搜不写**——写哪几张由人在结果里勾。

    为什么要项目级这个入口：想找「一张狗咬尾巴的图」的时候，人手上还没有任何
    样例，本来也不该先随便挑个任务、打开工作台、再去里面找这个功能。
    """
    # 参数顺序是 (db, user)；而且管理员那一档返回的是 None（= 不受限），
    # 不是"一个空集合"——两件事都写错过一次，直接 500
    allowed = await visible_project_ids(db, user)
    if allowed is not None and project_id not in allowed:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在或无权访问")
    params = vindex.SimilarParams(
        label_name="", text=body.text.strip(), scope="project",
        top_k=max(1, min(500, body.top_k)), min_score=body.min_score,
        gap_s=max(0.0, min(120.0, body.gap_s)), center=body.center,
        pose_w=(max(0.0, min(1.0, body.pose_w)) if body.pose_w is not None else None),
        part=body.part, scopes=tuple(body.scopes[:50]), dry_run=True)
    try:
        r = await vindex.find_similar(db, None, params, project_id=project_id)
    except ValueError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    except vision_sam_client.SamUnavailable as e:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(e)) from e
    return ok({"hits": r["hit_list"], "searched": r["searched"], "missing": r["missing"],
               "centered": r["centered"], "pose_used": r["pose_used"],
               # 有几路索引是旧版（没有"没抠背景"那一列），这次没搜它们
               "old_index": r.get("old_index", 0), "text_space": r.get("text_space"),
               # 这个项目里有哪些「场地·机位」可挑、各几路，以及这次挑了哪几个
               "scopes": r.get("scopes", []), "scope_used": r.get("scope_used", []),
               "coarse": r.get("coarse", 0)})


class ProjectSearchWriteIn(BaseModel):
    """人在结果里勾中的帧：[[任务号, 路径, 秒, 类别名], …]。类别各按各的。"""
    picks: list[tuple[int, str, float, str]] = Field(default_factory=list, max_length=2000)
    gap_s: float = 15.0


@router.post("/{project_id}/similar-write", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def project_similar_write(project_id: int, body: ProjectSearchWriteIn,
                                db: AsyncSession = Depends(get_db)):
    """把勾中的帧合成段写成候选。按（任务, 类别）分组合段，跟工作台那边同一套规则。"""
    names = set((await db.execute(select(LabelDefinition.display_name).where(
        LabelDefinition.project_id == project_id, LabelDefinition.is_active.is_(True)))).scalars())
    missing = sorted({lab for _t, _p, _s, lab in body.picks if lab not in names})
    if missing:
        # 写进去确认时找不到标签，那条候选就成了点不动的死行——宁可整批不写并说清楚
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            f"项目里没有这些标签：{'、'.join(missing)}（先去标签管理里加）")
    by_task: dict[int, list[dict]] = {}
    for tid, path, t, lab in body.picks:
        by_task.setdefault(int(tid), []).append({"path": path, "t": float(t), "score": 0.0, "label": lab})
    written = 0
    segments = 0
    per_task: list[dict] = []
    blocked: list[dict] = []
    gap = max(0.0, min(120.0, body.gap_s))
    for tid, hits in by_task.items():
        task = await db.get(Task, tid)
        if task is None or task.project_id != project_id:
            continue        # 不是这个项目的：跳过，别让一个乱传的 id 写到别处去
        segs = vindex.group_hits(hits, gap)
        segments += len(segs)
        # 这个入口只有「一句话找画面」在用：来源记成 text，以后想把某一次试错的
        # 结果整批删掉才不用连坐到「用这一张去扩」写的那些
        n = await vindex.add_similar_candidates(db, task, "", segs, blocked=blocked,
                                                model_tag=vindex.MODEL_TEXT)
        written += n
        if n:
            per_task.append({"task_id": tid, "n": n})
    await db.commit()
    # **写到哪几个任务去了**：只说"写了 N 条"等于没说——候选散在别的任务里，
    # 人根本不知道去哪找。带上任务号，界面才能给出链接
    per_task.sort(key=lambda x: -x["n"])
    # 合出来几段、真写了几条：差额就是"跟已有候选重叠、没重复写"的那些。
    # 不报这个差额的话，人看到「写了 0 条」只会以为是坏了——其实是早就写过了
    # 被挡下来的那几段，挡路的候选是哪一条：任务、时间、状态。
    # 「已经写过了」而人在任务里找不到，十有八九是那条候选已经确认/排除了
    # （片段可以被删掉，候选不会跟着走）。把它指出来，人才知道该去撤回哪一条
    return ok({"written": written, "segments": segments,
               "skipped_existing": max(0, segments - written), "tasks": per_task,
               "blocked": blocked[:20]})


# 候选来源怎么认：reason=similar 的再按 model 前缀分「一句话」和「以图」。
# 旧数据 model 就是光秃秃的 "siglip"（那时两个入口还没分开），归到 similar_old，
# **不混进任何一档**——把分不清来源的老数据算到某一档里，人按那一档删就会误删
_CAND_SOURCES: dict[str, tuple[str, str | None]] = {
    "text": ("similar", vindex.MODEL_TEXT),
    "image": ("similar", vindex.MODEL_IMAGE),
    "similar_old": ("similar", vindex.MODEL_TAG),
    # 以前负例挖掘模型写成候选的进食 / 饮水 / 嗅闻（现在这些直接写成 AI 片段，不会再有新的）。实测不准的话整批删掉，
    # 不用删项目、也不会碰规则候选（姿态像舔 / 节律像饮水那些）和人工片段
    "model_neg": ("model_neg", None),
    # 抽查（reason=spot）：拿新模型报了、人工没标的片段让人对着视频判，统计新模型多报的是真抓挠还是误报。
    # 单独一个来源，判完要删也不会碰负例挖掘的
    "spot": ("spot", None),
    # 专项·活动里疑似抓挠（reason=act_scr）：训练数据里标「活动」、模型很有把握判成抓挠的片段，
    # 人对着视频判是漏标的抓挠还是别的动作。单独一个来源，整批删也不会碰别的
    "act_scr": ("act_scr", None),
    # 补标（reason=unl_fill）：模型在没人标的时间里报的抓挠，抽查约 3/4 是漏标的，让人补标。确认了写进任务标注
    "unl_fill": ("unl_fill", "未标负例新模型·未标时间补标"),
}


def _source_where(source: str):
    reason, model = _CAND_SOURCES[source]
    return [AiCandidate.reason == reason, AiCandidate.model == model]


@router.get("/{project_id}/label-template")
async def project_label_template(project_id: int, db: AsyncSession = Depends(get_db),
                                 user: User = Depends(get_current_user)):
    """这个项目的标签是从哪个模板来的、还有多少条跟着它。

    「标签模板」那一栏是个**套用动作**，不是项目上存着的字段，所以问「现在用的是
    哪个模板」原本无从回答——人打开编辑框，看到的是一个空下拉，只能猜。

    但每条标签都记着来源条目（label_definitions.template_item_id），顺着它就能
    数出来。注意两件事，都要如实说，不能含糊成一句「用的是 X」：

      - 项目自己改过颜色的标签会把 template_item_id 置空（断开跟随），
        所以「跟着模板的」比「当初套进来的」少是正常的
      - 一个项目可以套过好几个模板，所以这里给的是一张表，不是一个名字
    """
    allowed = await visible_project_ids(db, user)
    if allowed is not None and project_id not in allowed:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在或无权访问")
    total = (await db.execute(
        select(func.count()).select_from(LabelDefinition)
        .where(LabelDefinition.project_id == project_id)
    )).scalar_one()
    rows = (await db.execute(
        select(LabelTemplate.id, LabelTemplate.name, func.count(LabelDefinition.id))
        .join(LabelTemplateItem, LabelTemplateItem.template_id == LabelTemplate.id)
        .join(LabelDefinition, LabelDefinition.template_item_id == LabelTemplateItem.id)
        .where(LabelDefinition.project_id == project_id)
        .group_by(LabelTemplate.id, LabelTemplate.name)
        .order_by(func.count(LabelDefinition.id).desc())
    )).all()
    linked = sum(int(n) for _i, _nm, n in rows)
    return ok({
        "total": int(total),
        "templates": [{"id": int(i), "name": nm, "labels": int(n)} for i, nm, n in rows],
        # 不跟任何模板的：手动加的，或者套进来之后自己改过颜色断开了跟随
        "unlinked": max(0, int(total) - linked),
    })


@router.get("/{project_id}/cam-slots")
async def project_cam_slots(project_id: int, db: AsyncSession = Depends(get_db),
                            user: User = Depends(get_current_user)):
    """项目里 cam1/cam2/cam3 这三个**槽位**各自装的到底是什么。

    界面上那个「看哪一路 cam1/cam2/cam3」一直被当成机位号读，其实不是：导入时
    （sample_import_service.cams_for_imu）是把这只狗该看的几路**按机位号从小到大
    塞进三个槽位**的。于是

        狗场   槽位1 = 这只狗自己单间那路（机位号可能是 cam1~cam6）
               槽位2 = 天花板公共区（cam7，六间同框）
        影棚   槽位1/2/3 = 机位 cam1/2/3，三路全公共

    同一个下拉在两个场地含义完全不同。选错的代价不是"换个角度"，是**在公共区
    找到的狗对不上这条 IMU**，写出来的候选全是错的。所以这里按真实路径数一遍，
    让界面照实写：这个槽位实际是哪些机位、其中多少路是自己单间、多少路是公共区。

    数出来的东西以**文件名和布局表**为准，不猜——布局表（site_layout）是人照着
    采集端配置抄的，跟现场对不上时这一屏会直接露出来（比如某个槽位混着两种）。
    """
    allowed = await visible_project_ids(db, user)
    if allowed is not None and project_id not in allowed:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在或无权访问")
    rows = (await db.execute(
        select(Sample).join(Task, Task.sample_id == Sample.id)
        .where(Task.project_id == project_id).distinct()
    )).scalars().all()
    out = []
    for slot in ("cam1", "cam2", "cam3"):
        cams: dict[str, int] = {}
        own = public = 0
        n = 0
        for s_ in rows:
            path = vseek.video_path_of(s_, slot)
            if not path:
                continue
            n += 1
            _key, label = vindex.scope_of(path, vindex.day_dir_of(s_))
            cams[label] = cams.get(label, 0) + 1
            if vindex.site_layout.classify(path, s_.sample_code, vindex.day_dir_of(s_),
                                           real_cam=(s_.video_cams or {}).get(slot)) == "public":
                public += 1
            else:
                own += 1
        out.append({"slot": slot, "videos": n, "own": own, "public": public,
                    # 条数多的机位排前面：界面只显示前两个，够说明这个槽位是什么
                    "cams": [{"label": k, "videos": v}
                             for k, v in sorted(cams.items(), key=lambda kv: -kv[1])]})
    # 扁平的「场地·机位」清单：界面按这个给人选。
    # **槽位不该出现在人眼前**——它是导入时的装箱顺序（影棚和狗场恰好都被塞进
    # 第 1 个槽位），跟现场没有对应关系；人脑子里的单位是"影棚"、"狗场2 的 cam4"
    flat: dict[str, dict] = {}
    for s_ in rows:
        for slot in ("cam1", "cam2", "cam3"):
            path = vseek.video_path_of(s_, slot)
            if not path:
                continue
            key, label = vindex.scope_of(path, vindex.day_dir_of(s_))
            e = flat.setdefault(key, {"key": key, "label": label, "videos": 0, "public": 0})
            e["videos"] += 1
            if vindex.site_layout.classify(path, s_.sample_code, vindex.day_dir_of(s_),
                                           real_cam=(s_.video_cams or {}).get(slot)) == "public":
                e["public"] += 1
    return ok({"slots": out, "samples": len(rows),
               "scopes": sorted(flat.values(), key=lambda x: x["key"])})


@router.get("/{project_id}/candidate-sources",
            dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def project_candidate_sources(project_id: int, db: AsyncSession = Depends(get_db)):
    """项目里画面来源的候选各有多少条、其中多少还没判过。

    为什么要有这一屏：一句话找画面 / 用这一张去扩 都是试出来的，试错的那几轮
    会在几百个任务里留下候选。没法按来源看、按来源删的话，人唯一的退路是
    **删掉整个项目重建**——那会连人工标的片段一起没了。
    """
    rows = (await db.execute(
        select(AiCandidate.reason, AiCandidate.model, AiCandidate.status, func.count())
        .join(Task, Task.id == AiCandidate.task_id)
        .where(Task.project_id == project_id)
        .group_by(AiCandidate.reason, AiCandidate.model, AiCandidate.status)
    )).all()
    out: dict[str, dict] = {k: {"total": 0, "pending": 0} for k in _CAND_SOURCES}
    other = {"total": 0, "pending": 0}
    for reason, model, st, n in rows:
        key = next((k for k, (r, m) in _CAND_SOURCES.items() if r == reason and m == model), None)
        bucket = out[key] if key else other
        bucket["total"] += n
        if st == CandidateStatus.pending:
            bucket["pending"] += n
    # other = AI 预标注 / 频谱 / 大模型看视频 那些，这个接口不碰，只报个数
    return ok({"sources": out, "other": other})


class CandidatePurgeIn(BaseModel):
    source: str = Field(description="text（一句话找画面）/ image（用这一张去扩）/ similar_old（分不清来源的旧数据）"
                                    " / model_neg（以前负例挖掘模型写成候选的进食 / 饮水 / 嗅闻）")
    # 默认只删还没判过的：已确认/已排除/待定是人的判断，删掉就白判了。
    # 真要推倒重来（「这一批全是试错的」）才开这个
    include_decided: bool = False


@router.post("/{project_id}/candidates/purge",
             dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def purge_project_candidates(project_id: int, body: CandidatePurgeIn,
                                   db: AsyncSession = Depends(get_db)):
    """按来源整批删掉项目里的画面候选。返回删了几条。

    **已确认的候选删掉不会动它确认出来的片段**——片段是人工成果，归人工管。
    反过来也一样（删片段不会带走候选），那一头在工作台里有提示。
    """
    if body.source not in _CAND_SOURCES:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            f"来源只能是 {'、'.join(_CAND_SOURCES)}")
    if await db.get(Project, project_id) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    task_ids = select(Task.id).where(Task.project_id == project_id)
    conds = [AiCandidate.task_id.in_(task_ids), *_source_where(body.source)]
    if not body.include_decided:
        conds.append(AiCandidate.status == CandidateStatus.pending)
    n = (await db.execute(select(func.count()).select_from(AiCandidate).where(*conds))).scalar_one()
    await db.execute(delete(AiCandidate).where(*conds))
    await db.commit()
    return ok({"deleted": int(n)})


@router.post("/{project_id}/vision-index", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def start_vision_index(project_id: int, body: VisionIndexIn, db: AsyncSession = Depends(get_db)):
    """给项目里的视频建画面向量索引（后台）。建好之后工作台里能「找相似」，免费、瞬间。"""
    if await db.get(Project, project_id) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    if body.cam not in ("all", "cam1", "cam2", "cam3"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "cam 只能是 all / cam1 / cam2 / cam3")
    st = await vision_sam_client.embed_status()
    if not st.get("available"):
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, st.get("error") or "画面向量模型不可用")
    if not await vindex.start(project_id, body.task_ids, body.cam, body.force, body.mode):
        raise HTTPException(status.HTTP_409_CONFLICT, "这个项目正在建索引，等它跑完")
    return ok({"started": True})


@router.get("/{project_id}/vision-index/status")
async def vision_index_status(project_id: int):
    d = vindex.get_progress(project_id).to_dict()
    d["service"] = await vision_sam_client.embed_status()
    return ok(d)


@router.post("/{project_id}/vision-index/cancel", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def cancel_vision_index(project_id: int):
    """停止：立刻，正在建的那几路也掐掉；建好的保留。"""
    return ok({"stopped": vindex.cancel(project_id)})


@router.post("/{project_id}/vision-index/pause", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def pause_vision_index(project_id: int):
    """暂停：正在建的那几路建完就停，后面的不开始；「继续」接着建。"""
    return ok({"paused": vindex.pause(project_id), **vindex.get_progress(project_id).to_dict()})


@router.post("/{project_id}/vision-index/resume", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def resume_vision_index(project_id: int):
    return ok({"resumed": vindex.resume(project_id), **vindex.get_progress(project_id).to_dict()})


@router.get("/{project_id}/ai-prelabel/status")
async def ai_prelabel_status(project_id: int, db: AsyncSession = Depends(get_db)):
    """
    进度在内存里，服务重启（git pull && bash up.sh）就没了；没有在跑的时候
    退回到 audit_logs 里最近一次的记录，项目行里"上次 AI 预标注 N 个，总耗时 x:xx"
    重启后也还在。
    """
    progress = get_prelabel_progress(project_id).to_dict()
    if progress["status"] == "idle":
        history = await list_prelabel_history(db, project_id, limit=1)
        if history:
            last = history[0]
            finished = datetime.fromisoformat(last["finished_at"]).timestamp() if last.get("finished_at") else None
            progress.update(
                status=("cancelled" if last.get("status") == "running" else last.get("status", "done")),
                total=last.get("total", 0),
                processed=last.get("total", 0),
                succeeded=last.get("succeeded", 0),
                skipped=last.get("skipped", 0),
                failed=last.get("failed", 0),
                elapsed_sec=last.get("elapsed_sec", 0.0),
                ai_wait_sec=last.get("ai_wait_sec", 0.0),
                batches_done=last.get("batches", 0),
                unmatched_labels=last.get("unmatched_labels", []),
                error_message=last.get("error_message"),
                failure_reasons=last.get("failure_reasons") or [],
                finished_at=finished,
            )
    models_map = await summarize_project_models(db, [project_id])
    if project_id in models_map:
        progress["models"] = models_map[project_id]
    return ok(progress)


@router.post("/{project_id}/ai-prelabel/cancel", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def ai_prelabel_cancel(project_id: int):
    """
    停掉正在跑的批量预标注。

    已经发给 AI 服务的那一批停不下来（那边进程池正在算，中途撤回只会留下一半
    写进草稿一半没写的烂摊子），所以是「这一批跑完就停」——几十秒内会停。
    已经写好的草稿保留，剩下没跑的任务下次再跑。
    """
    stopped = cancel_project_prelabel(project_id)
    return ok({"stopped": stopped}, msg="正在停止，当前这一批跑完就停" if stopped else "这个项目没有在跑的预标注")


@router.get("/{project_id}/ai-prelabel/history")
async def ai_prelabel_history(project_id: int, db: AsyncSession = Depends(get_db)):
    """最近几次批量预标注的耗时/数量记录（存在 audit_logs 里，重启不丢）。"""
    return ok(await list_prelabel_history(db, project_id))


@router.delete("/{project_id}", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def delete_project(project_id: int, db: AsyncSession = Depends(get_db)):
    """
    删项目会把它下面的任务、标注结果、候选、审核记录、标签一起删掉，不可恢复。
    外键都指向上一层，不能直接删项目：任务下面那几张表由 purge_task_children
    统一按顺序清（跟删任务共用一份，免得再出现"一边加了新表另一边漏掉"），
    这里只管任务本身、标签定义、项目。
    """
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    # 放到后台一小批一小批删（见 project_delete）：原来一个大事务锁着表，删几个项目整个平台卡死
    from app.services import project_delete

    st = await project_delete.enqueue(project_id, project.name)
    return ok(st, msg="已在后台删除，项目先停用了；几个项目会排队一个一个删")


@router.get("/delete-progress")
async def delete_progress(user: User = Depends(get_current_user)):
    """后台删除的进度（排队 / 删到第几个任务 / 删完 / 失败）"""
    from app.services import project_delete

    return ok(list(project_delete.progress().values()))


# ── 隐私遮罩（只有超级管理员）────────────────────────────────────────────
#
# 一键遮罩：把项目里所有样本的视频交给 vision_service 生成「狗框以外全黑」的版本。
# 开关：开了之后除超级管理员外的人只拿得到遮罩版（services/privacy_mask.py 一道关）。
# 处理一次就够，之后开开关关都不用重做；原视频变了（重新导入）才需要再处理。

def _feature_on():
    from app.core.config import settings

    if not settings.privacy_mask_feature:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "隐私遮罩功能已下架")


_SUPER = [Depends(require_role(UserRole.super_admin)), Depends(_feature_on)]


async def _project_video_paths(db: AsyncSession, project_id: int, task_ids: list[int] | None = None) -> list[str]:
    from app.services import privacy_mask

    q = select(Sample).join(Task, Task.sample_id == Sample.id).where(Task.project_id == project_id)
    if task_ids:
        q = q.where(Task.id.in_(task_ids))
    rows = (await db.execute(q.distinct())).scalars().all()
    out: list[str] = []
    for s in rows:
        out.extend(privacy_mask.sample_video_paths(s))
    return list(dict.fromkeys(out))


async def _mask_counts(paths: list[str]) -> dict:
    """各状态多少个。vision_service 连不上时，退回只看 NAS 上的 .json（只分得出好没好）"""
    from app.services import privacy_mask

    counts = {"total": len(paths), "done": 0, "queued": 0, "running": 0, "failed": 0, "none": 0}
    running: list[dict] = []
    failed: list[dict] = []
    states: dict[str, dict] = {}
    service_error = None
    try:
        for i in range(0, len(paths), 1000):
            states.update(await vision_sam_client.privacy_mask_state(paths[i:i + 1000]))
    except vision_sam_client.SamUnavailable as e:
        service_error = str(e)
        states = {}
    for p in paths:
        st = states.get(p) or {"state": "done" if privacy_mask.masked_ready(p) else "none"}
        k = st.get("state", "none")
        # 视觉服务说好了，平台这边也得读得到（同一个 NAS 挂载）才算数
        if k == "done" and not privacy_mask.masked_ready(p):
            k = "none"
        counts[k if k in counts else "none"] += 1
        if k == "running":
            running.append({"path": p, "stage": st.get("stage"), "progress": st.get("progress")})
        elif k == "failed" and len(failed) < 20:
            failed.append({"path": p, "error": st.get("error")})
    return {**counts, "running_items": running, "failed_items": failed, "service_error": service_error}


@router.get("/{project_id}/privacy-mask", dependencies=_SUPER)
async def privacy_mask_status(project_id: int, trial_task_id: int | None = None, db: AsyncSession = Depends(get_db)):
    """trial_task_id：「先试这个任务」那一个任务的进度另外给一份"""
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    paths = await _project_video_paths(db, project_id)
    avail = await vision_sam_client.privacy_mask_available()
    trial = None
    if trial_task_id:
        tp = await _project_video_paths(db, project_id, [trial_task_id])
        trial = {"task_id": trial_task_id, **(await _mask_counts(tp))} if tp else None
    return ok({"enabled": bool(project.privacy_mask), "available": avail.get("available", False),
               "error": avail.get("error"), "workers": avail.get("workers"), "paused": bool(avail.get("paused")),
               "trial": trial,
               **(await _mask_counts(paths))})


class PrivacyMaskRunIn(BaseModel):
    force: bool = False           # 已经做好的也重做（改了参数时用）
    # 先试水：只做这几个任务的视频，而且插到队列最前面（做完开着「我也看遮罩版」去看效果）
    task_ids: list[int] | None = Field(None, max_length=50)
    pad: float = Field(0.3, ge=0.0, le=2.0)
    hold_s: float = Field(3.0, ge=0.0, le=60.0)
    shape: str = Field("seg", pattern="^(seg|box)$")    # seg 贴着狗的轮廓（实例分割）/ box 方框


@router.post("/{project_id}/privacy-mask/run", dependencies=_SUPER)
async def privacy_mask_run(project_id: int, body: PrivacyMaskRunIn, db: AsyncSession = Depends(get_db),
                           user: User = Depends(get_current_user)):
    """一键遮罩：项目里所有视频排进 vision_service 的队列（已经做好的跳过）。"""
    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    paths = await _project_video_paths(db, project_id, body.task_ids)
    if not paths:
        raise HTTPException(status.HTTP_400_BAD_REQUEST,
                            "这个项目里没有这个任务（任务 ID 对吗？）" if body.task_ids else "这个项目里没有视频")
    queued = skipped = 0
    try:
        for i in range(0, len(paths), 1000):
            r = await vision_sam_client.privacy_mask_submit(paths[i:i + 1000], force=body.force,
                                                            pad=body.pad, hold_s=body.hold_s, shape=body.shape,
                                                            front=bool(body.task_ids))
            queued += int(r.get("queued", 0))
            skipped += int(r.get("skipped", 0))
    except vision_sam_client.SamUnavailable as e:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(e)) from e
    project.privacy_mask_at = datetime.now()
    db.add(AuditLog(user_id=user.id, action="privacy_mask_run", target_type="project", target_id=project_id,
                    detail=json.dumps({"queued": queued, "skipped": skipped, "force": body.force, "task_ids": body.task_ids,
                                       "pad": body.pad, "hold_s": body.hold_s, "shape": body.shape}, ensure_ascii=False)))
    await db.commit()
    return ok({"queued": queued, "skipped": skipped, "total": len(paths)})


class PrivacyMaskControlIn(BaseModel):
    action: str = Field(..., pattern="^(pause|resume|cancel)$")


@router.post("/{project_id}/privacy-mask/control", dependencies=_SUPER)
async def privacy_mask_control(project_id: int, body: PrivacyMaskControlIn, db: AsyncSession = Depends(get_db),
                               user: User = Depends(get_current_user)):
    """暂停 / 继续：整个遮罩队列（视觉服务那边只有一条队列）。停止：只停这个项目的视频
    （排队的拿掉、正在做的中断，已经做好的不动）。"""
    paths = await _project_video_paths(db, project_id) if body.action == "cancel" else None
    try:
        r = await vision_sam_client.privacy_mask_control(body.action, paths)
    except vision_sam_client.SamUnavailable as e:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(e)) from e
    db.add(AuditLog(user_id=user.id, action=f"privacy_mask_{body.action}", target_type="project",
                    target_id=project_id, detail=json.dumps(r, ensure_ascii=False)))
    await db.commit()
    return ok(r)


class PrivacyMaskToggleIn(BaseModel):
    enabled: bool


@router.put("/{project_id}/privacy-mask", dependencies=_SUPER)
async def privacy_mask_toggle(project_id: int, body: PrivacyMaskToggleIn, db: AsyncSession = Depends(get_db),
                              user: User = Depends(get_current_user)):
    """开 / 关。开之前所有视频必须都处理好——不然开了以后标注员那几段直接看不了。"""
    from app.services import privacy_mask

    project = await db.get(Project, project_id)
    if project is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    if body.enabled:
        paths = await _project_video_paths(db, project_id)
        missing = [p for p in paths if not privacy_mask.masked_ready(p)]
        if missing:
            raise HTTPException(status.HTTP_409_CONFLICT,
                                f"还有 {len(missing)} / {len(paths)} 个视频没处理好遮罩，先点「一键遮罩」等它做完再开")
    project.privacy_mask = body.enabled
    db.add(AuditLog(user_id=user.id, action="privacy_mask_on" if body.enabled else "privacy_mask_off",
                    target_type="project", target_id=project_id, detail=None))
    await db.commit()
    privacy_mask.clear_cache()
    return ok({"enabled": body.enabled})


@router.get("/{project_id}/relabeled-segments")
async def list_relabeled_segments(
    project_id: int,
    limit: int = 500,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """列出本项目里所有被人工改过类别的片段（ai_label_id != label_id），按修改时间倒序，防止手快点错类别找不到。"""
    from sqlalchemy import desc
    from app.models.annotation import AnnotationLabelItem, AnnotationRecord
    from app.models.label import LabelDefinition
    from app.models.sample import Sample

    lrows = (await db.execute(select(LabelDefinition))).scalars().all()
    lmap = {l.id: l.display_name for l in lrows}
    urows = (await db.execute(select(User))).scalars().all()
    umap = {u.id: (u.full_name or u.username) for u in urows}

    rows = (await db.execute(
        select(AnnotationLabelItem, AnnotationRecord.task_id, Sample.sample_code)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, and_(Task.id == AnnotationRecord.task_id, Task.round_no == AnnotationRecord.round_no))
        .join(Sample, Sample.id == Task.sample_id)
        .where(
            Task.project_id == project_id,
            AnnotationLabelItem.ai_label_id.isnot(None),
            AnnotationLabelItem.ai_label_id != AnnotationLabelItem.label_id,
        )
        .order_by(desc(AnnotationLabelItem.touched_at), desc(AnnotationLabelItem.seg_reviewed_at), desc(AnnotationLabelItem.id))
        .limit(min(limit, 1000))
    )).all()

    out = []
    for it, tid, scode in rows:
        t_at = it.touched_at or it.seg_reviewed_at
        out.append({
            "item_id": it.id,
            "task_id": tid,
            "sample_code": scode,
            "start_ms": it.start_time_ms,
            "end_ms": it.end_time_ms,
            "ai_label_id": it.ai_label_id,
            "ai_label_name": lmap.get(it.ai_label_id, str(it.ai_label_id)),
            "label_id": it.label_id,
            "label_name": lmap.get(it.label_id, str(it.label_id)),
            "seg_status": it.seg_status,
            "touched_at": t_at.strftime("%Y-%m-%d %H:%M:%S") if t_at else None,
            "touched_by_name": umap.get(it.touched_by) if it.touched_by else None,
        })
    return ok({"total": len(out), "items": out})


@router.post("/{project_id}/relabeled-segments/{item_id}/revert")
async def revert_relabeled_segment(
    project_id: int,
    item_id: int,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """一键把改错类别的片段恢复为原来的 AI 类别。"""
    from datetime import datetime as _dt
    from app.models.annotation import AnnotationLabelItem, AnnotationRecord
    from app.models.label import LabelDefinition

    row = (await db.execute(
        select(AnnotationLabelItem, Task.project_id)
        .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .where(AnnotationLabelItem.id == item_id, Task.project_id == project_id)
    )).first()
    if not row:
        raise HTTPException(status_code=404, detail="片段不存在")
    it = row[0]
    if it.ai_label_id is None:
        raise HTTPException(status_code=400, detail="该片段没有原始 AI 类别记录")
    old_id = it.label_id
    it.label_id = it.ai_label_id
    it.is_modified = False
    it.touched_at = _dt.now()
    it.touched_by = user.id
    lb = await db.get(LabelDefinition, it.label_id)
    await db.commit()
    return ok({
        "item_id": it.id,
        "from_label_id": old_id,
        "label_id": it.label_id,
        "label_name": lb.display_name if lb else str(it.label_id),
    })

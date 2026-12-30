"""
样本导入/查询（admin）。扫描 NAS data_raw/ 目录，按会话分组2或3路视频+IMU CSV写入 samples 表。
调度器（app/workers/scheduler.py）每10分钟自动扫一次一次新数据，这里的手动触发只是
"不想等，立刻扫一次"的快捷方式，不是唯一入口。
"""

import asyncio
import json
import os
from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import get_current_user, require_role
from app.db.session import get_db
from app.models.dog import Dog
from app.models.clip import ClipJob
from app.models.inference_run import SampleInferenceRun
from app.models.media_file import MediaFile
from app.models.project import Project
from app.models.sample import Sample
from app.models.sample_vision_scan import SampleVisionScan
from app.models.task import Task
from app.models.user import User, UserRole
from app.schemas.envelope import ok
from app.schemas.model_version import PrelabelResult
from app.schemas.sample import (
    SampleDeleteBulk,
    SampleDogBulk,
    SampleMediaOut,
    SampleOut,
    SampleSensitiveBulk,
    SampleUpdate,
    ScanProgressOut,
    ScanStartResult,
)
from app.services.ai_prelabel_service import PrelabelError, ai_label_relpath, infer_sample, replace_candidates
from app.services import sample_health_service as health
from app.services.sample_delete_service import delete_samples
from app.services.sample_import_service import MISSING_FILES_PREFIX, get_progress, start_scan_background
from app.services.task_service import purge_task_children
from app.services.task_scope import apply_task_scope
from app.services import dog_name_service, shared_cam_service, site_layout
from app.services import nas_cleanup_service as nas_cleanup
from app.services import vision_sam_client
from app.services.dog_name_service import dog_names_by_id
from app.models.annotation import AnnotationLabelItem, AnnotationRecord
from app.models.label import LabelDefinition
from app.services import scratch_crosscheck_service as crosscheck
from app.services import dog_presence_service as presence_svc
from app.services import vision_scan_service as vscan

router = APIRouter(prefix="/samples", tags=["samples"], dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])

# 样本管理本身是管理员的事，但"取某个样本的媒体文件id"标注员/审核员也要用
# （标注工作台和审核查看都要放视频），所以这一个端点单独挂在不限角色的
# 路由上，内部再按任务范围校验，不能因为它就把整个样本管理放开。
scoped_router = APIRouter(prefix="/samples", tags=["samples"])


@router.get("")
async def list_samples(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(Sample).order_by(Sample.created_at.desc()))
    samples = result.scalars().all()
    return ok([SampleOut.model_validate(s).model_dump() for s in samples])


# ── 画面扫描：这份样本的视频里有没有狗 ─────────────────────────────────

class VisionScanIn(BaseModel):
    sample_ids: list[int] = Field(..., min_length=1, max_length=200)
    every_sec: float = Field(5.0, ge=1.0, le=60.0, description="多少秒看一眼")
    conf: float = Field(0.2, ge=0.05, le=0.95, description="0.35 漏检的代价（一整段没狗）比误检大得多，放低")


@router.get("/vision-scans")
async def list_vision_scans(db: AsyncSession = Depends(get_db)):
    """全部已扫结果，按样本聚合。列表页一次拉回来，不每行一个请求。

    没扫过的样本**不出现在这里**——调用方据此显示"未扫描"，而不是"没狗"。
    """
    rows = (await db.execute(select(SampleVisionScan))).scalars().all()
    by_sample: dict[int, list[dict]] = {}
    for r in rows:
        by_sample.setdefault(r.sample_id, []).append(vscan.row_to_dict(r))
    if not by_sample:
        return ok({})

    # 「那只狗在不在画面里」要知道这份样本登记的是哪只狗，以及它是哪个场地的。
    # 一次查回来，不每行一次——几百份样本就是几百次查询。
    samples = (
        await db.execute(select(Sample).where(Sample.id.in_(list(by_sample))))
    ).scalars().all()
    dog_names = await dog_names_by_id(db, {s.dog_id for s in samples if s.dog_id})
    smap = {s.id: s for s in samples}

    out = {}
    for sid, cams in by_sample.items():
        sm = smap.get(sid)
        dog = dog_names.get(sm.dog_id) if sm and sm.dog_id else None
        # 场地从样本编号和 cam1 的路径里认（日期目录带 _gouchang / _yingpeng 后缀）
        day_dir = (sm.video_cam1_path or "").split("/")[-2] if sm and sm.video_cam1_path and "/" in sm.video_cam1_path else None
        out[str(sid)] = {
            "verdict": vscan.sample_verdict(cams),
            "presence": presence_svc.presence(sm.sample_code if sm else None, day_dir, cams, dog),
            "dog_name": dog,
            "cams": sorted(cams, key=lambda c: c["cam"]),
        }
    return ok(out)


@router.get("/{sample_id}/vision-scan/timeline")
async def vision_scan_timeline(sample_id: int, db: AsyncSession = Depends(get_db)):
    """这份样本各路的扫描时间线，带框：预览视频时把狗框叠在画面上复查。

    返回 {cam1: {every_sec, points: [[秒, 几只, [[x,y,w,h,conf],...]], ...]}, ...}。
    老结果没有第三项（那时不存框），前端按可缺处理；没扫过的路不出现。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")
    from app.services import room_presence_service as room_svc

    slots = {"cam1": sample.video_cam1_path, "cam2": sample.video_cam2_path, "cam3": sample.video_cam3_path}
    paths = [p for p in slots.values() if p]
    # 同一段画面（公共区 cam7、轮换项圈共用的单间画面）挂在好几份样本上，但只在其中一份上扫过。
    # 按**视频文件**找扫描结果，不只按这份样本自己的：哪份样本上扫的都认
    carriers = (await db.execute(select(Sample).where(
        (Sample.video_cam1_path.in_(paths)) | (Sample.video_cam2_path.in_(paths)) | (Sample.video_cam3_path.in_(paths))
    ))).scalars().all() if paths else []
    pairs: dict[tuple[int, str], str] = {}      # (样本, 槽位) → 视频路径
    for c in carriers:
        for cam, p in (("cam1", c.video_cam1_path), ("cam2", c.video_cam2_path), ("cam3", c.video_cam3_path)):
            if p and p in paths:
                pairs[(c.id, cam)] = p
    rows = (await db.execute(
        select(SampleVisionScan).where(SampleVisionScan.sample_id.in_({sid for sid, _ in pairs}), SampleVisionScan.state == "ok")
    )).scalars().all() if pairs else []
    by_path: dict[str, SampleVisionScan] = {}
    for r in rows:
        p = pairs.get((r.sample_id, r.cam))
        if p is None:
            continue
        # 自己这份样本上的优先，其次随便哪份扫过的
        if p not in by_path or r.sample_id == sample_id:
            by_path[p] = r
    regions = await room_svc.load_regions(db)
    site = room_svc._site_key(sample)
    out = {}
    for cam, p in slots.items():
        r = by_path.get(p) if p else None
        pv = room_svc.parse_video(p) if p else None
        # 公共区那一路（_cam7_raw）：把各单间的区域一起带回去，预览时叠在画面上
        regs = None
        if pv is not None and pv["imu"] is None and site:
            regs = [{"label": f"{room} 号", "x": x, "y": y, "w": w, "h": h}
                    for room, (x, y, w, h) in sorted(regions.get((site, pv["cam"]), {}).items())] or None
        if r is None and regs is None:
            continue
        out[cam] = {
            "every_sec": float(r.every_sec) if r is not None and r.every_sec is not None else 5.0,
            "verdict": r.verdict if r is not None else None,
            "weights": r.weights if r is not None else None,
            "points": vscan.load_timeline(r.timeline) if r is not None else [],
            "scanned_on": r.sample_id if r is not None else None,
            "regions": regs,
        }
    return ok(out)


@router.post("/vision-scan")
async def run_vision_scan(body: VisionScanIn, db: AsyncSession = Depends(get_db)):
    """扫一批样本的视频。

    串行跑，一小时的视频几十秒——所以一次别丢太多进来，接口会一直等到跑完。
    扫描是幂等的：同一份样本同一路只留最新一次结果，重扫直接覆盖。
    """
    return ok(await vscan.scan_many(db, body.sample_ids, every_sec=body.every_sec, conf=body.conf))


@router.get("/vision-scan/status")
async def vision_scan_status():
    """狗检测能不能用。跟 SAM 一样：不可用不是事故，是这一项还没开。"""
    return ok(await vision_sam_client.dog_status())


# 挂在 scoped_router 上：标注工作台一打开就会调它（顶部那条"IMU 在抓挠时画面里有没有狗"），
# 挂在管理员路由上的话，标注员每进一个任务都弹一次「权限不足」。范围跟 /media 一样按任务校验
@scoped_router.get("/{sample_id}/scratch-crosscheck")
async def scratch_crosscheck(
    sample_id: int,
    cam: str | None = None,
    scratch_label: str = "抓挠",
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """这份样本的抓挠片段，逐段跟画面对一遍：IMU 说在抓挠的时候，画面里有狗吗。

    **不需要任何模型**——把 IMU 那边已标/预标的片段（毫秒）和第1步扫出来的
    画面时间线（秒）按时间戳叠起来。画面里没狗的那几段排在最前面：IMU 在动，
    但那不可能是这只狗在画面里抓挠。

    cam：用哪一路的画面对。不传就用扫过的里面"狗出现得最多"的那一路——
    多路拍同一个空间，拿最空的那一路去对会把好段全判成可疑。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")
    if user.role not in (UserRole.admin, UserRole.super_admin):
        visible = (
            await db.execute(apply_task_scope(select(Task.id).where(Task.sample_id == sample_id), user).limit(1))
        ).scalar_one_or_none()
        if visible is None:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "无权访问该样本")

    scans = (
        await db.execute(select(SampleVisionScan).where(SampleVisionScan.sample_id == sample_id))
    ).scalars().all()
    usable = [r for r in scans if r.state == "ok" and r.timeline]
    if cam:
        usable = [r for r in usable if r.cam == cam]
    # 狗出现得最多的那一路 = no_dog_ratio 最小的
    pick = min(usable, key=lambda r: float(r.no_dog_ratio if r.no_dog_ratio is not None else 1)) if usable else None
    timeline = vscan.load_timeline(pick.timeline) if pick else []

    # IMU 那边的抓挠片段：当前轮次的标注 + AI 预标，都算
    label_ids = (
        await db.execute(
            select(LabelDefinition.id).where(
                (LabelDefinition.display_name == scratch_label) | (LabelDefinition.code == scratch_label)
            )
        )
    ).scalars().all()
    segs: list[dict] = []
    if label_ids:
        rows = (
            await db.execute(
                select(AnnotationLabelItem)
                .join(AnnotationRecord, AnnotationRecord.id == AnnotationLabelItem.annotation_record_id)
                .join(Task, Task.id == AnnotationRecord.task_id)
                .where(Task.sample_id == sample_id, AnnotationLabelItem.label_id.in_(label_ids))
            )
        ).scalars().all()
        segs = [{"id": r.id, "start_time_ms": r.start_time_ms, "end_time_ms": r.end_time_ms}
                for r in rows]

    out = crosscheck.check_many(timeline, segs)
    return ok({
        **out,
        "cam": pick.cam if pick else None,
        # 没有画面时间线时**明说**，不然人会以为"一段可疑的都没有"
        "note": None if timeline else "这份样本还没扫过画面（或者没扫成），所有片段都判不了",
    })


@router.patch("/sensitive")
async def set_sensitive_bulk(body: SampleSensitiveBulk, db: AsyncSession = Depends(get_db)):
    """
    一批样本一起标记/解除"含敏感隐私信息"。标了之后标注员/审核员在任何地方都
    看不到这些样本和它们上面的任务（列表、认领、视频、IMU 全挡），只有管理员能看能标。
    """
    if not body.sample_ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中任何样本")
    values: dict = {"is_sensitive": body.is_sensitive}
    if body.is_sensitive:
        values["sensitive_note"] = body.sensitive_note
    else:
        values["sensitive_note"] = None
    result = await db.execute(update(Sample).where(Sample.id.in_(body.sample_ids)).values(**values))
    await db.commit()
    return ok({"updated": result.rowcount or 0})


async def _sync_app_delivery_for_samples(
    db: AsyncSession,
    sample_ids: list[int],
    dog: Dog | None,
    *,
    reset_default: bool = False,
) -> None:
    """当在「样本」页或工作台修改样本关联狗狗时，同步刷新 App 数据交付按日项圈关联与缓存。"""
    if not sample_ids:
        return
    from app.services import app_delivery_service as ad_svc

    rows = (await db.execute(
        select(Sample.sample_code, Sample.session_date, Sample.video_cam1_path, Sample.imu_csv_path)
        .where(Sample.id.in_(sample_ids))
    )).all()
    groups: set[tuple[str, str, str]] = set()
    for scode, sdate, cam1, csvp in rows:
        d_iso, site, imu_u = ad_svc.extract_sample_date_site_imu(scode, sdate, cam1, csvp)
        if d_iso and site and imu_u:
            groups.add((d_iso, site, imu_u))
    if not groups:
        return
    dog_id = dog.id if dog else None
    dog_name = (dog.name or "").strip() if dog else None
    unbound = (dog is None) and (not reset_default)

    def _apply_sync() -> None:
        affected_days: set[tuple[str, str]] = set()
        for d_iso, site, imu_u in groups:
            ad_svc.save_imu_override_sync(
                d_iso,
                site,
                imu_u,
                dog_id=dog_id,
                dog_name=dog_name,
                unbound=unbound,
                reset_default=reset_default,
                updated_by="samples_page",
            )
            affected_days.add((d_iso, site))
        for d_iso, site in affected_days:
            ad_svc.invalidate_day_delivery_caches(d_iso, site)

    await asyncio.to_thread(_apply_sync)


@router.patch("/dog")
async def set_dog_bulk(body: SampleDogBulk, db: AsyncSession = Depends(get_db)):
    """
    一批样本一起关联到同一只狗（dog_id 传 null = 解除关联）。

    一天一个机位就有 30 份样本（每小时一段），而同一天同一个机位戴在哪只狗身上
    是固定的——挨个下拉去选 30 次纯属白费功夫。

    这条路由必须写在 PATCH /{sample_id} 前面：FastAPI 按声明顺序匹配，写在后面
    的话 "dog" 会先撞上 /{sample_id}，报的是 int 解析失败的 422，看着完全不像
    路由撞了。
    """
    if not body.sample_ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中任何样本")
    dog = None
    if body.dog_id is not None:
        dog = await db.get(Dog, body.dog_id)
        if dog is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "狗不存在")
    result = await db.execute(
        update(Sample).where(Sample.id.in_(body.sample_ids)).values(dog_id=body.dog_id)
    )
    await db.commit()
    await _sync_app_delivery_for_samples(db, list(body.sample_ids), dog, reset_default=False)
    return ok({"updated": result.rowcount or 0})


class SampleDogPick(BaseModel):
    dog_id: int | None = None
    # 同一天、同一个设备号（同一场地）的样本一起改：一个项圈一天戴在同一只狗身上，
    # 一小时一份样本，挨个改 24 次白费功夫
    same_day: bool = True


@router.patch("/{sample_id}/dog-pick")
async def pick_dog(sample_id: int, body: SampleDogPick, db: AsyncSession = Depends(get_db)):
    """工作台标题上「换狗」：老数据当时这个 IMU 戴在哪只狗身上，要看画面才知道。
    dog_id 传 null = 不指定，回到按设备号猜。返回改了几份 + 新的狗名标签"""
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")
    dog = None
    if body.dog_id is not None:
        dog = await db.get(Dog, body.dog_id)
        if dog is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "狗不存在")
    ids = [sample.id]
    if body.same_day and sample.session_date is not None:
        imu = dog_name_service.imu_of(sample.sample_code)
        site = site_layout.site_of(sample.sample_code, sample.video_cam1_path, sample.imu_csv_path)
        rows = (await db.execute(
            select(Sample.id, Sample.sample_code, Sample.video_cam1_path, Sample.imu_csv_path)
            .where(Sample.session_date == sample.session_date)
        )).all()
        ids = [i for i, code, cam1, csv in rows
               if dog_name_service.imu_of(code) == imu and site_layout.site_of(code, cam1, csv) == site] or ids
    await db.execute(update(Sample).where(Sample.id.in_(ids)).values(dog_id=body.dog_id))
    await db.commit()
    await _sync_app_delivery_for_samples(db, ids, dog, reset_default=(body.dog_id is None))
    label = dog_name_service.dog_label_of(
        sample.sample_code, (dog.name or "").strip() if dog else None,
        await dog_name_service.imu_dog_map(), await dog_name_service.site_imu_dog_map(), sample.video_cam1_path)
    return ok({"updated": len(ids), "dog_label": label, "dog_id": body.dog_id})


@router.post("/batch-delete")
async def delete_samples_bulk(body: SampleDeleteBulk, db: AsyncSession = Depends(get_db)):
    """
    删一批样本，连同它们上面的任务和任务下面的东西。

    NAS 上的文件一个都不动——删的只是数据库里的登记。主要用来清掉空 CSV 的样本
    （文件建出来了但一行数据都没写），这些样本打开就报错，也算不出任何指标。

    media_files 里那几条路径登记也一起删掉：它是按路径唯一的，留着的话既是孤儿，
    又会让「这个文件还在系统里」这件事看起来是真的。
    """
    if not body.sample_ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中任何样本")
    samples = (await db.execute(select(Sample).where(Sample.id.in_(body.sample_ids)))).scalars().all()
    result = await delete_samples(db, samples)
    await db.commit()
    return ok(result)


@router.get("/imu-health")
async def imu_health(
    limit: int = Query(400, ge=1, le=5000),
    db: AsyncSession = Depends(get_db),
):
    """体检：哪些样本的 IMU 数据其实用不了。

    起因是一段真实素材——文件名是配对好的（cam1 配 imu1）、画面正常、能预览、
    能建任务，但视频里烧着的 overlay 从头到尾写着 `[Bibi] MISSING`：它配对的
    那路 IMU 整段没连上。这种样本在库里跟正常的长得一模一样，人翻不出来，
    只有等标注员标到一半发现波形是平的，或者更糟——训练集里混进一批没有标签
    依据的片段。

    只读，不写库、不删文件。判据是 CSV 行数 ÷（视频时长 × 采样率）：把"有文件"
    和"有数据"区分开。这类判断错一次的代价（误删一天的数据）比漏一次高得多，
    所以只列出来给人看。
    """
    rows = (
        await db.execute(
            select(Sample)
            .where(Sample.imu_csv_path.isnot(None))
            .order_by(Sample.session_date.desc(), Sample.sample_code)
            .limit(limit)
        )
    ).scalars().all()

    nas_root = settings.nas_root
    # 逐条读 CSV 是阻塞 IO，几百条就够把事件循环卡住十几秒——扔线程里
    def _scan():
        out = []
        for s in rows:
            r = health.check_one(nas_root, s.imu_csv_path, s.video_duration_sec, s.sample_hz,
                                 declared_hz=s.imu_sample_rate_hz)
            out.append((s, r))
        return out

    checked = await asyncio.to_thread(_scan)
    summary: dict[str, int] = {}
    legacy_n = 0
    items = []
    for s, r in checked:
        summary[r["verdict"]] = summary.get(r["verdict"], 0) + 1
        if r.get("legacy_imu_numbering"):
            legacy_n += 1
        # 老影棚数据即使 verdict 是 ok 也要列出来：数据本身没问题，
        # 问题在"这个 imu 号是谁的"，不列的话没人会知道
        if r["verdict"] in health.NEEDS_ATTENTION or r.get("legacy_imu_numbering"):
            items.append({
                "id": s.id, "sample_code": s.sample_code, "session_date": str(s.session_date or ""),
                "dog_id": s.dog_id, "imu_csv_path": s.imu_csv_path,
                "duration_sec": s.video_duration_sec, **r,
            })
    return ok({"checked": len(checked), "summary": summary,
               "legacy_imu_numbering": legacy_n, "items": items})


@router.get("/missing-files")
async def list_missing_file_samples(db: AsyncSession = Depends(get_db)):
    """
    列出「NAS 上文件已经没了」的样本：当天重录过、或者手工删过原始数据，样本行
    还留在库里，点预览就是 No such file or directory。

    判断由扫描那边做（import_error 打了固定前缀），这里只负责读出来给界面用，
    顺带数一下每个样本上还挂着几个任务——有任务的删掉会连标注一起没，得让人
    看见再决定。
    """
    rows = (
        await db.execute(
            select(Sample)
            .where(Sample.import_error.like(f"{MISSING_FILES_PREFIX}%"))
            .order_by(Sample.session_date.desc(), Sample.sample_code)
        )
    ).scalars().all()
    ids = [s.id for s in rows]
    task_count: dict[int, int] = {}
    if ids:
        for sid in (await db.execute(select(Task.sample_id).where(Task.sample_id.in_(ids)))).scalars():
            task_count[sid] = task_count.get(sid, 0) + 1
    return ok(
        {
            "total": len(rows),
            "with_tasks": sum(1 for s in rows if task_count.get(s.id)),
            "items": [
                {
                    "id": s.id,
                    "sample_code": s.sample_code,
                    "session_date": s.session_date.isoformat() if s.session_date else None,
                    "task_count": task_count.get(s.id, 0),
                    "import_error": s.import_error,
                }
                for s in rows
            ],
        }
    )


@router.post("/missing-files/cleanup")
async def cleanup_missing_file_samples(db: AsyncSession = Depends(get_db)):
    """
    把上面那批删掉。NAS 上的文件一个都不动——本来也已经不在了。

    只删扫描标记过的那些，而标记的前提是「这个样本所在的日期目录还在，只是它
    自己的文件没了」。整个目录都读不到（NAS 没挂上、网线掉了）的一律不标记，
    所以不会因为一次挂载抖动就把一天的数据从库里抹掉。
    """
    samples = (
        await db.execute(select(Sample).where(Sample.import_error.like(f"{MISSING_FILES_PREFIX}%")))
    ).scalars().all()
    result = await delete_samples(db, samples)
    await db.commit()
    return ok(result)


@router.patch("/{sample_id}")
async def update_sample(sample_id: int, body: SampleUpdate, db: AsyncSession = Depends(get_db)):
    """手动关联到哪只狗；单个样本标记/解除敏感。"""
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")
    updates = body.model_dump(exclude_unset=True)
    if "dog_id" in updates and updates["dog_id"] is not None:
        dog = await db.get(Dog, updates["dog_id"])
        if dog is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "狗不存在")
    if updates.get("is_sensitive") is False:
        updates["sensitive_note"] = None
    for field, value in updates.items():
        setattr(sample, field, value)
    await db.commit()
    await db.refresh(sample)
    return ok(SampleOut.model_validate(sample).model_dump())


@scoped_router.get("/{sample_id}/media")
async def get_sample_media(
    sample_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
):
    """
    返回样本4个原始文件对应的 media_file id（前端拿这些id去换 media token 播放/预览）。
    路径匹配不到时对应字段返回 null（比如手动录入的样本没走标准导入流程）。

    管理员可以看任意样本；标注员/审核员只有在这个样本上有自己能看的任务时才给，
    统一走 apply_task_scope，不在这里自己写角色判断。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")

    if user.role not in (UserRole.admin, UserRole.super_admin):
        visible = (
            await db.execute(apply_task_scope(select(Task.id).where(Task.sample_id == sample_id), user).limit(1))
        ).scalar_one_or_none()
        if visible is None:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "无权访问该样本")

    paths = [
        p
        for p in (sample.video_cam1_path, sample.video_cam2_path, sample.video_cam3_path, sample.imu_csv_path)
        if p is not None
    ]
    rows = (await db.execute(select(MediaFile.id, MediaFile.relative_path).where(MediaFile.relative_path.in_(paths)))).all()
    by_path = {path: mid for mid, path in rows}

    cam_paths = [sample.video_cam1_path, sample.video_cam2_path, sample.video_cam3_path]
    return ok(
        SampleMediaOut(
            site=site_layout.site_of(sample.sample_code, sample.video_cam1_path, sample.imu_csv_path),
            video_note=_video_note(sample, cam_paths, by_path),
            video1_id=by_path.get(sample.video_cam1_path),
            video2_id=by_path.get(sample.video_cam2_path),
            video3_id=by_path.get(sample.video_cam3_path),
            csv_id=by_path.get(sample.imu_csv_path),
            video_fps=sample.video_fps,
            video_paths=cam_paths,
            video_offsets_ms=[int((sample.video_offsets_ms or {}).get(c, 0))
                              for c in ("cam1", "cam2", "cam3")],
            # 样本上登记了路径、媒体库里却没有这条：文件没传上 NAS，或者传了还没扫到
            video_missing_in_library=[p for p in cam_paths if p and p not in by_path],
        ).model_dump()
    )



def _video_note(sample: Sample, cam_paths: list[str | None], by_path: dict) -> str | None:
    """路数比该有的少时，说清少的是哪一种。没问题就返回 None（界面上不出现）。

    少一路有两种完全不同的原因，补救办法也完全不同：

      登记了、媒体库里没有  → 文件没传上 NAS，或者传了还没扫到。去点「立即扫描」。
      样本上压根没登记      → 采集时那一路就没录上。去 NAS 上看这一场有几个 mp4。

    不分清的话，界面上只是默默少一个播放器——人对着影棚那种"该有三路"的样本
    看到一路，只能猜是平台坏了。实测 2026-09-22 的影棚数据里两种都有。
    """
    from app.services import site_layout as _sl

    # 用 site_layout 那个 site_of，**不是 dog_presence_service 的**：后者只认
    # 「一间一狗一摄像头」的场地，影棚被它故意排除在外（那边判的是"画面里
    # 这只狗是不是唯一的狗"，影棚四只共处，答案永远是否）。拿它来认场地的话，
    # 影棚永远是 None，这句说明就永远不出现——而影棚正是最需要它的那个。
    site = _sl.site_of(sample.sample_code, os.path.dirname(sample.video_cam1_path or ""))
    want = _sl.expected_cams(site, _sl.imu_of(sample.sample_code))
    if not want:
        return None
    site_name = _sl.SITES.get(_sl.SITE_KEYS.get(site, site), {}).get("name", "狗场")
    listed = [p for p in cam_paths if p]
    playable = [p for p in listed if p in by_path]
    if len(playable) >= len(want):
        return None
    head = f"{site_name}这只狗该有 {len(want)} 路画面（cam{'、cam'.join(str(c) for c in sorted(want))}），现在能播 {len(playable)} 路。"

    # 登记了、媒体库里却没有：文件的事，重扫能解决
    not_in_library = [os.path.basename(p) for p in listed if p not in by_path]
    if not_in_library:
        return (head + f"样本上登记了但媒体库里没有：{'、'.join(not_in_library)}——"
                       "文件没传上 NAS，或者传了还没被扫到，去「样本」页点一次「立即扫描」。")

    # 压根没登记的是哪几路。**分开说**：公共区那一路是跨 session 挂上来的，
    # 有专门的「公共区补挂」；自己单间那一路没有就是采集时没录上，重扫一百遍
    # 也变不出来。混成一句话的话，人会照着错的那条去白忙一趟
    if sample.video_cams:
        have = {int(v) for v in sample.video_cams.values() if str(v).lstrip("-").isdigit()}
    else:
        have = {c for c, _imu in (_sl.parse_cam_imu(p) for p in listed) if c}
    gap = sorted(want - have)
    public = set(_sl.LAYOUT[_sl.SITE_KEYS.get(site, site)]["public_cams"])
    if gap and set(gap) <= public and site == "gouchang":
        return (head + f"缺的是公共区俯拍那一路（cam{gap[0]}）。它是另一台采集机录的，"
                       "属于另一个 session，导入时挂不上——去「样本」页用「公共区补挂（看报告）」"
                       "把它挂上来，会自动算好两边的时间差。")
    return (head + f"缺的是 cam{'、cam'.join(str(c) for c in gap)}，样本上压根没登记。"
                   "多半是采集时那几路没开或没录上——去 NAS 上这一天的目录看看这个时间点有几个 mp4，"
                   "只有一个就是采集端的事，平台这边没得补（重扫也变不出来）。")

@scoped_router.get("/{sample_id}/ai-label-info")
async def ai_label_info(sample_id: int, db: AsyncSession = Depends(get_db)):
    """
    这个样本现在的 AI 结果是哪个版本、哪个模型跑的、什么时候跑的。

    工作台上「AI 预标注」旁边要显示这个：项目页批量跑过之后，标注员看到的片段
    到底出自哪个模型并不明显，换了模型重跑更是完全看不出来。信息就在 NAS 上那份
    结果 JSON 里（mode / model_path），顺带用文件修改时间当"什么时候跑的"。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None or not sample.imu_csv_path:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在或没有 IMU CSV")
    relpath = ai_label_relpath(sample.imu_csv_path)
    full = os.path.join(settings.nas_root, relpath)

    def _read() -> dict:
        if not os.path.isfile(full):
            return {"exists": False}
        try:
            with open(full, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return {"exists": False}
        return {
            "exists": True,
            "mode": data.get("mode"),
            "model_path": data.get("model_path"),
            "n_windows": data.get("n_windows"),
            "missing_seconds": data.get("missing_seconds"),
            "generated_at": datetime.fromtimestamp(os.path.getmtime(full)).strftime("%Y-%m-%d %H:%M:%S"),
        }

    return ok(await asyncio.to_thread(_read))


@scoped_router.post("/{sample_id}/ai-prelabel")
async def ai_prelabel(
    sample_id: int,
    mode: str | None = None,
    task_id: int | None = None,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    """
    标注员点"AI预标注"时调这个接口：同步调用 algo_service /infer 拿到预测的
    行为片段，写一份 JSON 落到 NAS（跟 imu_csv_path 同目录，文件名加
    _ai_label.json 后缀），更新 sample.ai_label_path，同时把片段直接返回给
    前端——不用再多等一轮"写盘→前端再读盘"，标注界面可以立刻拿这次返回的
    结果预填标注框。

    访问权限跟 get_sample_media 一样：管理员任意样本都能点，标注员/审核员
    只有在这个样本上有自己能看的任务时才行。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")

    if user.role not in (UserRole.admin, UserRole.super_admin):
        visible = (
            await db.execute(apply_task_scope(select(Task.id).where(Task.sample_id == sample_id), user).limit(1))
        ).scalar_one_or_none()
        if visible is None:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "无权访问该样本")

    # 项目开关：关掉时这次推理不要「模型判成负例类别」（进食/饮水/嗅闻…）的候选。
    # 工作台是按任务打开的，拿这个任务的所属项目；没带 task_id 就不管（走算法服务默认）
    mine_neg = None
    if task_id is not None:
        proj_id = (
            await db.execute(select(Task.project_id).where(Task.id == task_id))
        ).scalar_one_or_none()
        if proj_id is not None:
            flag = (
                await db.execute(select(Project.model_neg).where(Project.id == proj_id))
            ).scalar_one_or_none()
            if flag is False:
                mine_neg = False

    # 同步推理要等几十秒，等的时候先把数据库连接还回池子里（下面用到 db 时会自己
    # 重新拿），否则几个人同时点「AI预标注」就能把连接池占满
    await db.close()
    # 推理 + 时间换算 + 原始 JSON 落盘都在 ai_prelabel_service 里，跟项目批量预标注共用
    try:
        inf = await infer_sample(sample, mode=mode, mine_neg=mine_neg)
    except PrelabelError as e:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(e)) from e

    sample.ai_label_path = inf.ai_label_path
    # 带了 task_id（工作台里点的）就把疑似抓挠候选一并存下来，人工在片段面板下面
    # 那个「疑似抓挠」列表里逐条确认/排除
    if task_id is not None:
        task = (
            await db.execute(apply_task_scope(select(Task).where(Task.id == task_id), user).limit(1))
        ).scalar_one_or_none()
        if task is not None and task.sample_id == sample.id:
            await replace_candidates(db, task, inf.candidates)
    await db.commit()

    return ok(
        PrelabelResult(
            sample_id=sample.id,
            ai_label_path=inf.ai_label_path,
            items=inf.items,
            n_windows=inf.n_windows,
            skipped=inf.skipped,
        ).model_dump()
    )


@router.post("/import-scan")
async def import_scan(admin: User = Depends(get_current_user)):
    """立即后台开始一次扫描，不阻塞请求。已有扫描在跑时不会重复启动。"""
    started = await start_scan_background(settings.nas_root, admin.id)
    return ok(ScanStartResult(already_running=not started).model_dump())


@router.get("/import-scan/status")
async def import_scan_status():
    """前端轮询这个接口显示进度条。"""
    p = get_progress()
    return ok(
        ScanProgressOut(
            status=p.status,
            total_groups=p.total_groups,
            processed=p.processed,
            created=p.created,
            skipped_existing=p.skipped_existing,
            verified=p.verified,
            errors=p.errors,
            detail=p.detail,
            error_message=p.error_message,
            elapsed_sec=p.elapsed_sec,
            estimated_remaining_sec=p.estimated_remaining_sec,
        ).model_dump()
    )


# ── 把「看全场的那一路」补挂给同一天别的采集机录的样本 ──────────────────

@router.get("/shared-cam/plan", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def shared_cam_plan(day_dir: str | None = None, db: AsyncSession = Depends(get_db)):
    """先出报告：哪些样本该补挂 cam7、偏移多少。**不写库。**

    偏移是从文件名的时间戳推出来的（前提是「文件名里那串数就是开机时刻」），
    这个前提对不对只有拿两路画面上同一个可辨认的瞬间对一眼才知道。所以
    先看 offset_ms 那一列，核对过再调 apply。
    """
    return ok(await shared_cam_service.plan(db, day_dir))


@router.post("/shared-cam/apply", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def shared_cam_apply(day_dir: str | None = None, db: AsyncSession = Depends(get_db)):
    """按上面那份报告真写库。day_dir 只处理一天——先拿一天验，别一次铺开。"""
    return ok(await shared_cam_service.apply(db, day_dir))


@router.get("/{sample_id}/lowlight")
async def sample_lowlight(sample_id: int, cam: str = "cam1", t: float = 0.0,
                          window_s: float = 2.0, model: str = "",
                          db: AsyncSession = Depends(get_db),
                          user: User = Depends(get_current_user)):
    """这一刻的夜视增强。回四张 base64 JPEG（原样 / 拉伸 / 多帧堆栈 / 模型）。

    **model 默认不跑。** 实测 2026-09-22（Retinexformer + SMID.pth，这批素材
    上前后试了两种输入）：喂原始暗图出来糊成一团还染红，喂堆栈拉伸后的图
    出来是成块的橙绿紫——两次都在编，而且比不用模型更看不清。它每次还要
    占一秒 GPU。所以默认不请求，界面上给个按钮想跑再跑。

    没加载起来时 enhance_clip 会把报错放进 model_error，界面照样摆出来——
    看得见的失败比看不见的缺省强。

    为什么做成"按一刻取"而不是整段转码：人要的是「IMU 说这几秒是抓挠，
    可画面是黑的，到底是不是」——看清那一刻就够了，几秒钟的量，贵一点的
    办法也用得起。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")
    path = {"cam1": sample.video_cam1_path, "cam2": sample.video_cam2_path,
            "cam3": sample.video_cam3_path}.get(cam)
    if not path:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"这个样本没有 {cam} 视频")
    # 这一路要是跨 session 挂过来的（看全场那一路），它的第 0 秒跟样本时间轴
    # 差着一个偏移——不换算的话捞出来的是十几分钟之外的画面
    off = (sample.video_offsets_ms or {}).get(cam, 0) / 1000.0
    # 隐私遮罩：开了的项目里，夜视也只能在遮罩版上做（时间轴跟原版一样）
    from app.services import privacy_mask

    path = await privacy_mask.pick_video(db, user, path)
    return ok(await vision_sam_client.lowlight(path, t - off, window_s=window_s, model=model))


@router.get("/{sample_id}/lowlight-seq")
async def sample_lowlight_seq(sample_id: int, cam: str = "cam1",
                              start: float = 0.0, end: float = 0.0,
                              fps: float = 10.0, smooth: int = 3,
                              db: AsyncSession = Depends(get_db),
                              user: User = Depends(get_current_user)):
    """整段夜视增强，回一串帧，前端自己轮播。

    抓挠是动作，单帧判不出来——看清了"狗侧卧着"还是不知道它在不在抓。
    太长的段砍到 20 秒：再长就是几百帧几十兆，而人看 20 秒也够判断了。
    """
    sample = await db.get(Sample, sample_id)
    if sample is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "样本不存在")
    path = {"cam1": sample.video_cam1_path, "cam2": sample.video_cam2_path,
            "cam3": sample.video_cam3_path}.get(cam)
    if not path:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"这个样本没有 {cam} 视频")
    off = (sample.video_offsets_ms or {}).get(cam, 0) / 1000.0
    end = min(end, start + 20.0)
    from app.services import privacy_mask

    path = await privacy_mask.pick_video(db, user, path)
    return ok(await vision_sam_client.lowlight_seq(path, start - off, end - off,
                                                   fps=fps, smooth=smooth))


# ── NAS 冗余文件（采集端中间产物）────────────────────────────────────────────
# 现场正常会先跑 cleanup_gouchang.sh 再上传；忘了跑的时候 NAS 上会多出
# 未配对的视频副本（几 GB）、meta/合并流水等。这里只删能证明是同一份数据的
# 中间文件，配对的文件一律不动，被数据库引用的也跳过。


class RedundancyCleanIn(BaseModel):
    dates: list[str] | None = None  # 空 = 全部


def _date_dirs(root: str) -> list[str]:
    try:
        names = os.listdir(root)
    except OSError:
        return []
    return sorted(n for n in names
                  if nas_cleanup.date_of_dir(n) and os.path.isdir(os.path.join(root, n)))


async def _refs_for_dir(db: AsyncSession, dirname: str) -> set[str]:
    """这个日期目录下，被 samples / media_files 引用的相对路径。宁可多留，不可误删。"""
    from datetime import date as _date

    prefix = f"{settings.data_raw_dir}/{dirname}/"
    refs: set[str] = set()
    d = nas_cleanup.date_of_dir(dirname)
    if d:
        rows = (await db.execute(
            select(Sample.video_cam1_path, Sample.video_cam2_path, Sample.video_cam3_path, Sample.imu_csv_path)
            .where(Sample.session_date == _date.fromisoformat(d))
        )).all()
        refs.update(p for r in rows for p in r if p and p.startswith(prefix))
    refs.update((await db.execute(
        select(MediaFile.relative_path).where(MediaFile.relative_path.like(prefix + "%"))
    )).scalars().all())
    return refs


def _merge_reports(reps: list[dict]) -> dict:
    days: dict[str, dict] = {}
    for rep in reps:
        if not rep.get("files"):
            continue
        d = rep["date"]
        agg = days.setdefault(d, {"date": d, "dirs": [], "files": 0, "bytes": 0,
                                  "reclaim_bytes": 0, "by_category": {}, "protected": 0})
        agg["dirs"].append(rep["dir"])
        agg["files"] += rep["files"]
        agg["bytes"] += rep["bytes"]
        agg["reclaim_bytes"] += rep["reclaim_bytes"]
        agg["protected"] += rep["protected"]
        for cat, c in rep["by_category"].items():
            a = agg["by_category"].setdefault(cat, {"files": 0, "bytes": 0, "reclaim_bytes": 0})
            a["files"] += c["files"]
            a["bytes"] += c["bytes"]
            a["reclaim_bytes"] += c["reclaim_bytes"]
    dates = sorted(days.values(), key=lambda x: x["date"], reverse=True)
    return {"dates": dates,
            "total_files": sum(x["files"] for x in dates),
            "total_bytes": sum(x["bytes"] for x in dates),
            "total_reclaim_bytes": sum(x["reclaim_bytes"] for x in dates)}


@router.get("/redundancy")
async def scan_redundancy(db: AsyncSession = Depends(get_db)):
    """扫 NAS，按日期汇总可清理的冗余文件（只报告，不删）。"""
    root = os.path.join(settings.nas_root, settings.data_raw_dir)
    dirs = _date_dirs(root)
    # 第一遍只按文件名 / 大小粗筛，绝大多数日期目录会直接跳过
    coarse = await asyncio.gather(*[
        asyncio.to_thread(nas_cleanup.scan_day, os.path.join(root, n), set(), settings.nas_root)
        for n in dirs
    ])
    hot = [r["dir"] for r in coarse if r.get("files")]
    reps = []
    for name in hot:
        refs = await _refs_for_dir(db, name)
        reps.append(await asyncio.to_thread(
            nas_cleanup.scan_day, os.path.join(root, name), refs, settings.nas_root))
    out = _merge_reports(reps)
    out["scanned_dirs"] = len(dirs)
    return ok(out)


@router.post("/redundancy/clean")
async def clean_redundancy(body: RedundancyCleanIn, db: AsyncSession = Depends(get_db)):
    """删除能确认是中间产物的冗余文件；被样本引用的不动。"""
    root = os.path.join(settings.nas_root, settings.data_raw_dir)
    dirs = _date_dirs(root)
    if body.dates:
        want = set(body.dates)
        dirs = [n for n in dirs if nas_cleanup.date_of_dir(n) in want]
    deleted = freed = protected = 0
    per_dir, errors = [], []
    for name in dirs:
        refs = await _refs_for_dir(db, name)
        rep = await asyncio.to_thread(
            nas_cleanup.clean_day, os.path.join(root, name), refs, settings.nas_root)
        if not rep["deleted"] and not rep["errors"]:
            continue
        deleted += rep["deleted"]
        freed += rep["freed_bytes"]
        protected += rep["protected"]
        per_dir.append(rep)
        errors.extend(rep["errors"])
    return ok({"deleted": deleted, "freed_bytes": freed, "protected": protected,
               "dirs": per_dir, "errors": errors[:20]})

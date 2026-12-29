"""
皮肤评估页：PM 规则（问答分/C值/S总分）、IMU 日统计、ML 模型 A/B 全部转发给
imu_train/label_service 的 /api/v1/skin/*（规则只有一份在那边），这边只管两件事的
存储：问卷记录（skin_records）和周报表（skin_weekly_rows）。管理员/超管可用。
"""

import datetime as _dt
import json
import logging
import re
import secrets
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy import delete, func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import get_current_user, require_role
from app.db.session import get_db
from app.models.sample import Sample
from app.services.dog_name_service import imu_dog_map, imu_of
from app.models.annotation import AnnotationLabelItem, AnnotationRecord
from app.models.skin_daily import SkinDailyStat
from app.models.task import Task
from app.models.skin import SkinRecord, SkinWeeklyRow
from app.models.task import Task
from app.models.user import User, UserRole
from app.schemas.envelope import ok
from app.services import skin_link_job
from app.services.skin_link_service import SkinLinkError, ml_for, collect_link_stats, ml_inputs, read_stored_link_stats
from app.services.skin_tracking_service import SkinTrackingError, daily_tracking

router = APIRouter(prefix="/skin", tags=["skin"], dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
public_router = APIRouter(prefix="/skin", tags=["skin"])

_SKIN_REPORT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{12,48}$")

_logger = logging.getLogger("smart-label.skin")


async def _algo(method: str, path: str, payload: dict | None = None, timeout: float | None = None):
    url = f"{settings.algo_service_url.rstrip('/')}/api/v1/skin/{path}"
    try:
        async with httpx.AsyncClient(timeout=timeout or settings.algo_infer_timeout_sec) as client:
            resp = await client.get(url) if method == "GET" else await client.post(url, json=payload or {})
    except httpx.RequestError as e:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"无法连接 AI 服务 ({url}): {e}") from e
    if resp.status_code != 200:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"AI 服务返回 {resp.status_code}: {resp.text[:300]}")
    return resp.json()


# ── 标注平台联动：AI 版 / 人工版抓挠日统计 ───────────────────────────────

@router.get("/link/stats")
async def link_stats(
    date_from: _dt.date,
    date_to: _dt.date,
    project_id: int | None = None,
    ai_min_conf: float = 0.0,
    include_drafts: bool = False,
    refresh: bool = False,
    db: AsyncSession = Depends(get_db),
):
    """
    把这段日期里标注平台上的「抓挠」片段按 (日期, IMU) 聚合成日统计 + C 值，AI 版
    （稳定版预标注原始 JSON）和人工版（已提交/已通过任务的当前片段）各一份，前端
    并排对比、选一个灌进 C 值计算。基线按传入日期范围内的其它天算，想要更准的
    基线就把范围拉长。include_drafts=true 时人工版把还没提交/审核的草稿也算进去
    （自己一个人标、不走审核流程时用）。
    """
    if date_to < date_from:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "结束日期不能早于开始日期")
    if (date_to - date_from).days > 92:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "一次最多拉 3 个月")
    if not refresh:
        # 默认读库里存好的：不扫 NAS、不调 AI 服务，打开就有
        stored = await read_stored_link_stats(db, date_from, date_to)
        if stored["rows"]:
            return ok(stored)
    try:
        return ok(
            await collect_link_stats(
                db, date_from, date_to, project_id, ai_min_conf=ai_min_conf, include_drafts=include_drafts
            )
        )
    except SkinLinkError as e:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(e)) from e
    except Exception as e:  # noqa: BLE001
        # 出了预料之外的错也要让人在界面上看到原因，而不是"暂无数据"一片空白
        _logger.exception("项目联动统计失败 %s~%s project=%s", date_from, date_to, project_id)
        return ok({"rows": [], "warnings": [f"统计失败：{type(e).__name__}: {e}"]})


@router.post("/link/refresh")
async def link_refresh(
    date_from: _dt.date,
    date_to: _dt.date,
    project_id: int | None = None,
    ai_min_conf: float = 0.0,
    include_drafts: bool = False,
    user: User = Depends(get_current_user),
):
    """开始在后台重新拉取（见 services/skin_link_job.py）：立刻返回，进度看 GET /link/refresh"""
    if date_to < date_from:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "结束日期不能早于开始日期")
    if (date_to - date_from).days > 92:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "一次最多拉 3 个月")
    return ok(await skin_link_job.start(date_from, date_to, project_id, include_drafts, ai_min_conf,
                                        by=user.display_name or user.username))


@router.get("/link/refresh")
async def link_refresh_status():
    return ok(skin_link_job.status())


@router.get("/link/staleness")
async def link_staleness(db: AsyncSession = Depends(get_db)):
    """哪些天的标注在上次算完之后又改过了。

    为什么要有这个：跟踪表和 C 值不是实时算的，是「项目联动」点一次「重新拉取」
    才算的。人在工作台改完标注，这边的数字纹丝不动，而它又恰恰是「要不要干预」
    的依据——不提醒的话，要么每次进来都疑心数字旧了，要么就一直看着旧数字。

    为什么不自动算：改一天会牵动别的天——基线是这只狗所有算过的天的中位数。
    自动在后台悄悄改健康评分，人不知道数字为什么变了，也没法回溯是哪次改动引起
    的。而且一次全量重算是几百次 algo 调用，标注是高频操作，自动触发等于每存一次
    草稿就打一轮后端。所以：提醒到位，按钮还是人按。

    判据很便宜：annotation_records 和 skin_daily_stats 都有 onupdate 的
    updated_at，按（日期, IMU）分组比一下最大值就行，一条聚合查询，不碰
    algo_service。
    """
    # 每个 (日期, IMU) 上次算完是什么时候。取最早的那个 source——ai 和 human
    # 是同一次拉取里一起写的，但万一只写成功一个，按早的算才不会漏报。
    computed = {
        (d, imu): ts
        for d, imu, ts in (
            await db.execute(
                select(SkinDailyStat.stat_date, SkinDailyStat.imu, func.min(SkinDailyStat.updated_at))
                .group_by(SkinDailyStat.stat_date, SkinDailyStat.imu)
            )
        ).all()
    }
    if not computed:
        return ok({"stale": [], "stale_days": [], "orphan_days": [], "computed_days": 0, "range": None})

    # 每个 (日期, IMU) 的标注最后一次改动是什么时候。
    # 日期取样本的 session_date，IMU 取样本编号里的号——跟联动那边聚合的口径一致。
    rows = (
        await db.execute(
            select(Sample.session_date, Sample.sample_code, func.max(AnnotationRecord.updated_at))
            .join(Task, Task.sample_id == Sample.id)
            .join(AnnotationRecord, AnnotationRecord.task_id == Task.id)
            .where(Sample.session_date.isnot(None))
            .group_by(Sample.session_date, Sample.sample_code)
        )
    ).all()
    touched: dict[tuple, _dt.datetime] = {}
    for sess_date, code, ts in rows:
        imu = imu_of(code)
        if imu is None or ts is None:
            continue
        key = (sess_date, imu)
        if key not in touched or ts > touched[key]:
            touched[key] = ts

    stale = [
        {"date": d.isoformat(), "imu": imu, "changed_at": touched[(d, imu)].strftime("%Y-%m-%d %H:%M:%S")}
        for (d, imu), ts in computed.items()
        if (d, imu) in touched and touched[(d, imu)] > ts
    ]
    stale.sort(key=lambda x: (x["date"], x["imu"]))
    days = sorted({s["date"] for s in stale})

    # 「数据源没了」是另一种变化，上面那套判据看不见：删掉一个项目，它的任务和
    # 标注记录跟着没了，于是 touched 里根本不会有这一天——比较"改动时间"永远比
    # 不出来，而跟踪表上那些天的数字还留着，看着像真的。
    #
    # 判据跟「清理历史结果」的"只清已经没有任务的天"完全一致：那一天现在还有没有
    # 任务。口径不一致的话，这边报出来的天在那边删不掉，更让人糊涂。
    live_days = set(
        (
            await db.execute(
                select(Sample.session_date).join(Task, Task.sample_id == Sample.id).distinct()
            )
        ).scalars()
    )
    orphan_days = sorted({d.isoformat() for d, _ in computed if d not in live_days})
    all_days = sorted({d.isoformat() for d, _ in computed})
    return ok({
        "stale": stale,
        "stale_days": days,
        # 这些天的项目/任务已经被删了，跟踪表上却还留着数字。重算救不了它们
        # （没有数据源可算），得去「清理历史结果」删掉。
        "orphan_days": orphan_days,
        "computed_days": len(all_days),
        # 全部重算时要覆盖的范围：算过的最早一天到最晚一天。基线是"所有算过的天"
        # 的中位数，只重算变过的那几天会让新旧基线混在一起，所以按钮走全量。
        "range": {"from": all_days[0], "to": all_days[-1]} if all_days else None,
    })


@router.get("/daily-tracking")
async def get_daily_tracking(
    date_from: _dt.date, date_to: _dt.date, c_prefer: str = "human", db: AsyncSession = Depends(get_db)
):
    """
    每日跟踪表：一行 = (日期, 狗)。C 值取「项目联动」存下来的（人工版优先，没有用 AI 版），
    据此判断要不要做问答；S 总分算两份——问答留空的（下限）和有问答记录时的真实值。
    还带上当天这只狗有几张皮肤照片。
    """
    if date_to < date_from:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "结束日期不能早于开始日期")
    # 用合并过的对照表，不是 label_service 那张。那张是写死的（IMU1..IMU8，
    # 只有影棚那四只），狗场后来加的六只狗（IMU9..IMU20）在里面根本不存在，
    # 跟踪表就整个漏掉它们——而且不报错，看着像"这几只没数据"
    imu_map = await imu_dog_map()
    try:
        return ok(await daily_tracking(db, date_from, date_to, imu_map, c_prefer=c_prefer))
    except SkinTrackingError as e:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, str(e)) from e


# ── ML 版：用兽医照片评级重训模型 B / 切换用哪一版 ──────────────────────────

async def _all_tracking(db: AsyncSession, c_prefer: str = "ai") -> list[dict]:
    lo, hi = (await db.execute(select(func.min(SkinDailyStat.stat_date), func.max(SkinDailyStat.stat_date)))).one()
    if lo is None:
        return []
    return (await daily_tracking(db, lo, hi, await imu_dog_map(), c_prefer=c_prefer))["rows"]


@router.get("/ml/model-status")
async def ml_model_status():
    return ok(await _algo("GET", "ml/model-status"))


@router.post("/ml/train-real")
async def ml_train_real(c_prefer: str = "ai", db: AsyncSession = Depends(get_db)):
    """标准答案 = 兽医（账号管理里勾了「兽医」的人）看照片评的档，几个兽医不一致取重的。
    输入特征用 c_prefer 那一版的抓挠事件（默认 AI 版：线上就是纯 AI）。"""
    rows = await _all_tracking(db, c_prefer)
    labels = [{"pet_id": r["imu"], "date": r["date"], "s_tier": r["photo_grade_vet"],
               "pm_s_tier": (r.get("s_with_q") or r.get("s_no_q") or {}).get("s_tier")}
              for r in rows if r.get("photo_grade_vet")]
    if not labels:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY,
                            "还没有兽医评过的天：先在「账号管理」里给兽医勾上「兽医」，再让他们在「皮肤照片」里评级")
    pets = {x["pet_id"] for x in labels}
    stats = (await db.execute(select(SkinDailyStat).where(SkinDailyStat.source == c_prefer))).scalars().all()
    payload, answers, _ = await ml_inputs(db, [s for s in stats if s.imu in pets])
    res = await _algo("POST", "ml/train-b-real", {"rows": payload, "labels": labels, "answers": answers}, timeout=600)
    return ok(res)


class MlActivateIn(BaseModel):
    which: str


@router.post("/ml/activate")
async def ml_activate(body: MlActivateIn, db: AsyncSession = Depends(get_db)):
    """切换模型 B 用哪一版，然后把库里所有天的 ML 结果按新模型重算一遍（一个请求，几秒）"""
    st = await _algo("POST", "ml/activate-b", {"which": body.which})
    return ok({**st, "warnings": await _recompute_ml(db)})


async def _recompute_ml(db: AsyncSession) -> list[str]:
    """模型换了：库里所有天的 ML 结果按新模型重算（整批一个请求）"""
    warnings: list[str] = []
    for source in ("ai", "human"):
        rows = (await db.execute(select(SkinDailyStat).where(SkinDailyStat.source == source))).scalars().all()
        await ml_for(db, rows, warnings)
    await db.commit()
    return warnings


@router.get("/ml/features")
async def ml_features():
    """ML 用了哪些维度 + 全局重要性（第一次要算一两分钟）"""
    return ok(await _algo("GET", "ml/features", timeout=600))


@router.get("/ml/explain")
async def ml_explain(imu: str, date: _dt.date, c_prefer: str = "ai", db: AsyncSession = Depends(get_db)):
    """某只狗某一天 ML 为什么这么判。特征要用这只狗的全部历史（基线 / 滚动均值），所以把它的所有天都送过去"""
    src = c_prefer if c_prefer in ("ai", "human") else "ai"
    stats = (await db.execute(select(SkinDailyStat).where(SkinDailyStat.imu == imu, SkinDailyStat.source == src))).scalars().all()
    if not stats and src == "human":
        stats = (await db.execute(select(SkinDailyStat).where(SkinDailyStat.imu == imu, SkinDailyStat.source == "ai"))).scalars().all()
    if not stats:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "库里没有这只狗的数据，先去项目联动「重新拉取」")
    payload, answers, _ = await ml_inputs(db, stats)
    return ok(await _algo("POST", "ml/explain", {"rows": payload, "pet_id": imu, "date": date.isoformat(),
                                                 "answers": answers}, timeout=120))


@router.get("/ml/scenarios")
async def ml_scenarios():
    return ok(await _algo("GET", "ml/scenarios"))


@router.post("/ml/simulate")
async def ml_simulate(body: dict):
    return ok(await _algo("POST", "ml/simulate", body, timeout=300))


@router.post("/ml/extra-scenarios")
async def ml_add_extra(body: dict):
    return ok(await _algo("POST", "ml/extra-scenarios", body))


@router.post("/ml/extra-scenarios/remove")
async def ml_remove_extra(body: dict):
    return ok(await _algo("POST", "ml/extra-scenarios/remove", body))


@router.post("/ml/retrain-synthetic")
async def ml_retrain_synthetic(db: AsyncSession = Depends(get_db)):
    """合成数据（含加进来的模拟场景）重训模型 A 和合成版 B，然后库里的 ML 结果全部重算"""
    st = await _algo("POST", "ml/retrain-synthetic", {}, timeout=900)
    return ok({**st, "warnings": await _recompute_ml(db)})


@router.get("/data-range")
async def data_range(db: AsyncSession = Depends(get_db)):
    """
    标注平台上现在**有任务**的数据覆盖到哪天到哪天。

    每日跟踪表的日期范围默认跟着它走。这两边很容易对不上：跟踪表的行来自
    skin_daily_stats（「项目联动」算完存下来的历史结果），项目删了那些行还在，
    于是会看到一堆早就没有项目的日子。默认框在"现在真的有任务的范围"里，
    看到的就是当下这批数据。
    """
    row = (
        await db.execute(
            select(func.min(Sample.session_date), func.max(Sample.session_date)).join(
                Task, Task.sample_id == Sample.id
            )
        )
    ).one()
    return ok({
        "date_from": row[0].isoformat() if row[0] else None,
        "date_to": row[1].isoformat() if row[1] else None,
    })


class PurgeDailyStats(BaseModel):
    """清理存下来的每日统计。不传日期就是"全部范围里的孤儿天"。"""

    date_from: _dt.date | None = None
    date_to: _dt.date | None = None
    # 只清"已经没有任务的天"。默认开着：这是唯一一种删了不会影响现有数据解读的清法
    only_orphan: bool = True
    dry_run: bool = False


@router.post("/daily-stats/purge")
async def purge_daily_stats(
    body: PurgeDailyStats,
    db: AsyncSession = Depends(get_db),
    _: User = Depends(require_role(UserRole.super_admin)),
):
    """
    删掉「项目联动」存下来的日统计。

    为什么需要这个：跟踪表的行就是这张表，项目删了这些行还在，于是会看到一堆
    早就没有项目的日子。

    **删之前先想一下基线**：基线是这只狗「所有算过的天」的中位数，删掉一部分天
    会让剩下那些天的 C 值跟着变。所以默认只删 only_orphan——已经没有任何任务的
    那些天，它们本来也复看不了、算不出人工版，留着只是噪声。要按日期范围硬删
    也行，但那是会动到基线的操作，前端得说清楚。

    dry_run=True 只数不删，用来在确认框里显示"会删掉几行、哪几天"。
    """
    q = select(SkinDailyStat.id, SkinDailyStat.stat_date)
    if body.date_from:
        q = q.where(SkinDailyStat.stat_date >= body.date_from)
    if body.date_to:
        q = q.where(SkinDailyStat.stat_date <= body.date_to)
    rows = (await db.execute(q)).all()

    if body.only_orphan:
        # 现在还有任务的采集日；这些天不动
        live = set(
            (
                await db.execute(select(Sample.session_date).join(Task, Task.sample_id == Sample.id).distinct())
            ).scalars()
        )
        rows = [r for r in rows if r[1] not in live]

    ids = [r[0] for r in rows]
    dates = sorted({r[1].isoformat() for r in rows})
    if ids and not body.dry_run:
        await db.execute(delete(SkinDailyStat).where(SkinDailyStat.id.in_(ids)))
        await db.commit()
    return ok({"deleted": len(ids), "dates": dates, "dry_run": body.dry_run})


# ── 透传：规则/统计/ML ─────────────────────────────────────────────────

@router.get("/options")
async def options():
    """
    透传 label_service 的选项，但 **imu_dog_default_map 换成合并过的那张**。

    label_service 里那张是写死的：只有 IMU1..IMU8（影棚四只狗）。皮肤页几乎
    每个地方都吃这张表——周报表那排「机位/狗」按钮就是 Object.keys(它)——
    于是狗场后来加的六只狗（IMU9..IMU20）在界面上整个不存在，而且不报错，
    看着像是"这几只还没数据"。

    imu_dog_map() 做的正是该做的事：远端那张当底，本地狗档案登记的盖上去、
    补进来。狗档案本来就是人在这套系统里自己维护的，它说了算。
    """
    data = await _algo("GET", "options") or {}
    data["imu_dog_default_map"] = await imu_dog_map()
    return ok(data)


@router.post("/questionnaire-score")
async def questionnaire_score(body: dict):
    return ok(await _algo("POST", "questionnaire-score", body))


@router.post("/c-score")
async def c_score(body: dict):
    return ok(await _algo("POST", "c-score", body))


@router.post("/s-total")
async def s_total(body: dict):
    return ok(await _algo("POST", "s-total", body))


@router.post("/stats/scan")
async def stats_scan(body: dict):
    return ok(await _algo("POST", "stats/scan", body, timeout=120))


@router.post("/stats/to-c-inputs")
async def stats_to_c_inputs(body: dict):
    return ok(await _algo("POST", "stats/to-c-inputs", body))


@router.post("/ml/scan")
async def ml_scan(body: dict):
    return ok(await _algo("POST", "ml/scan", body, timeout=120))


@router.post("/ml/preview")
async def ml_preview(body: dict):
    return ok(await _algo("POST", "ml/preview", body, timeout=300))


@router.post("/ml/predict-c")
async def ml_predict_c(body: dict):
    return ok(await _algo("POST", "ml/predict-c", body, timeout=300))


@router.post("/ml/predict-s")
async def ml_predict_s(body: dict):
    return ok(await _algo("POST", "ml/predict-s", body, timeout=300))


# ── 问卷记录 ──────────────────────────────────────────────────────────

class SkinRecordIn(BaseModel):
    dog_name: str
    fill_date: _dt.date
    filler: str
    imu: str | None = None
    dog_id: int | None = None
    has_hair_loss: str | None = None
    color: str | None = None
    odor: str | None = None
    lesion: str | None = None
    hair_spot: str | None = None
    hair_diameter: str | None = None
    coat: str | None = None
    q_score: float | None = None
    c_value: float | None = None
    c_tier: str | None = None
    s_total: float | None = None
    s_tier: str | None = None
    c_inputs: dict | None = None
    c_source: str | None = None
    c_value_ai: float | None = None
    c_tier_ai: str | None = None
    c_value_human: float | None = None
    c_tier_human: str | None = None
    confirm_overwrite: bool = False


def _record_out(r: SkinRecord) -> dict:
    return {
        "id": r.id, "dog_name": r.dog_name, "dog_id": r.dog_id, "fill_date": r.fill_date.isoformat(), "filler": r.filler,
        "imu": r.imu, "has_hair_loss": r.has_hair_loss, "color": r.color, "odor": r.odor, "lesion": r.lesion,
        "hair_spot": r.hair_spot, "hair_diameter": r.hair_diameter, "coat": r.coat,
        "q_score": r.q_score, "c_value": r.c_value, "c_tier": r.c_tier, "s_total": r.s_total, "s_tier": r.s_tier,
        "c_inputs": json.loads(r.c_inputs) if r.c_inputs else None,
        "c_source": r.c_source, "c_value_ai": r.c_value_ai, "c_tier_ai": r.c_tier_ai,
        "c_value_human": r.c_value_human, "c_tier_human": r.c_tier_human,
        "created_by": r.created_by, "created_at": r.created_at.isoformat() if r.created_at else None,
        "updated_at": r.updated_at.isoformat() if r.updated_at else None,
    }


@router.get("/records")
async def list_records(db: AsyncSession = Depends(get_db)):
    rows = (await db.execute(select(SkinRecord).order_by(SkinRecord.fill_date.desc(), SkinRecord.id.desc()))).scalars().all()
    return ok([_record_out(r) for r in rows])


@router.post("/records")
async def save_record(body: SkinRecordIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """(狗, 日期, 填写人) 已存在时：没勾确认覆盖 → 409 提示；勾了 → 整行覆盖"""
    existing = (await db.execute(select(SkinRecord).where(
        SkinRecord.dog_name == body.dog_name, SkinRecord.fill_date == body.fill_date, SkinRecord.filler == body.filler
    ))).scalar_one_or_none()
    if existing is not None and not body.confirm_overwrite:
        raise HTTPException(status.HTTP_409_CONFLICT, f"已存在完全相同的记录（{body.dog_name}/{body.fill_date}/{body.filler}），勾选「确认覆盖」后再保存")
    row = existing or SkinRecord(created_by=user.id)
    for k, v in body.model_dump(exclude={"confirm_overwrite", "c_inputs"}).items():
        setattr(row, k, v)
    row.c_inputs = json.dumps(body.c_inputs, ensure_ascii=False) if body.c_inputs else None
    if existing is None:
        db.add(row)
    await db.commit()
    await db.refresh(row)
    return ok(_record_out(row), msg="已覆盖旧记录" if existing else "已保存新记录")


@router.delete("/records/{record_id}")
async def delete_record(record_id: int, db: AsyncSession = Depends(get_db)):
    row = await db.get(SkinRecord, record_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "记录不存在")
    await db.delete(row)
    await db.commit()
    return ok(None, msg="已删除")


# ── 周报表 ────────────────────────────────────────────────────────────

class WeeklyRowIn(BaseModel):
    imu: str
    report_date: str
    dog_name: str | None = None
    data: dict


class WeeklyAutofillIn(BaseModel):
    imu: str
    dog_name: str | None = None
    stats_rows: list[dict]
    date_labels: list[str]


def _weekly_out(r: SkinWeeklyRow) -> dict:
    return {"id": r.id, "imu": r.imu, "dog_name": r.dog_name, "report_date": r.report_date, "data": json.loads(r.data),
            "updated_at": r.updated_at.isoformat() if r.updated_at else None}


async def _columns() -> list[str]:
    return (await _algo("GET", "options"))["weekly_report_columns"]


def _to_list(cols: list[str], data: dict) -> list:
    return [data.get(c, "") if data.get(c) is not None else "" for c in cols]


def _to_dict(cols: list[str], row: list) -> dict:
    return {c: ("" if v is None else v) for c, v in zip(cols, list(row) + [""] * (len(cols) - len(row)))}


@router.get("/weekly")
async def list_weekly(imu: str | None = None, db: AsyncSession = Depends(get_db)):
    q = select(SkinWeeklyRow)
    if imu:
        q = q.where(SkinWeeklyRow.imu == imu)
    rows = (await db.execute(q.order_by(SkinWeeklyRow.imu, SkinWeeklyRow.report_date))).scalars().all()
    return ok([_weekly_out(r) for r in rows])


@router.post("/weekly/defaults")
async def weekly_defaults(body: WeeklyRowIn):
    """把某天的行按审核链条垫上默认值（不存盘，给表单加载用）"""
    cols = await _columns()
    res = await _algo("POST", "weekly/defaults", {"rows": [_to_list(cols, body.data)]})
    return ok(_to_dict(cols, res["rows"][0]))


@router.post("/weekly")
async def upsert_weekly(body: WeeklyRowIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """保存某 IMU 某天的一行：先让 AI 服务按 PM 规则重算对比/误差列，再按 (imu, date) 覆盖存"""
    cols = await _columns()
    data = dict(body.data)
    data[cols[0]] = body.report_date
    res = await _algo("POST", "weekly/recompute", {"rows": [_to_list(cols, data)]})
    data = _to_dict(cols, res["rows"][0])
    row = (await db.execute(select(SkinWeeklyRow).where(SkinWeeklyRow.imu == body.imu, SkinWeeklyRow.report_date == body.report_date))).scalar_one_or_none()
    created = row is None
    if created:
        row = SkinWeeklyRow(imu=body.imu, report_date=body.report_date, created_by=user.id, data="{}")
        db.add(row)
    row.dog_name = body.dog_name or row.dog_name
    row.data = json.dumps(data, ensure_ascii=False)
    await db.commit()
    await db.refresh(row)
    return ok(_weekly_out(row), msg=f"已{'新增' if created else '更新'} {body.imu} {body.report_date}")


@router.delete("/weekly/{row_id}")
async def delete_weekly(row_id: int, db: AsyncSession = Depends(get_db)):
    row = await db.get(SkinWeeklyRow, row_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "记录不存在")
    await db.delete(row)
    await db.commit()
    return ok(None, msg="已删除")


@router.post("/weekly/autofill")
async def weekly_autofill(body: WeeklyAutofillIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """批量自动填「模型-」列：对选中的日期，从日统计行算 C 值（AI 服务 /skin/c-score），
    写 今日佩戴时长/模型-抓挠次数/总时长/C级评级 四列，其它列保留。"""
    cols = await _columns()
    filled, skipped = 0, []
    for date_label in sorted(body.date_labels):
        m = next((r for r in body.stats_rows if r.get("date_label") == date_label and r.get("imu") == body.imu), None)
        if not m:
            skipped.append(date_label)
            continue
        ci = await _algo("POST", "stats/to-c-inputs", m)
        c = await _algo("POST", "c-score", {k: ci[k] for k in ("baseline_count", "baseline_duration_min", "today_count", "today_duration_min",
                                                                "cluster_count", "persistence_days", "zn", "zd", "long_scratch", "has_baseline")})
        row = (await db.execute(select(SkinWeeklyRow).where(SkinWeeklyRow.imu == body.imu, SkinWeeklyRow.report_date == m["date"]))).scalar_one_or_none()
        data = json.loads(row.data) if row else {col: "" for col in cols}
        data[cols[0]] = m["date"]
        data["今日佩戴时长"] = f"{m.get('valid_wear_hours')}小时"
        data["模型-抓挠次数"] = m.get("event_count")
        data["模型-抓挠总时长(分钟)"] = m.get("total_duration_min")
        data["模型-C级评级"] = c["tier"]
        res = await _algo("POST", "weekly/recompute", {"rows": [_to_list(cols, data)]})
        data = _to_dict(cols, res["rows"][0])
        if row is None:
            row = SkinWeeklyRow(imu=body.imu, report_date=m["date"], created_by=user.id, data="{}")
            db.add(row)
        row.dog_name = body.dog_name or row.dog_name
        row.data = json.dumps(data, ensure_ascii=False)
        filled += 1
    await db.commit()
    msg = f"已自动填好 {filled} 天的「模型-」列（{body.imu}，{body.dog_name or '未选狗狗'}）" + (f"；没找到数据、跳过：{'、'.join(skipped)}" if skipped else "")
    return ok({"filled": filled, "skipped": skipped}, msg=msg)


@router.post("/weekly/recompute-all")
async def weekly_recompute_all(imu: str | None = None, db: AsyncSession = Depends(get_db)):
    cols = await _columns()
    q = select(SkinWeeklyRow)
    if imu:
        q = q.where(SkinWeeklyRow.imu == imu)
    rows = (await db.execute(q)).scalars().all()
    if rows:
        res = await _algo("POST", "weekly/recompute", {"rows": [_to_list(cols, json.loads(r.data)) for r in rows]})
        for r, new in zip(rows, res["rows"]):
            r.data = json.dumps(_to_dict(cols, new), ensure_ascii=False)
        await db.commit()
    return ok({"count": len(rows)}, msg=f"已重新计算 {len(rows)} 行的对比/误差列")


@router.post("/tasks/{task_id}/scratch-checked")
async def mark_scratch_checked(task_id: int, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)):
    """这一段的抓挠复核完了（「抓挠确认无误」/「整份通过」之后前端调一下）。
    记在任务上而不是浏览器里：别的管理员要在跟踪表里看到复核进度。重复点只刷新时间和人"""
    t = await db.get(Task, task_id)
    if t is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    t.scratch_checked_by = user.id
    t.scratch_checked_at = _dt.datetime.now()
    # 跟项目页的片段审核同步：复核完 = 这一段的抓挠片段审核通过（项目页「抓挠 未通过 / 未审」跟着少）。
    # 只动还没结论的：退回的、标了待定的不动（那些还要人处理）
    approved = await approve_scratch_items(db, t, user)
    await db.commit()
    return ok({"task_id": task_id, "scratch_checked_at": t.scratch_checked_at.isoformat(), "approved": approved})


async def approve_scratch_items(db: AsyncSession, task: Task, user: User) -> int:
    from sqlalchemy import update

    from app.models.annotation import LabelItemSource
    from app.models.label import LabelDefinition
    from app.services import label_tree

    roots = set((await db.execute(select(LabelDefinition.id).where(
        LabelDefinition.project_id == task.project_id,
        (LabelDefinition.display_name == "抓挠") | (LabelDefinition.code == "抓挠"),
    ))).scalars().all())
    if not roots:
        return 0
    ids = await label_tree.expand_ids(db, roots)
    rec_ids = select(AnnotationRecord.id).where(AnnotationRecord.task_id == task.id,
                                                AnnotationRecord.round_no == task.round_no)
    base = (AnnotationLabelItem.annotation_record_id.in_(rec_ids), AnnotationLabelItem.label_id.in_(ids),
            AnnotationLabelItem.seg_status.is_(None), AnnotationLabelItem.review_note.is_(None),
            AnnotationLabelItem.uncertain.is_(False))
    now = _dt.datetime.now()
    # AI 给的、没改过的：复核过了就算人确认过（跟片段审核「通过」一样）
    await db.execute(update(AnnotationLabelItem).where(
        *base, AnnotationLabelItem.source_type == LabelItemSource.ai_generated, AnnotationLabelItem.is_modified.is_(False)
    ).values(ai_confirmed=True).execution_options(synchronize_session=False))
    r = await db.execute(update(AnnotationLabelItem).where(*base).values(
        seg_status="approved", seg_reviewed_by=user.id, seg_reviewed_at=now,
        seg_claimed_by=None, seg_claim_expires_at=None,
    ).execution_options(synchronize_session=False))
    return int(r.rowcount or 0)


# ── 皮肤评估专项（纯项圈上线模式 + 抗断联门控 + 无真值回放与压测） ─────────────────
from app.services import skin_suite_service as _suite


@router.get("/suite/pool")
async def suite_pool(source: str = "ai", db: AsyncSession = Depends(get_db)):
    return ok(await _suite.build_pool(db, source=source))


@router.get("/suite/models")
async def suite_models():
    return ok(_suite.list_models())


class SuiteTrainIn(BaseModel):
    name: str = ""
    source: str = "ai"
    input_mode: str = "imu_only"
    label_source: str = "proxy_pm"
    quality_filter: str = "green_yellow"
    algo: str = "gbdt"
    note: str = ""


@router.post("/suite/train")
async def suite_train(body: SuiteTrainIn, db: AsyncSession = Depends(get_db)):
    try:
        m = await _suite.train_skin_model(
            db,
            name=body.name,
            source=body.source,
            input_mode=body.input_mode,
            label_source=body.label_source,
            quality_filter=body.quality_filter,
            algo=body.algo,
            note=body.note,
        )
        return ok(m)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


class SuiteNoteIn(BaseModel):
    note: str = ""


@router.patch("/suite/models/{model_id}/note")
async def suite_model_note(model_id: str, body: SuiteNoteIn):
    m = _suite.update_model_note(model_id, body.note)
    if not m:
        raise HTTPException(status_code=404, detail="模型不存在")
    return ok(m)


@router.post("/suite/models/{model_id}/activate")
async def suite_model_activate(model_id: str):
    m = _suite.activate_model(model_id)
    if not m:
        raise HTTPException(status_code=404, detail="模型不存在")
    return ok(m)


@router.delete("/suite/models/{model_id}")
async def suite_model_delete(model_id: str):
    if not _suite.delete_model(model_id):
        raise HTTPException(status_code=404, detail="模型不存在")
    return ok({"deleted": model_id})


@router.get("/suite/test-sets")
async def suite_test_sets():
    return ok(_suite.list_test_sets())


class SuiteTestSetIn(BaseModel):
    name: str
    dog_imus: list[str]
    is_healthy_control: bool = False
    note: str = ""


@router.post("/suite/test-sets")
async def suite_test_set_create(body: SuiteTestSetIn):
    return ok(_suite.save_test_set(body.name, body.dog_imus, body.is_healthy_control, body.note))


@router.delete("/suite/test-sets/{set_id}")
async def suite_test_set_delete(set_id: str):
    if not _suite.delete_test_set(set_id):
        raise HTTPException(status_code=404, detail="测试集不存在")
    return ok({"deleted": set_id})


class SuiteEvalIn(BaseModel):
    model_ids: list[str] = []
    source: str = "ai"
    test_set_id: str | None = None
    disconnect_drop_pct: int = 0
    upstream_noise_pct: int = 0
    anti_jitter: bool = True


@router.post("/suite/evaluate")
async def suite_evaluate(body: SuiteEvalIn, db: AsyncSession = Depends(get_db)):
    return ok(
        await _suite.evaluate_models(
            db,
            model_ids=body.model_ids,
            source=body.source,
            test_set_id=body.test_set_id,
            disconnect_drop_pct=body.disconnect_drop_pct,
            upstream_noise_pct=body.upstream_noise_pct,
            anti_jitter=body.anti_jitter,
        )
    )


from app.services import skin_snapshot_service as _snap


@router.get("/suite/upstream-models")
async def suite_upstream_models():
    return ok(await _snap.list_upstream_models())


@router.get("/suite/snapshots")
async def suite_snapshots_list():
    return ok(await _snap.list_snapshots_with_pending())


class SuiteSnapshotIn(BaseModel):
    name: str = ""
    behavior_spec: str
    date_from: str
    date_to: str


class SuiteSnapshotExtendIn(BaseModel):
    date_to: str | None = None


@router.post("/suite/snapshots")
async def suite_snapshots_create(body: SuiteSnapshotIn):
    return ok(_snap.start_snapshot(body.name, body.behavior_spec, body.date_from, body.date_to))


@router.post("/suite/snapshots/{snap_id}/extend")
async def suite_snapshots_extend(snap_id: str, body: SuiteSnapshotExtendIn | None = None):
    try:
        return ok(await _snap.extend_snapshot(snap_id, body.date_to if body else None))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/suite/snapshots/{snap_id}")
async def suite_snapshots_delete(snap_id: str):
    if not _snap.delete_snapshot(snap_id):
        raise HTTPException(status_code=404, detail="快照不存在")
    return ok({"deleted": snap_id})


@router.get("/suite/daily-results")
async def suite_daily_results(
    source: str = "ai",
    model_id: str | None = None,
    anti_jitter: bool = True,
    db: AsyncSession = Depends(get_db),
):
    return ok(await _suite.get_daily_results(db, source=source, model_id=model_id, anti_jitter=anti_jitter))


@router.get("/suite/day-scratches")
async def suite_day_scratches(
    dog_name: str,
    date: str,
    source: str | None = None,
    db: AsyncSession = Depends(get_db),
):
    return ok(await _suite.get_day_scratches(db, dog_name=dog_name, stat_date=date, source=source))


@router.get("/suite/day-hourly")
async def suite_day_hourly(
    dog_name: str,
    date: str,
    db: AsyncSession = Depends(get_db),
):
    return ok(await _suite.get_day_hourly(db, dog_name=dog_name, stat_date=date))


from app.services import skin_care_service as _care


class CareEventIn(BaseModel):
    date: str
    category: str = "medicine"
    title: str
    scope_type: str = "site"
    site: str = ""
    dogs: list[str] = []
    note: str = ""


_CARE_CAT_MAP = {
    "药浴": "med_bath",
    "驱虫": "deworm",
    "打针用药": "medicine",
    "洗澡": "bath",
    "医院": "hospital",
}


@router.get("/suite/care-events")
async def suite_care_events_list(db: AsyncSession = Depends(get_db)):
    """实时同步「狗档案 → 护理/治疗记录」到皮肤评估热力日历 & 单狗曲线。"""
    from app.models.dog import Dog
    from app.models.dog_care import DogCareEntry, DogCareEvent

    evs = (
        await db.execute(
            select(DogCareEvent)
            .where(DogCareEvent.event_date.is_not(None))
            .order_by(DogCareEvent.event_date.desc(), DogCareEvent.id.desc())
        )
    ).scalars().all()
    ev_ids = [e.id for e in evs]
    entries_by_ev: dict[int, list[tuple[DogCareEntry, Dog]]] = {}
    if ev_ids:
        rows = (
            await db.execute(
                select(DogCareEntry, Dog)
                .join(Dog, Dog.id == DogCareEntry.dog_id)
                .where(DogCareEntry.event_id.in_(ev_ids))
            )
        ).all()
        for en, dog in rows:
            entries_by_ev.setdefault(en.event_id, []).append((en, dog))

    out: list[dict] = []
    for ev in evs:
        dstr = ev.event_date.isoformat()
        cat = _CARE_CAT_MAP.get((ev.category or "").strip(), "other")
        pairs = entries_by_ev.get(ev.id, [])
        done_dogs = [d.name for en, d in pairs if en.done and d.name]
        if done_dogs:
            out.append({
                "id": f"dog_care_{ev.id}",
                "date": dstr,
                "category": cat,
                "title": ev.title,
                "scope_type": "dog",
                "site": ev.site,
                "dogs": done_dogs,
                "note": ev.note or "",
                "created_at": ev.created_at.strftime("%Y-%m-%d %H:%M:%S") if ev.created_at else "",
                "source": "dog_care",
            })
        # 单狗特殊状态（如「宠物医院治疗」）：单独标成 hospital 干预点
        hosp_dogs = [
            (d.name, (en.note or "").strip())
            for en, d in pairs
            if not en.done and d.name and en.note and "医院" in en.note
        ]
        if hosp_dogs:
            out.append({
                "id": f"dog_care_hosp_{ev.id}",
                "date": dstr,
                "category": "hospital",
                "title": hosp_dogs[0][1] or "宠物医院治疗",
                "scope_type": "dog",
                "site": ev.site,
                "dogs": [name for name, _ in hosp_dogs],
                "note": f"{ev.date_label or dstr} 期间在宠物医院治疗",
                "created_at": ev.created_at.strftime("%Y-%m-%d %H:%M:%S") if ev.created_at else "",
                "source": "dog_care",
            })

    # 兼容保留皮肤评估页手动新增的非旧种子记录
    for item in _care.list_care_events():
        if not str(item.get("id", "")).startswith("care_seed_"):
            out.append(item)

    out.sort(key=lambda e: (str(e.get("date") or ""), str(e.get("created_at") or "")), reverse=True)
    return ok(out)


@router.post("/suite/care-events")
async def suite_care_events_create(body: CareEventIn):
    try:
        return ok(
            _care.create_care_event(
                event_date=body.date,
                category=body.category,
                title=body.title,
                scope_type=body.scope_type,
                site=body.site,
                dogs=body.dogs,
                note=body.note,
            )
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.delete("/suite/care-events/{event_id}")
async def suite_care_events_delete(event_id: str):
    if not _care.delete_care_event(event_id):
        raise HTTPException(status_code=404, detail="护理/治疗记录不存在")
    return ok({"deleted": event_id})


# ==================== 皮肤评估 Web 测试报告（免登录直达分享） ====================

def _skin_reports_dir() -> Path:
    d = Path(settings.nas_root) / "_smart_label_reports" / "skin"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _read_skin_report_index() -> list[dict]:
    p = _skin_reports_dir() / "index.json"
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _write_skin_report_index(items: list[dict]) -> None:
    d = _skin_reports_dir()
    tmp = d / ".index.tmp"
    tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(d / "index.json")


class SkinReportPublishIn(BaseModel):
    title: str
    html: str
    summary: str = ""


@router.get("/suite/reports")
async def suite_reports_list():
    return ok(_read_skin_report_index())


@router.post("/suite/reports")
async def suite_reports_publish(
    body: SkinReportPublishIn,
    user: User = Depends(get_current_user),
):
    report_id = secrets.token_urlsafe(16)
    d = _skin_reports_dir()
    target = d / f"{report_id}.html"
    tmp = d / f".{report_id}.tmp"
    tmp.write_text(body.html, encoding="utf-8")
    tmp.replace(target)

    url = f"/api/v1/skin/suite/reports/{report_id}"
    now_str = _dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    rec = {
        "report_id": report_id,
        "title": body.title.strip() or "皮肤评估模型测试报告",
        "summary": body.summary.strip(),
        "url": url,
        "created_by": user.username,
        "created_at": now_str,
        "size": len(body.html.encode("utf-8")),
    }
    items = _read_skin_report_index()
    items.insert(0, rec)
    _write_skin_report_index(items[:100])
    return ok(rec)


@router.delete("/suite/reports/{report_id}")
async def suite_reports_delete(report_id: str):
    if not _SKIN_REPORT_ID_RE.fullmatch(report_id):
        raise HTTPException(status_code=400, detail="非法报告 ID")
    items = _read_skin_report_index()
    nxt = [x for x in items if x.get("report_id") != report_id]
    _write_skin_report_index(nxt)
    p = _skin_reports_dir() / f"{report_id}.html"
    if p.exists():
        p.unlink(missing_ok=True)
    return ok({"deleted": report_id})


@public_router.get("/suite/reports/{report_id}", response_class=HTMLResponse)
async def get_published_skin_report(report_id: str):
    """免登录只读打开已分享的皮肤评估 HTML 测试报告（高熵随机 ID 保护）。"""
    if not _SKIN_REPORT_ID_RE.fullmatch(report_id):
        raise HTTPException(status_code=404, detail="报告不存在")
    p = _skin_reports_dir() / f"{report_id}.html"
    if not p.exists():
        raise HTTPException(status_code=404, detail="报告不存在或已失效")
    return HTMLResponse(content=p.read_text(encoding="utf-8"))


@public_router.get("/suite/reports-evidence")
async def get_report_day_evidence(
    dog: str = Query(..., min_length=1, max_length=80),
    date: str = Query(..., min_length=8, max_length=12),
    db: AsyncSession = Depends(get_db),
):
    """免登录只读查询某只狗某一天的兽医皮肤评估结果与实拍照片（按目标目录直扫，毫秒级响应）。"""
    import asyncio
    import os
    from collections import Counter
    from urllib.parse import quote
    from sqlalchemy import text
    from app.core.config import settings
    from app.services import tooth_service as tsvc
    from app.services.skin_suite_service import _match_vet_dog, _parse_folder_date

    dog_clean = dog.strip()
    try:
        dt_obj = _dt.date.fromisoformat(date.strip())
    except Exception:
        raise HTTPException(status_code=400, detail="非法日期格式")

    cand_dates = [
        dt_obj.isoformat(),
        (dt_obj - _dt.timedelta(days=1)).isoformat(),
        (dt_obj + _dt.timedelta(days=1)).isoformat(),
    ]

    # 1. Query skin_photo_ratings joined with users (<5ms)
    rows = (
        await db.execute(
            text(
                "SELECT r.folder, r.dog_folder, r.grade, r.note, r.evidence_photos, "
                "COALESCE(u.display_name, u.username, '兽医') AS rater "
                "FROM skin_photo_ratings r LEFT JOIN users u ON u.id = r.user_id "
                "WHERE r.album = 'skin'"
            )
        )
    ).all()

    matched_ratings_by_date: dict[str, list[dict]] = {}
    for folder, dog_folder, grade, note, ev_raw, rater in rows:
        d_str = _parse_folder_date(folder)
        if d_str not in cand_dates:
            continue
        if _match_vet_dog(dog_folder) != dog_clean:
            continue
        ev_list: list[str] = []
        if ev_raw:
            try:
                parsed = json.loads(ev_raw)
                if isinstance(parsed, list):
                    ev_list = [str(x) for x in parsed]
            except Exception:
                pass
        matched_ratings_by_date.setdefault(d_str, []).append({
            "folder": str(folder),
            "dog_folder": str(dog_folder),
            "grade": str(grade),
            "note": str(note or ""),
            "evidence_photos": ev_list,
            "rater": str(rater),
        })

    # Pick exact date first, else +/-1 day fallback
    chosen_date = None
    match_type = "none"
    for idx_d, cd in enumerate(cand_dates):
        if matched_ratings_by_date.get(cd):
            chosen_date = cd
            match_type = "exact" if idx_d == 0 else "nearby"
            break

    ratings_out = matched_ratings_by_date.get(chosen_date, []) if chosen_date else []
    valid_grades = [r["grade"] for r in ratings_out if r["grade"] in ("S0", "S1", "S2")]
    vet_grade = None
    if valid_grades:
        sev = {"S0": 0, "S1": 1, "S2": 2}
        cnt = Counter(valid_grades)
        vet_grade = sorted(cnt.items(), key=lambda x: (x[1], sev.get(x[0], 0)), reverse=True)[0][0]

    ev_names = set()
    target_pairs: list[tuple[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    for r in ratings_out:
        for fn in r["evidence_photos"]:
            ev_names.add(fn)
        pair = (r["folder"], r["dog_folder"])
        if pair not in seen_pairs:
            seen_pairs.add(pair)
            target_pairs.append(pair)

    IMG_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
    SKIN_KW = ("皮肤", "瘙痒", "掉毛", "红斑", "skin")
    ORAL_KW = ("口腔", "牙齿", "牙结石", "oral", "tooth")

    def _scan_target_dirs() -> list[dict]:
        found: list[dict] = []
        mixed_set = set(tsvc.mixed_dirs())
        album_rt = tsvc.album_root("skin")
        mat_rt = settings.material_root

        for folder, dog_folder in target_pairs:
            first_seg = folder.split("/")[0] if folder else ""
            if first_seg in mixed_set:
                base_rt = mat_rt
                is_mixed = True
            else:
                base_rt = album_rt
                is_mixed = False
            dog_dir = os.path.join(base_rt, folder, dog_folder)
            if not os.path.isdir(dog_dir):
                continue
            for root, _dirs, files in os.walk(dog_dir):
                # In mixed dirs, skip explicit oral/tooth subfolders
                rel_sub = os.path.relpath(root, dog_dir)
                if is_mixed and rel_sub != ".":
                    low_sub = rel_sub.lower()
                    if any(k in low_sub for k in ORAL_KW) and not any(k in low_sub for k in SKIN_KW):
                        continue
                for fn in sorted(files):
                    ext = os.path.splitext(fn)[1].lower()
                    if ext not in IMG_EXTS:
                        continue
                    full_p = os.path.join(root, fn)
                    rel_p = os.path.relpath(full_p, base_rt).replace("\\", "/")
                    found.append({"rel_path": rel_p, "filename": fn})
                    if len(found) >= 36:
                        return found
        return found

    raw_photos = await asyncio.to_thread(_scan_target_dirs) if target_pairs else []
    photos_out = []
    for ph in raw_photos:
        rel = ph["rel_path"]
        tok = tsvc.issue_photo_token(rel, "skin")
        q_path = quote(rel, safe="")
        q_tok = quote(tok, safe="")
        is_ev = ph["filename"] in ev_names
        photos_out.append({
            "filename": ph["filename"],
            "is_evidence": is_ev,
            "thumb_url": f"/api/v1/material/skin/photos/stream?path={q_path}&token={q_tok}&w=360",
            "full_url": f"/api/v1/material/skin/photos/stream?path={q_path}&token={q_tok}",
        })
    photos_out.sort(key=lambda x: (0 if x["is_evidence"] else 1, x["filename"]))

    return ok({
        "dog": dog_clean,
        "date": dt_obj.isoformat(),
        "matched_date": chosen_date,
        "match_type": match_type,
        "vet_grade": vet_grade,
        "ratings": ratings_out,
        "photos": photos_out[:24],
    })


class SkinFaqQuestionCreate(BaseModel):
    asker: str = "匿名同事"
    question: str


@public_router.get("/faq-questions")
async def list_skin_faq_questions(db: AsyncSession = Depends(get_db)):
    """获取皮肤评估测试报告收集的同事待补充疑问列表（供内网测试报告直接拉取，无需登录）。"""
    rows = (
        await db.execute(
            text(
                "SELECT id, asker, question, status, answer, created_at "
                "FROM skin_faq_questions ORDER BY id DESC LIMIT 100"
            )
        )
    ).fetchall()
    return ok([
        {
            "id": r[0],
            "asker": r[1],
            "question": r[2],
            "status": r[3],
            "answer": r[4],
            "created_at": r[5].strftime("%Y-%m-%d %H:%M") if r[5] else "",
        }
        for r in rows
    ])


@public_router.post("/faq-questions")
async def create_skin_faq_question(body: SkinFaqQuestionCreate, db: AsyncSession = Depends(get_db)):
    """同事在测试报告 FAQ 区提交新疑问，持久化入库方便后续补充互动图解。"""
    q = (body.question or "").strip()
    if not q:
        raise HTTPException(400, "请输入疑问内容")
    if len(q) > 2000:
        raise HTTPException(400, "疑问内容过长（最多 2000 字）")
    asker = (body.asker or "").strip()[:60] or "匿名同事"
    res = await db.execute(
        text("INSERT INTO skin_faq_questions (asker, question, status) VALUES (:asker, :question, 'open')"),
        {"asker": asker, "question": q},
    )
    await db.commit()
    new_id = getattr(res, "lastrowid", None)
    return ok({"id": new_id, "asker": asker, "question": q, "status": "open"})


class SkinSimRunBody(BaseModel):
    source: str = "snap:snap_1215_023304_b6ad"
    model_ids: list[str] = []
    n_dogs: int = 1000
    n_days: int = 365
    mix_preset: str = "normal"
    custom_mix: dict[str, float] | None = None
    noise_scale: float = 0.15
    dog_heterogeneity: float = 0.25
    disconnect_rate: float = 0.04
    s1_blur: float = 0.15
    anti_jitter_days: int = 2
    seed: int = 42


@router.post("/suite/sim/run")
async def run_skin_suite_sim(
    body: SkinSimRunBody,
    db: AsyncSession = Depends(get_db),
):
    from app.services import skin_sim_service as _sim
    res = await _sim.run_simulation(
        db,
        source=body.source,
        model_ids=body.model_ids,
        n_dogs=body.n_dogs,
        n_days=body.n_days,
        mix_preset=body.mix_preset,
        custom_mix=body.custom_mix,
        noise_scale=body.noise_scale,
        dog_heterogeneity=body.dog_heterogeneity,
        disconnect_rate=body.disconnect_rate,
        s1_blur=body.s1_blur,
        anti_jitter_days=body.anti_jitter_days,
        seed=body.seed,
    )
    return ok(res)


@router.get("/suite/sim/{sim_id}/dog/{dog_idx}")
async def get_skin_suite_sim_dog(
    sim_id: str,
    dog_idx: int,
):
    from app.services import skin_sim_service as _sim
    res = _sim.get_sim_dog_detail(sim_id, dog_idx)
    if not res:
        raise HTTPException(404, "模拟缓存已过期或狗编号不存在，请重新运行一次模拟")
    return ok(res)

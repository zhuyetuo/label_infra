"""
AI 预标注：调 imu_train/label_service，把结果换算成标注工作台用的
"相对 CSV 起点毫秒"片段。

两个入口共用同一套换算：
- 单个样本（标注工作台里点"AI预标注"按钮）：infer_sample()，走 /infer，结果直接返回给前端
- 整个项目批量（项目页"AI预标注"按钮 / 建"AI预标注+人工修改"类型任务时自动）：
  start_project_prelabel() 后台跑，一批任务一次发给 /infer_batch（AI 服务那边用
  进程池按文件并行，一个请求就能把 CPU 吃满），拿到结果逐个写进任务当前轮的草稿，
  标注员打开任务就已经有 AI 框了；前端轮询 get_progress() 画进度条

批量分块发（每块 algo_infer_batch_size 个）：块太小并行度上不去，太大进度条半天不动。
"""

import asyncio
import json
import logging
import os
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.db.session import SessionLocal
from app.models.ai_candidate import AiCandidate, CandidateStatus
from app.models.annotation import AnnotationLabelItem, AnnotationRecord, LabelItemSource, RecordSourceType
from app.models.audit_log import AuditLog

_logger = logging.getLogger("smart-label.ai_prelabel")
from app.models.inference_run import SampleInferenceRun
from app.models.label import LabelDefinition
from app.models.sample import Sample
from app.models.task import Task, TaskStatus, TaskType
from app.schemas.model_version import PrelabelItem
from app.services import algo_client, edge_client
from app.services import model_label_alias
from app.services.imu_service import ImuReadError, get_start_timestamp
from app.services.media_resolver import PathTraversalError, resolve_nas_path


class PrelabelError(Exception):
    """推理/换算失败，带一句能直接给用户看的中文。"""


# ---------------------------------------------------------------- 时间换算 ----

_TS_FORMATS = ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S")


def parse_ts(value: object) -> datetime | None:
    """
    解析 AI 服务/IMU meta 里的时间字符串。imu_train 用 strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
    输出（毫秒精度），get_meta 给的是 isoformat。两边都是从同一个 CSV 的时间戳列来的，
    统一按 naive 时间比较；带时区的先把时区剥掉，避免 aware/naive 相减报错。
    """
    if value is None:
        return None
    s = str(value).strip()
    if not s:
        return None
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        dt = None
        for fmt in _TS_FORMATS:
            try:
                dt = datetime.strptime(s, fmt)
                break
            except ValueError:
                continue
    if dt is None:
        return None
    return dt.replace(tzinfo=None)


def flatten_segments(segments: dict, csv_start: datetime) -> tuple[list[PrelabelItem], int]:
    """
    {类别: [{start_ts, end_ts, conf_max, ...}]} -> 按开始时间排好序的扁平列表，时间换成
    相对 CSV 起点的毫秒。时间戳缺失或换算后时长非正的片段跳过，只计数返回给前端提示。
    """
    items: list[PrelabelItem] = []
    skipped = 0
    for label_name, segs in segments.items():
        for seg in segs or []:
            start = parse_ts(seg.get("start_ts"))
            end = parse_ts(seg.get("end_ts"))
            if start is None or end is None:
                skipped += 1
                continue
            start_ms = int(round((start - csv_start).total_seconds() * 1000))
            end_ms = int(round((end - csv_start).total_seconds() * 1000))
            if end_ms <= start_ms or end_ms <= 0:
                skipped += 1
                continue
            conf = seg.get("conf_max")
            if conf is None:
                conf = seg.get("conf_mean")
            items.append(
                PrelabelItem(
                    label_name=str(label_name),
                    start_time_ms=max(0, start_ms),
                    end_time_ms=end_ms,
                    confidence=float(conf) if conf is not None else 0.0,
                )
            )
    items.sort(key=lambda it: (it.start_time_ms, it.end_time_ms))
    return items, skipped


@dataclass
class CandidateItem:
    """疑似抓挠候选：不进草稿，单独存 ai_candidates 给人工确认/排除。"""

    label_name: str
    start_time_ms: int
    end_time_ms: int
    confidence: float | None
    spec: float | None
    reason: str


@dataclass
class SampleInference:
    items: list[PrelabelItem]
    skipped: int
    n_windows: int
    ai_label_path: str
    candidates: list[CandidateItem] = field(default_factory=list)
    # 模型判成负例类别（进食 / 饮水 / 啃 / 舔…）的那几段。items 里已经包含它们
    # （所以整份重写时不用额外处理）；这里单独留一份，「片段一条不动、只补负例」
    # 那条路要拿它去改草稿（见 _promote_neg_to_draft）
    neg_items: list[PrelabelItem] = field(default_factory=list)


def flatten_candidates(raw: list[dict], csv_start: datetime, scratch_label: str = "抓挠") -> list[CandidateItem]:
    out: list[CandidateItem] = []
    for c in raw or []:
        start, end = parse_ts(c.get("start_ts")), parse_ts(c.get("end_ts"))
        if start is None or end is None:
            continue
        s_ms = int(round((start - csv_start).total_seconds() * 1000))
        e_ms = int(round((end - csv_start).total_seconds() * 1000))
        if e_ms <= s_ms or e_ms <= 0:
            continue
        out.append(
            CandidateItem(
                # label_service 现在会给每条候选的类别（疑似舔/啃是「舔身体」）。
                # 老版本不给这个字段，那就是抓挠——别让老服务的候选全变成没类别
                label_name=str(c.get("label") or scratch_label),
                start_time_ms=max(0, s_ms),
                end_time_ms=e_ms,
                confidence=float(c["conf_mean"]) if c.get("conf_mean") is not None else None,
                spec=float(c["spec"]) if c.get("spec") is not None else None,
                reason=str(c.get("reason") or "low_conf"),
            )
        )
    out.sort(key=lambda c: c.start_time_ms)
    return out


# AI 预标注自己产出的候选来源。重跑时只换这几种：大模型看视频（vision）和找相似（similar）
# 是别的入口写的、有的还花了钱，预标注重跑不该顺手把它们没判的那些删掉
PRELABEL_REASONS = ("low_conf", "spectral", "grooming", "eating", "drinking", "barking", "shaking", "toileting",
                    # 模型单独训了进食 / 饮水 / 嗅闻…这些负例类别时，它判出来的片段（label_service mining.py）
                    "model_neg")
# 「只补负例片段」时用这一种：模型单独训了进食 / 饮水 / 嗅闻…时判出来的片段（label_service mining.py）。
# 现在这些预测直接写成正式片段（_promote_neg_in_memory），候选里不再有它；
# 留着这个元组是为了重跑时把以前写下的 model_neg 候选清干净
NEG_REASONS = ("model_neg",)


def _same_kind(cand_label: str, other: str) -> bool:
    """候选的类别跟一段已有的（片段 / 判过的候选）算不算同一类：同名、新旧别名、或它的子类
    （「抓挠」候选 vs 已标的「抓挠-头颈耳」）。"""
    from app.services.grooming_labels import alias_names

    for n in alias_names(cand_label):
        if other == n or other.startswith(n + "-"):
            return True
    return False


async def replace_candidates(
    db: AsyncSession, task: Task, cands: list[CandidateItem], existing_items: list[AnnotationLabelItem] | None = None,
    reasons: tuple[str, ...] | None = None, append_only: bool = False, ai_model_label: str | None = None,
) -> int:
    """换掉这个任务当前轮**预标注产出的、还没判的**候选；人判过的（确认/排除/待定）留着不动，
    别的入口（大模型看视频 / 找相似）写的也不动。

    新候选跟「已经判过的同类候选」或「已有的同类片段」时间上重叠的不写：人已经看过/标过那一段了，
    再冒出来一条一样的只会让人再判一遍（有人工标注的任务只补候选时尤其要紧）。返回写了几条。

    reasons：只换、只写这几种来源的候选（「只补负例片段」传 NEG_REASONS，现在只用来
    清掉以前写下的 model_neg 候选）。不传 = 全部预标注来源。
    只补负例的时候疑似抓挠、规则候选（舔 / 甩头 / 吠叫 / 如厕）一条都不能动——它们是另一个模型 / 另一批参数出的，
    换掉就等于让这次的模型顶替了原来的疑似抓挠（2026-11-17 在项目 325 上就这样换掉了 311 条）。"""
    rs = tuple(reasons) if reasons is not None else PRELABEL_REASONS
    rows = (
        await db.execute(
            select(AiCandidate).where(AiCandidate.task_id == task.id, AiCandidate.round_no == task.round_no)
        )
    ).scalars().all()
    if not append_only:
        for o in rows:
            if o.status == CandidateStatus.pending and o.reason in rs:
                await db.delete(o)
    taken: list[tuple[str, int, int]] = [
        (o.label_name, o.start_time_ms, o.end_time_ms)
        for o in rows
        if append_only or not (o.status == CandidateStatus.pending and o.reason in rs)
    ]
    if existing_items:
        ids = {i.label_id for i in existing_items}
        names = dict((await db.execute(
            select(LabelDefinition.id, LabelDefinition.display_name).where(LabelDefinition.id.in_(ids))
        )).all()) if ids else {}
        taken += [(names.get(i.label_id, ""), i.start_time_ms, i.end_time_ms) for i in existing_items]
    written = 0
    for c in cands:
        if reasons is not None and c.reason not in rs:
            continue
        if any(_same_kind(c.label_name, lab) and c.start_time_ms < e and c.end_time_ms > s for lab, s, e in taken):
            continue
        written += 1
        db.add(
            AiCandidate(
                task_id=task.id, round_no=task.round_no, label_name=c.label_name,
                start_time_ms=c.start_time_ms, end_time_ms=c.end_time_ms,
                confidence=c.confidence, ai_model_label=ai_model_label, spec=c.spec, reason=c.reason,
            )
        )
    return written


async def _csv_start_of(sample: Sample) -> datetime:
    """读 CSV 第一行的时间，AI 片段的绝对时间要减掉它才是工作台用的相对毫秒。

    只读文件头（get_start_timestamp），不要整份解析：这个函数在批量场景里会被
    调上百次，走 get_meta 的话每次都是一两秒，一次皮肤联动就得几分钟。
    """
    if not sample.imu_csv_path:
        raise PrelabelError("该样本没有 IMU CSV，无法做 AI 预标注")
    try:
        csv_abs = resolve_nas_path(sample.imu_csv_path)
        start_ts = await asyncio.to_thread(get_start_timestamp, csv_abs)
    except PathTraversalError as e:
        raise PrelabelError("IMU 文件路径非法") from e
    except ImuReadError as e:
        raise PrelabelError(str(e)) from e
    csv_start = parse_ts(start_ts)
    if csv_start is None:
        raise PrelabelError("IMU CSV 没有可用的时间戳列，无法换算 AI 片段时间")
    return csv_start


def model_tag_of(model_path: str | None) -> str:
    """模型文件名去掉后缀当标识：/app/results/scratch_rf_20260901.pkl → scratch_rf_20260901。
    路径可能变（换个目录挂载），文件名一般不变，拿它当"这是哪个模型"最稳。"""
    if not model_path:
        return "unknown"
    base = os.path.basename(str(model_path).replace("\\", "/"))
    tag = os.path.splitext(base)[0] or "unknown"
    # 要当目录名用，挑安全字符
    return "".join(c if (c.isalnum() or c in "._-") else "_" for c in tag)[:120]


def versioned_ai_relpath(imu_csv_path: str, model_tag: str, mode: str) -> str:
    """按 (模型, 版本) 分开存的路径：data_labeled_ai/_runs/<模型>/<版本>/<原层级>.json

    以前一个样本只有一份结果，重跑就覆盖——换模型重跑一次，旧的当场没了，
    "以前能识别出来的现在还行不行"根本没法回答。现在每份各存各的，谁也不盖谁。
    放在 _runs/ 下面是为了跟原来那份"当前结果"分开，老代码不受影响。
    """
    rel = ai_label_relpath(imu_csv_path)
    inside = os.path.relpath(rel, settings.ai_label_dir)
    return os.path.join(settings.ai_label_dir, "_runs", model_tag, mode or "raw", inside)


def ai_label_relpath(imu_csv_path: str) -> str:
    """AI 预标注 JSON 的 NAS 相对路径：放 data_labeled_ai/ 下，目录结构照搬
    data_raw/ 下面的层级（去掉 data_raw/ 前缀），文件名 = CSV 名 + _ai_label.json。
    不跟原始数据混在一个目录——原始数据只读，标注产物另起一棵树，误删/清理
    标注结果不会碰到原始文件。跟 docs/architecture-proposal.md 里
    ai_label_path 的约定一致。"""
    rel = imu_csv_path.replace("\\", "/")
    if rel.startswith(settings.data_raw_dir + "/"):
        rel = rel[len(settings.data_raw_dir) + 1:]
    return os.path.join(settings.ai_label_dir, os.path.splitext(rel)[0] + "_ai_label.json")


def _label_seconds(segments: dict) -> dict:
    """每个类别的总时长（秒）。

    片段的时间是字符串，格式跟 algo_service 那边一致（到毫秒）。
    解析不了、或者起止倒转的那一段**跳过而不是当成 0 秒**——当成 0 的话，
    一整天的时长会悄悄少一截，而看数字完全正常。

    存秒不存分钟：跨天汇总时先取整会一点点攒出误差。
    """
    out: dict[str, float] = {}
    for lab, items in (segments or {}).items():
        total = 0.0
        for s in items or []:
            a, b = _parse_seg_ts(s.get("start_ts")), _parse_seg_ts(s.get("end_ts"))
            if a is None or b is None or b <= a:
                continue
            total += (b - a).total_seconds()
        out[lab] = round(total, 1)
    return out


def _parse_seg_ts(v):
    if not v:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
        try:
            return datetime.strptime(str(v), fmt)
        except ValueError:
            continue
    return None


async def _record_inference_run(
    sample: Sample, result: dict, relpath: str, *, strict: bool = False
) -> None:
    """把这一份结果登记进 sample_inference_runs，同 (样本, 模型, 版本) 覆盖自己那条。

    索引单独存一张表，是为了后面"选两个模型对比"能直接查，不用去 NAS 上瞎扫目录。
    登记失败不该影响预标注本身——结果 JSON 已经落盘了，大不了这次没记上。

    strict=True 时把异常抛出去：评测跑批要的是"真有结果可对比"，
    登记失败再吞掉的话进度会显示成功、实际上一条都查不到（版本名超长踩过一次）。
    """
    segs = result.get("segments") or {}
    label_counts = {k: len(v or []) for k, v in segs.items()}
    label_seconds = _label_seconds(segs)
    try:
        async with SessionLocal() as db:
            row = (
                await db.execute(
                    select(SampleInferenceRun).where(
                        SampleInferenceRun.sample_id == sample.id,
                        SampleInferenceRun.model_tag == model_tag_of(result.get("model_path")),
                        SampleInferenceRun.mode == str(result.get("mode") or "raw"),
                    )
                )
            ).scalar_one_or_none()
            if row is None:
                row = SampleInferenceRun(
                    sample_id=sample.id,
                    model_tag=model_tag_of(result.get("model_path")),
                    mode=str(result.get("mode") or "raw"),
                    json_path=relpath,
                )
                db.add(row)
            row.model_path = result.get("model_path")
            row.json_path = relpath
            row.n_windows = int(result.get("n_windows") or 0)
            row.n_segments = sum(label_counts.values())
            row.n_candidates = len(result.get("candidates") or [])
            row.missing_seconds = float(result.get("missing_seconds") or 0.0)
            row.label_counts = json.dumps(label_counts, ensure_ascii=False)
            row.label_seconds = json.dumps(label_seconds, ensure_ascii=False)
            await db.commit()
    except Exception:  # noqa: BLE001 记不上不影响预标注本身
        _logger.exception("登记推理结果失败 sample=%s", sample.id)
        if strict:
            raise


async def store_run_only(sample: Sample, result: dict, *, strict: bool = False) -> str:
    """只把这一份结果按 (模型, 版本) 存起来并登记，不动"当前结果"、也不写任何草稿。

    评测跑批用：拿几个模型对同一批数据各跑一遍纯粹是为了对比，不该顺手把
    标注员正在看的草稿换掉——那是两件事。
    """
    ver_rel = versioned_ai_relpath(
        sample.imu_csv_path, model_tag_of(result.get("model_path")), str(result.get("mode") or "raw")
    )
    full = os.path.join(settings.nas_root, ver_rel)

    def _write() -> None:
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)

    await asyncio.to_thread(_write)
    await _record_inference_run(sample, result, ver_rel, strict=strict)
    return ver_rel


async def _store_and_normalize(sample: Sample, result: dict, csv_start: datetime) -> SampleInference:
    """原始 JSON 落盘 NAS，再摊平换算。

    写两份：
      - data_labeled_ai/<原层级>.json —— "这个样本当前的结果"，皮肤联动、
        工作台都读它，路径不变，老代码不受影响
      - data_labeled_ai/_runs/<模型>/<版本>/... —— 按模型和版本各存一份，
        重跑不覆盖，模型对比要用
    """
    relpath = ai_label_relpath(sample.imu_csv_path)
    full_path = os.path.join(settings.nas_root, relpath)
    ver_rel = versioned_ai_relpath(
        sample.imu_csv_path, model_tag_of(result.get("model_path")), str(result.get("mode") or "raw")
    )
    ver_full = os.path.join(settings.nas_root, ver_rel)

    def _write() -> None:
        for path in (full_path, ver_full):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:
                json.dump(result, f, ensure_ascii=False, indent=2)

    await asyncio.to_thread(_write)
    await _record_inference_run(sample, result, ver_rel)
    items, skipped = flatten_segments(result.get("segments") or {}, csv_start)
    cands = flatten_candidates(result.get("candidates") or [], csv_start)
    neg = [c for c in cands if c.reason == NEG_REASONS[0]]
    neg_items: list[PrelabelItem] = []
    if neg:
        # 模型单独训了进食 / 饮水 / 啃 / 舔这些类别，判出来的片段就该是正式片段
        # （工作台「片段」列里待确认），不该掉进「疑似」让人一条条确认。算法服务
        # 的做法是把它们并进「活动」再另给候选（label_service/mining.py），这里
        # 正好反过来：从「活动」里挖出来，标成模型判的类别。
        targets = _neg_targets(items, neg)
        items = _promote_neg_in_memory(items, targets)
        neg_items = [
            PrelabelItem(label_name=lab, start_time_ms=s, end_time_ms=e,
                         confidence=conf if conf is not None else 0.0)
            for lab, s, e, conf in targets
        ]
        cands = [c for c in cands if c.reason != NEG_REASONS[0]]
    return SampleInference(items=items, skipped=skipped, n_windows=int(result.get("n_windows") or 0),
                           ai_label_path=relpath, candidates=cands, neg_items=neg_items)


# 算法服务把负例类别并进哪个类别（label_service 的 MINE_MERGE_TO）
_ACTIVITY_LABEL = "活动"


def _subtract(a: int, b: int, taken: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """[a, b) 去掉 taken 里那些区间后剩下的几段。"""
    pieces = [(a, b)]
    for s, e in taken:
        nxt: list[tuple[int, int]] = []
        for ps, pe in pieces:
            if e <= ps or pe <= s:
                nxt.append((ps, pe))
                continue
            if ps < s:
                nxt.append((ps, min(pe, s)))
            if pe > e:
                nxt.append((max(ps, e), pe))
        pieces = nxt
    return [(s, e) for s, e in pieces if e > s]


def _neg_targets(items: list[PrelabelItem], neg: list[CandidateItem]) -> list[tuple[str, int, int, float | None]]:
    """负例候选真正能写成片段的那几段。

    负例候选可能跟「抓挠」擦边（算法服务只丢一半以上被盖住的），那些边角上模型
    已经判了别的类别，照抄过去会跟已有片段叠在一起，所以先剪掉。
    """
    blocked = [(it.start_time_ms, it.end_time_ms) for it in items if it.label_name != _ACTIVITY_LABEL]
    return [
        (c.label_name, s, e, c.confidence)
        for c in neg
        for s, e in _subtract(c.start_time_ms, c.end_time_ms, blocked)
    ]


def _promote_neg_in_memory(items: list[PrelabelItem],
                           targets: list[tuple[str, int, int, float | None]]) -> list[PrelabelItem]:
    """把负例片段塞进 items，并把盖住那段时间的「活动」剪开。

    不剪的话同一条记录里两段叠着，提交时会被「同一记录内不允许重叠」拦住。
    """
    if not targets:
        return items
    spans = [(s, e) for _, s, e, _ in targets]
    # 「活动」连别的类别也要让开：模型各段本来不重叠，但负例是后加进来的，
    # 万一哪份数据里有叠着的旧片段，剪完不能留重叠
    cut = spans + [(it.start_time_ms, it.end_time_ms) for it in items if it.label_name != _ACTIVITY_LABEL]
    out: list[PrelabelItem] = [it for it in items if it.label_name != _ACTIVITY_LABEL]
    for it in items:
        if it.label_name != _ACTIVITY_LABEL:
            continue
        out += [
            PrelabelItem(label_name=it.label_name, start_time_ms=s, end_time_ms=e, confidence=it.confidence)
            for s, e in _subtract(it.start_time_ms, it.end_time_ms, cut)
        ]
    out += [
        PrelabelItem(label_name=lab, start_time_ms=s, end_time_ms=e,
                     confidence=conf if conf is not None else 0.0)
        for lab, s, e, conf in targets
    ]
    out.sort(key=lambda x: (x.start_time_ms, x.end_time_ms))
    return out



def _safe_device_hz(hz: float | None) -> float | None:
    if hz is None or hz <= 0:
        return None
    if hz >= 40.0:
        return 50.0  # 42~65Hz 抖动或 >100Hz BLE粘包误测，统一归回名义 50Hz
    return float(hz)

async def infer_sample(sample: Sample, mode: str | None = None, mine_neg: bool | None = None) -> SampleInference:
    """单个样本：工作台按钮用。不碰数据库；调用方自己决定怎么存。

    mine_neg=False：不要「模型判成负例类别」的候选（项目里关了这个开关时传）。
    """
    csv_start = await _csv_start_of(sample)
    try:
        if edge_client.is_edge(mode):
            # 端侧服务只有批量接口（端上本来就是一个窗口一个窗口跑的，
            # 没有"单条"这个概念）。包成一条的批。
            # 用 infer_spec，**不自己 model_of 一下**：版本串可能带 `@raw`，
            # 自己拆很容易只拆一半，而漏掉后处理不报错，只是选了
            # 「板上原始」的人拿到的其实是稳定版 v2 的结果
            rows = await edge_client.infer_spec(
                [{"path": sample.imu_csv_path, "sample_id": sample.id,
                  "device_hz": _safe_device_hz(sample.sample_hz)}], mode)
            if not rows or not rows[0].get("ok"):
                raise PrelabelError(
                    f"端侧推理失败：{(rows[0] if rows else {}).get('error') or '没有返回结果'}")
            result = rows[0]["result"]
        elif algo_client.is_srv(mode):
            # 服务端的**另一个模型**。这里必须单独分一支：交给
            # algo_client.infer 的话，`srv:acc3` 不在 raw/stable/viterbi 里，
            # _mode() 会把它**当成没传**、退回默认后处理和默认模型——
            # 而结果存进库里标着 srv:acc3。**没有任何迹象。**
            rows = algo_client.stamp_spec(await algo_client.infer_spec(
                [{"path": sample.imu_csv_path, "sample_id": sample.id,
                  "device_hz": _safe_device_hz(sample.sample_hz)}], mode, mine_neg=mine_neg), mode)
            if not rows or not rows[0].get("ok"):
                raise PrelabelError(
                    f"推理失败：{(rows[0] if rows else {}).get('error') or '没有返回结果'}")
            result = rows[0]["result"]
        else:
            result = await algo_client.infer(
                sample.imu_csv_path, sample_id=sample.id, mode=mode,
                device_hz=_safe_device_hz(sample.sample_hz), mine_neg=mine_neg,
            )
    except (algo_client.AlgoServiceError, edge_client.EdgeServiceError) as e:
        raise PrelabelError(str(e)) from e
    return await _store_and_normalize(sample, result, csv_start)


# ---------------------------------------------------------------- 项目批量 ----


@dataclass
class PrelabelProgress:
    status: str = "idle"  # idle | running | done | cancelled | error
    # 排队中（同时跑的项目数满了，在等前面的）：status 照样是 running，页面照常轮询
    queued: bool = False
    project_id: int = 0
    total: int = 0
    processed: int = 0
    succeeded: int = 0
    skipped: int = 0
    failed: int = 0
    current_task_id: int | None = None
    current_sample_code: str | None = None
    # 最近的处理记录（每个任务一行），前端展示最后几十条就够
    detail: list[str] = field(default_factory=list)
    # AI 类别名在项目标签里找不到对应的，整个批次汇总一次，提示去标签管理里补
    unmatched_labels: list[str] = field(default_factory=list)
    error_message: str | None = None
    started_at: float | None = None
    finished_at: float | None = None
    elapsed_sec: float = 0.0
    estimated_remaining_sec: float | None = None
    # 光等 AI 服务回结果花了多久（不含资格检查/落盘/写库），慢了好判断是哪边的问题
    ai_wait_sec: float = 0.0
    batches_done: int = 0
    # 这一批是用哪个版本、哪个模型跑的。换了模型重跑之后要能对得上——不然历史
    # 记录里两行数字差很多，也说不清是模型变了还是数据变了
    mode: str | None = None
    model_path: str | None = None
    run_kind: str = "primary"  # primary | supplement | neg | candidates

    def tick(self) -> None:
        if self.started_at is None:
            return
        self.elapsed_sec = time.time() - self.started_at
        if self.processed > 0 and self.elapsed_sec > 0:
            rate = self.processed / self.elapsed_sec
            remaining = max(self.total - self.processed, 0)
            self.estimated_remaining_sec = remaining / rate if rate > 0 else None

    def log(self, line: str) -> None:
        self.detail.append(line)
        if len(self.detail) > 60:
            del self.detail[: len(self.detail) - 60]

    def to_dict(self) -> dict:
        # 前端轮询时刷新一下已用时长——tick() 只在一个任务处理完才调，批量走
        # /infer_batch 一次几十个、一分钟才回一批，中间读到的 elapsed_sec 会卡住不动
        if self.status == "running" and self.started_at is not None:
            self.elapsed_sec = time.time() - self.started_at
        return asdict(self)


_progress: dict[int, PrelabelProgress] = {}
_running: set[int] = set()
# 正在跑的时候又来了新任务（比如批量导入又导了一批"AI预标注+人工修改"），先记下来，
# 这一轮跑完接着跑，不丢
_queued: dict[int, list[dict]] = {}
# 点了「取消」的项目。一批已经发给 AI 服务的没法半路撤回（那边进程池在跑），
# 所以是"这一批跑完就停"，不再发下一批——几十秒内会停下来
_cancelled: set[int] = set()


def get_progress(project_id: int) -> PrelabelProgress:
    return _progress.get(project_id) or PrelabelProgress(project_id=project_id)


def is_running(project_id: int) -> bool:
    return project_id in _running


def cancel_project_prelabel(project_id: int) -> bool:
    """请求停止。返回 False = 这个项目本来就没在跑。

    已经发出去的那一批还得等它回来（AI 服务那边进程池正在算，中途撤回只会留下
    一半写一半没写的烂摊子），但排队的后续批次和排在后面的整轮请求会被丢掉。
    """
    if project_id not in _running:
        _queued.pop(project_id, None)
        return False
    _cancelled.add(project_id)
    _queued.pop(project_id, None)
    return True


def _make_step(
    task_ids: list[int] | None = None, overwrite_ai: bool = False, mode: str | None = None,
    keep_human: bool = False, neg_only: bool = False, supplement_only: bool = False,
) -> dict:
    return {
        "task_ids": None if task_ids is None else sorted(set(task_ids)),
        "all": task_ids is None,
        "overwrite_ai": overwrite_ai,
        "mode": mode,
        "keep_human": keep_human,
        "neg_only": neg_only,
        "supplement_only": supplement_only,
    }


async def start_project_prelabel(
    project_id: int, task_ids: list[int] | None = None, overwrite_ai: bool = False, mode: str | None = None,
    keep_human: bool = False, neg_only: bool = False, supplement_only: bool = False,
) -> bool:
    """
    后台开始给项目里的任务做 AI 预标注。task_ids 为空 = 项目下所有符合条件的任务。
    已经在跑则把这批请求排到后面（返回 False 表示"已在跑，已排队"）。
    """
    if project_id in _running:
        _queued.setdefault(project_id, []).append(
            _make_step(task_ids, overwrite_ai, mode, keep_human, neg_only, supplement_only)
        )
        return False
    _running.add(project_id)
    asyncio.create_task(_run(project_id, task_ids, overwrite_ai, mode, keep_human, neg_only, supplement_only))
    return True


async def start_project_prelabel_pipeline(project_id: int, steps: list[dict]) -> bool:
    """按顺序依次跑多步模型流水线（例如 主模型 -> +补漏模型1 -> +补漏模型2）。"""
    if not steps:
        return False
    norm = [
        _make_step(
            task_ids=s.get("task_ids"),
            overwrite_ai=bool(s.get("overwrite_ai", False)),
            mode=s.get("mode"),
            keep_human=bool(s.get("keep_human", False)),
            neg_only=bool(s.get("neg_only", False)),
            supplement_only=bool(s.get("supplement_only", False)),
        )
        for s in steps
    ]
    if project_id in _running:
        _queued.setdefault(project_id, []).extend(norm)
        return False
    first = norm[0]
    if len(norm) > 1:
        _queued.setdefault(project_id, []).extend(norm[1:])
    _running.add(project_id)
    asyncio.create_task(
        _run(
            project_id,
            None if first["all"] else first["task_ids"],
            first["overwrite_ai"],
            first["mode"],
            first["keep_human"],
            first["neg_only"],
            first["supplement_only"],
        )
    )
    return True


_slots: asyncio.Semaphore | None = None


def _project_slots() -> asyncio.Semaphore:
    global _slots
    if _slots is None:
        _slots = asyncio.Semaphore(max(1, settings.prelabel_max_projects))
    return _slots


async def _run(project_id: int, task_ids: list[int] | None, overwrite_ai: bool, mode: str | None = None,
               keep_human: bool = False, neg_only: bool = False, supplement_only: bool = False) -> None:
    progress = PrelabelProgress(status="running", project_id=project_id, started_at=time.time())
    _progress[project_id] = progress
    slots = _project_slots()
    if slots.locked():
        progress.queued = True
        progress.log(f"排队中：同时最多 {settings.prelabel_max_projects} 个项目在跑 AI 预标注，前面的跑完就轮到")
    await slots.acquire()
    progress.queued = False
    progress.started_at = time.time()
    # 流水线（主模型 -> 辅补漏1 -> 辅补漏2）每一步单独记一条：以前只在全部跑完时记一条，
    # 记的还是最后一步的模型，项目列表就把最后那个辅模型当成「主」、前面的主/辅都看不到（2026-12-10）
    step_base = _step_base(progress)
    try:
        while True:
            step_base = _step_base(progress)
            async with SessionLocal() as db:
                progress.run_kind = "supplement" if supplement_only else ("neg" if neg_only else ("candidates" if keep_human else "primary"))
                await _run_project(db, project_id, task_ids, overwrite_ai, progress, mode, keep_human, neg_only, supplement_only)
            if project_id in _cancelled:
                break
            qlist = _queued.get(project_id)
            if not qlist:
                _queued.pop(project_id, None)
                break
            nxt = qlist.pop(0)
            if not qlist:
                _queued.pop(project_id, None)
            await _record_run(_step_view(progress, step_base, "done"))
            # 切到下一阶段模型前重置 model_path/mode，避免沿用上一阶段的模型信息
            progress.mode = nxt.get("mode")
            progress.model_path = None
            task_ids = None if nxt.get("all") else sorted(nxt.get("task_ids") or [])
            overwrite_ai = bool(nxt.get("overwrite_ai", False))
            mode = nxt.get("mode")
            keep_human = bool(nxt.get("keep_human", False))
            neg_only = bool(nxt.get("neg_only", False))
            supplement_only = bool(nxt.get("supplement_only", False))
        progress.status = "cancelled" if project_id in _cancelled else "done"
    except Exception as exc:  # noqa: BLE001 后台任务异常不能让进程崩
        progress.status = "error"
        progress.error_message = f"{type(exc).__name__}: {exc}"
    finally:
        if progress.status == "running":
            progress.status = "cancelled"
        progress.tick()
        progress.finished_at = time.time()
        progress.current_task_id = None
        progress.current_sample_code = None
        _running.discard(project_id)
        _cancelled.discard(project_id)
        slots.release()
        await _record_run(_step_view(progress, step_base, progress.status))


def _step_base(p: PrelabelProgress) -> tuple:
    return (p.total, p.succeeded, p.skipped, p.failed, p.ai_wait_sec, p.batches_done, time.time())


def _step_view(p: PrelabelProgress, base: tuple, status: str) -> PrelabelProgress:
    """流水线里某一步的数字：计数在整条流水线上是累加的，减掉这一步开始时的值。"""
    import copy
    t0, s0, sk0, f0, w0, b0, ts0 = base
    v = copy.copy(p)
    v.detail = list(p.detail)
    v.unmatched_labels = list(p.unmatched_labels)
    v.total, v.succeeded, v.skipped, v.failed = p.total - t0, p.succeeded - s0, p.skipped - sk0, p.failed - f0
    v.ai_wait_sec, v.batches_done = p.ai_wait_sec - w0, p.batches_done - b0
    v.elapsed_sec = max(0.0, time.time() - ts0)
    v.status = status
    return v


async def _record_run(progress: PrelabelProgress) -> None:
    """
    跑完把这一次的总耗时/数量记进 audit_logs（重启也不丢），项目页能查历史，
    以后觉得慢了可以拿着具体数字去看是 AI 服务慢还是这边写库慢。
    """
    summary = {
        "status": progress.status,
        "total": progress.total,
        "succeeded": progress.succeeded,
        "skipped": progress.skipped,
        "failed": progress.failed,
        "elapsed_sec": round(progress.elapsed_sec, 1),
        "ai_wait_sec": round(progress.ai_wait_sec, 1),
        "batches": progress.batches_done,
        "batch_size": settings.algo_infer_batch_size,
        "mode": progress.mode,
        "model_path": progress.model_path,
        "run_kind": progress.run_kind,
        "avg_sec_per_task": round(progress.elapsed_sec / progress.succeeded, 2) if progress.succeeded else None,
        "unmatched_labels": progress.unmatched_labels,
        "error_message": progress.error_message,
    }
    # **失败原因要进这行日志。**
    #
    # 原来只有 failed 这个计数，原因全在 progress.detail 里——那个要开项目页
    # 才看得到。于是日志上看到的是"failed: 303"，一个纯数字，谁也不知道
    # 是路径不对、CSV 列名不认、还是模型配错了。查起来只能靠猜。
    #
    # 只取前几条、去重：303 个失败通常是同一个原因，全打出来是刷屏。
    if progress.failed:
        seen, reasons = set(), []
        for line in progress.detail:
            if "失败" not in line and "存不下" not in line:
                continue
            # 去掉前面的"任务 #123 xxx："，只留原因——不然去重永远去不掉
            why = line.split("：", 1)[-1].strip()
            if why in seen:
                continue
            seen.add(why)
            reasons.append(why)
            if len(reasons) >= 3:
                break
        summary["failure_reasons"] = reasons
        summary["distinct_failures"] = len(seen)
    _logger.info("project %s ai_prelabel finished: %s", progress.project_id, json.dumps(summary, ensure_ascii=False))
    try:
        async with SessionLocal() as db:
            db.add(
                AuditLog(
                    user_id=None,
                    action="project.ai_prelabel",
                    target_type="project",
                    target_id=progress.project_id,
                    detail=json.dumps(summary, ensure_ascii=False),
                )
            )
            await db.commit()
    except Exception:  # noqa: BLE001 记录失败不影响主流程
        _logger.exception("failed to record ai_prelabel run for project %s", progress.project_id)


async def list_run_history(db: AsyncSession, project_id: int, limit: int = 10) -> list[dict]:
    rows = (
        await db.execute(
            select(AuditLog)
            .where(AuditLog.action == "project.ai_prelabel", AuditLog.target_id == project_id)
            .order_by(AuditLog.id.desc())
            .limit(limit)
        )
    ).scalars().all()
    out: list[dict] = []
    for r in rows:
        try:
            detail = json.loads(r.detail or "{}")
        except ValueError:
            detail = {}
        out.append({"id": r.id, "finished_at": r.created_at.isoformat() if r.created_at else None, **detail})
    # 兜底：若批量预标注中途被重启/中断，audit_logs 还没写入完成记录；
    # 从 sample_inference_runs 按模型汇总回补，避免项目里明明有 AI 片段却查不到跑过什么模型
    if not out:
        from sqlalchemy import func
        total_tasks = (
            await db.execute(select(func.count(Task.id)).where(Task.project_id == project_id))
        ).scalar_one() or 0
        run_rows = (
            await db.execute(
                select(
                    SampleInferenceRun.model_tag,
                    func.count(func.distinct(Task.id)),
                    func.min(SampleInferenceRun.created_at),
                    func.max(SampleInferenceRun.created_at),
                )
                .join(Task, Task.sample_id == SampleInferenceRun.sample_id)
                .where(Task.project_id == project_id)
                .group_by(SampleInferenceRun.model_tag)
                .order_by(func.max(SampleInferenceRun.created_at).desc())
                .limit(limit)
            )
        ).all()
        for idx, (mtag, cnt, tmin, tmax) in enumerate(run_rows, start=1):
            elapsed = round((tmax - tmin).total_seconds(), 1) if (tmin and tmax) else 0.0
            out.append({
                "id": -idx,
                "finished_at": tmax.isoformat() if tmax else None,
                "status": "done" if (total_tasks and cnt >= total_tasks) else "interrupted",
                "total": total_tasks or cnt,
                "succeeded": cnt,
                "skipped": 0,
                "failed": 0,
                "elapsed_sec": elapsed,
                "ai_wait_sec": None,
                "mode": None,
                "model_path": mtag,
                "avg_sec_per_task": round(elapsed / cnt, 2) if (cnt and elapsed > 0) else None,
                "error_message": None if (total_tasks and cnt >= total_tasks) else f"仅完成 {cnt}/{total_tasks}（中途被中断，未写入完整批次日志）",
            })
    return out


@dataclass
class _Prepared:
    """通过了资格检查、等着发给 AI 的一个任务。"""

    task: Task
    sample: Sample
    record: AnnotationRecord | None
    old_ai_items: list[AnnotationLabelItem]
    csv_start: datetime
    # 有人工标注的任务：片段一条不动，只把这次跑出来的疑似片段补进去
    candidates_only: bool = False
    # 只换这几种来源的候选（「只补负例片段」= NEG_REASONS）；None = 全部预标注来源
    only_reasons: tuple[str, ...] | None = None
    # 补充漏检模式：保留所有旧 AI 片段和人工片段，只补不重叠的前景行为和疑似片段
    supplement_only: bool = False


async def _run_project(
    db: AsyncSession,
    project_id: int,
    task_ids: list[int] | None,
    overwrite_ai: bool,
    progress: PrelabelProgress,
    mode: str | None = None,
    keep_human: bool = False,
    neg_only: bool = False,
    supplement_only: bool = False,
) -> None:
    # 只处理还在标注员手里之前的任务：待认领 / 标注中。已提交、已通过、被驳回的
    # 都是有人工介入过的成品或半成品，批量覆盖会把人家的活儿冲掉。
    query = select(Task).where(
        Task.project_id == project_id, Task.status.in_([TaskStatus.PENDING_ASSIGN, TaskStatus.IN_PROGRESS])
    )
    if task_ids is not None:
        query = query.where(Task.id.in_(task_ids))
    tasks = (await db.execute(query.order_by(Task.id))).scalars().all()
    if neg_only:
        progress.log("只补负例片段（模型判成进食 / 饮水 / 啃 / 舔…的片段）直接写成 AI 片段（待确认），"
                     "草稿里对应时间的「活动」剪掉；别的片段、别的候选一条不动。"
                     "选的模型没单独训这些类别的话，什么都不会写")

    # 项目一个标签都没有（建项目时没选标签模板）：先克隆一套，不然模型的片段全被丢掉
    from app.models.project import Project as _Project
    from app.services.label_fallback import ensure_project_labels
    _proj = await db.get(_Project, project_id)
    if _proj is not None:
        src = await ensure_project_labels(db, _proj)
        if src:
            await db.commit()
            progress.log(f"这个项目还没有标签，已从「{src}」复制了一套")
    # 项目开关：模型判成负例类别（进食 / 饮水 / 嗅闻 / 啃…）的片段要不要输出成候选。
    # 开着（默认）web 上能顺手补负例标注；关掉就只有抓挠这些主类别，端侧不需要负例
    _mine_neg = bool(_proj.model_neg) if _proj is not None else True

    labels = (
        (
            await db.execute(
                select(LabelDefinition).where(
                    LabelDefinition.project_id == project_id, LabelDefinition.is_active.is_(True)
                )
            )
        )
        .scalars()
        .all()
    )
    # AI 的类别名按显示名匹配，退一步按 code
    by_name: dict[str, int] = {}
    for l in labels:
        by_name.setdefault(l.display_name, l.id)
    for l in labels:
        by_name.setdefault(l.code, l.id)

    progress.total += len(tasks)
    unmatched: set[str] = set(progress.unmatched_labels)

    size = max(1, settings.algo_infer_batch_size)
    chunks = [tasks[i : i + size] for i in range(0, len(tasks), size)]
    for ci, chunk in enumerate(chunks):
        # 取消只在批与批之间生效：一批已经发出去了就等它回来，不然会留下
        # 一半写进草稿一半没写的烂摊子
        if project_id in _cancelled:
            progress.log(f"已取消，剩下 {len(chunks) - ci} 批没跑")
            break
        progress.current_task_id = None
        progress.current_sample_code = f"第 {ci + 1}/{len(chunks)} 批（{len(chunk)} 个并行）"

        # 1) 资格检查 + 读 CSV 起点时间（本地磁盘 IO，几个一起读）
        prepared: list[_Prepared] = []
        for task in chunk:
            sample = await db.get(Sample, task.sample_id)
            code = sample.sample_code if sample else f"sample#{task.sample_id}"
            try:
                p = await _prepare(db, task, sample, overwrite_ai, keep_human, neg_only, supplement_only)
            except PrelabelError as e:
                progress.failed += 1
                progress.processed += 1
                progress.log(f"任务 #{task.id} {code}：失败 {e}")
                continue
            if isinstance(p, str):
                progress.skipped += 1
                progress.processed += 1
                progress.log(f"任务 #{task.id} {code}：跳过（{p}）")
                continue
            prepared.append(p)
        progress.tick()
        if not prepared:
            continue

        # 2) 一整批发给 AI 服务并行跑。
        # 等 AI 的这几十秒到几分钟里不能占着数据库连接——一个批量任务占一条、
        # 几个项目同时跑就能把连接池耗光，然后连登录都 503（踩过）。close() 之后
        # 这个 session 下次用到时会自己重新拿连接，不影响后面的写库。
        await db.close()
        try:
            t0 = time.time()
            # 每份文件带上自己的采样率：这批里可能同时有 16Hz 的旧数据和
            # 50Hz 的新数据，用一个全局值去处理，其中一种必然是错的
            batch = [
                {
                    "path": p.sample.imu_csv_path,
                    "sample_id": p.sample.id,
                    "device_hz": _safe_device_hz(p.sample.sample_hz),
                }
                for p in prepared
            ]
            # 版本可以是 algo_service 的 mode（raw/stable/viterbi），也可以是
            # 端侧模型（edge:<标签>）。后者跑的是烧进项圈的那份 C——
            # 铺出来的草稿就是设备实际会报的东西。
            # 走 dispatch_batch，两个分支都在它里面——这里自己分一次的话，
            # 端侧那支很容易漏掉版本串里的 `@后处理`（最初就是这么漏的）
            results = await edge_client.dispatch_batch(batch, mode, mine_neg=None if _mine_neg else False)
            progress.ai_wait_sec += time.time() - t0
            progress.batches_done += 1
        except (algo_client.AlgoServiceError, edge_client.EdgeServiceError) as e:
            progress.ai_wait_sec += time.time() - t0
            for p in prepared:
                progress.failed += 1
                progress.processed += 1
                progress.log(f"任务 #{p.task.id} {p.sample.sample_code}：失败 {e}")
            progress.tick()
            continue
        by_sample: dict[int, dict] = {}
        for r in results:
            if isinstance(r, dict) and r.get("sample_id") is not None:
                by_sample[int(r["sample_id"])] = r
            # AI 服务回的模型/版本在 result 里面，不在这一层——之前直接读外层，
            # 拿到的永远是 None，历史记录那一列就一直是「—」
            payload = r.get("result") if isinstance(r, dict) else None
            if isinstance(payload, dict):
                progress.model_path = progress.model_path or payload.get("model_path")
                progress.mode = progress.mode or payload.get("mode")

        # 3) 逐个写库
        for p in prepared:
            code = p.sample.sample_code
            r = by_sample.get(p.sample.id)
            try:
                if r is None:
                    raise PrelabelError("AI 服务没有返回这个样本的结果")
                if not r.get("ok"):
                    raise PrelabelError(str(r.get("error") or "AI 服务处理失败"))
                inf = await _store_and_normalize(p.sample, r.get("result") or {}, p.csv_start)
                _res_mp = (r.get("result") or {}).get("model_path") or progress.model_path
                _mlbl = _short_model_label(mode or progress.mode, _res_mp)
                outcome = await _apply(db, p, inf, by_name, unmatched, ai_model_label=_mlbl)
                if outcome is None:
                    progress.succeeded += 1
                    if p.only_reasons == NEG_REASONS:
                        progress.log(f"任务 #{p.task.id} {code}：片段没动，只补了负例片段（进食 / 饮水 / 啃 / 舔…）")
                    elif p.candidates_only:
                        progress.log(f"任务 #{p.task.id} {code}：有人工标注，片段没动，只补了疑似片段")
                else:
                    progress.skipped += 1
                    progress.log(f"任务 #{p.task.id} {code}：跳过（{outcome}）")
            except PrelabelError as e:
                await db.rollback()
                progress.failed += 1
                progress.log(f"任务 #{p.task.id} {code}：失败 {e}")
            except Exception as e:  # noqa: BLE001 单个任务出错不影响后面的
                await db.rollback()
                progress.failed += 1
                progress.log(f"任务 #{p.task.id} {code}：失败 {type(e).__name__}: {e}")
            progress.processed += 1
            progress.unmatched_labels = sorted(unmatched)
            progress.tick()


async def _prepare(db: AsyncSession, task: Task, sample: Sample | None, overwrite_ai: bool,
                   keep_human: bool = False, neg_only: bool = False, supplement_only: bool = False) -> _Prepared | str:
    """资格检查。返回 _Prepared = 可以跑；返回字符串 = 跳过原因。"""
    if sample is None:
        raise PrelabelError("样本不存在")

    record = (
        await db.execute(
            select(AnnotationRecord).where(AnnotationRecord.task_id == task.id, AnnotationRecord.round_no == task.round_no)
        )
    ).scalar_one_or_none()
    existing: list[AnnotationLabelItem] = []
    if record is not None:
        existing = list(
            (await db.execute(select(AnnotationLabelItem).where(AnnotationLabelItem.annotation_record_id == record.id)))
            .scalars()
            .all()
        )
    if supplement_only:
        # 补充漏检模式：已有旧 AI / 人工片段一律保留，只补新模型多检出的不重叠行为；空任务正常完整写入
        csv_start = await _csv_start_of(sample)
        return _Prepared(task=task, sample=sample, record=record, old_ai_items=existing, csv_start=csv_start,
                         supplement_only=True)
    if neg_only:
        # 只补负例片段：别的片段一律不碰，只把「模型判成负例」的那几段写成 AI 片段
        # （草稿里对应的「活动」剪开，见 _promote_neg_to_draft），并清掉以前写的 model_neg 候选
        csv_start = await _csv_start_of(sample)
        return _Prepared(task=task, sample=sample, record=record, old_ai_items=existing, csv_start=csv_start,
                         candidates_only=True, only_reasons=NEG_REASONS)
    if any(i.source_type == LabelItemSource.human_added or i.is_modified or i.ai_confirmed for i in existing):
        if not keep_human:
            return "已有人工标注/确认过的片段，不覆盖"
        # 片段一条不碰（人工的、没人动过的 AI 片段都留着），只补疑似片段
        csv_start = await _csv_start_of(sample)
        return _Prepared(task=task, sample=sample, record=record, old_ai_items=existing, csv_start=csv_start,
                         candidates_only=True)
    if existing and not overwrite_ai:
        return "已有 AI 片段"

    csv_start = await _csv_start_of(sample)
    return _Prepared(task=task, sample=sample, record=record, old_ai_items=existing, csv_start=csv_start)


async def _display_names(db: AsyncSession, items: list[AnnotationLabelItem]) -> dict[int, str]:
    ids = {i.label_id for i in items}
    if not ids:
        return {}
    return dict((await db.execute(
        select(LabelDefinition.id, LabelDefinition.display_name).where(LabelDefinition.id.in_(ids))
    )).all())


async def _cut_activity(db: AsyncSession, activity: list[AnnotationLabelItem], a: int, b: int) -> None:
    """从 AI 生成的「活动」片段里挖掉 [a, b)，两边剩下的各留一条。

    负例类别在算法服务里是并进「活动」的（label_service/mining.py），写回草稿时
    要把那段时间改标成负例类别。不挖的话草稿里两段叠着，提交会被「同一记录内
    时间不允许重叠」拦住。
    """
    for it in list(activity):
        s, e = it.start_time_ms, it.end_time_ms
        if e <= a or b <= s:
            continue
        activity.remove(it)
        from sqlalchemy import inspect as sa_inspect
        st = sa_inspect(it)
        if st.persistent:
            await db.delete(it)
        elif st.pending:
            db.expunge(it)
        for ns, ne in ((s, min(e, a)), (max(s, b), e)):
            if ne <= ns:
                continue
            new = AnnotationLabelItem(
                annotation_record_id=it.annotation_record_id, label_id=it.label_id,
                start_time_ms=ns, end_time_ms=ne,
                source_type=LabelItemSource.ai_generated, is_modified=False,
                ai_confidence=it.ai_confidence, ai_model_label=it.ai_model_label, ai_confirmed=False,
                ai_label_id=it.ai_label_id, ai_start_ms=ns, ai_end_ms=ne,
            )
            db.add(new)
            activity.append(new)


async def _promote_neg_to_draft(
    db: AsyncSession, p: _Prepared, neg_items: list[PrelabelItem], by_name: dict[str, int], unmatched: set[str],
    ai_model_label: str | None = None,
) -> list[AnnotationLabelItem]:
    """把负例片段（进食 / 饮水 / 啃 / 舔…）写进草稿，返回新加的片段。

    只在「片段一条不动、只补负例」这条路上用——整份重写的路径直接写 inf.items。
    跟已有同类片段重叠的不写（重跑时不叠一层）；人工确认过 / 改过的片段一概不碰，
    负例跟它们重叠时跳过这一条。
    """
    record = p.record
    if record is None:
        record = AnnotationRecord(task_id=p.task.id, round_no=p.task.round_no, source_type=RecordSourceType.ai_revised)
        db.add(record)
        await db.flush()
        p.record = record
        if p.task.task_type != TaskType.ai_assisted:
            p.task.task_type = TaskType.ai_assisted
    names = await _display_names(db, p.old_ai_items)
    activity = [
        i for i in p.old_ai_items
        if names.get(i.label_id) == _ACTIVITY_LABEL and i.source_type == LabelItemSource.ai_generated
        and not i.is_modified and not i.ai_confirmed and not i.uncertain
    ]
    # 除了「活动」，别的片段一概不能盖：人工标的、AI 判的抓挠、重跑之前写下的
    # 负例片段都算。负例跟它们叠着就跳过那一段（重跑因此不会叠出第二层）
    blocked = [(i.start_time_ms, i.end_time_ms) for i in p.old_ai_items if i not in activity]
    added: list[AnnotationLabelItem] = []
    for it in neg_items:
        label_id = model_label_alias.resolve(it.label_name, by_name)
        if label_id is None:
            unmatched.add(it.label_name)
            continue
        for a, b in _subtract(it.start_time_ms, it.end_time_ms, blocked):
            await _cut_activity(db, activity, a, b)
            row = AnnotationLabelItem(
                annotation_record_id=record.id, label_id=label_id,
                start_time_ms=a, end_time_ms=b,
                source_type=LabelItemSource.ai_generated, is_modified=False,
                ai_confidence=it.confidence, ai_model_label=ai_model_label, ai_confirmed=False,
                ai_label_id=label_id, ai_start_ms=a, ai_end_ms=b, created_by=None,
            )
            db.add(row)
            added.append(row)
    return added


_BG_LABELS = {"活动", "静止/休息", "静止", "睡觉", "未佩戴"}


async def _supplement_to_draft(
    db: AsyncSession, p: _Prepared, items: list[PrelabelItem], by_name: dict[str, int], unmatched: set[str],
    ai_model_label: str | None = None,
) -> list[AnnotationLabelItem]:
    """补充漏检模式：保留所有已有人工片段与旧 AI 片段，只把新模型预测到的、
    与已有非背景片段完全不重叠的前景行为（抓挠/舔/啃/甩头/进食/饮水…）切开背景插入。"""
    record = p.record
    if record is None:
        record = AnnotationRecord(task_id=p.task.id, round_no=p.task.round_no, source_type=RecordSourceType.ai_revised)
        db.add(record)
        await db.flush()
        p.record = record
    names = await _display_names(db, p.old_ai_items)
    id_to_name = {v: k for k, v in by_name.items()}
    bg_items = [
        i for i in p.old_ai_items
        if names.get(i.label_id) in _BG_LABELS
        and i.source_type == LabelItemSource.ai_generated
        and not i.is_modified and not i.ai_confirmed and not i.uncertain
    ]
    bg_set = set(bg_items)
    # 保护范围：所有人工片段 + 所有旧模型判出的前景行为（如 #83 的抓挠/舔/啃等）
    protected: list[tuple[int, int]] = [
        (i.start_time_ms, i.end_time_ms) for i in p.old_ai_items if i not in bg_set
    ]
    added: list[AnnotationLabelItem] = []
    for it in items:
        label_id = model_label_alias.resolve(it.label_name, by_name)
        if label_id is None:
            unmatched.add(it.label_name)
            continue
        disp = id_to_name.get(label_id, it.label_name)
        if disp in _BG_LABELS:
            continue
        s, e = it.start_time_ms, it.end_time_ms
        # 与已有旧 AI 或人工片段有任何重叠 → 直接跳过，不重复叠加、不产生碎边
        if any(s < pe and e > ps for ps, pe in protected):
            continue
        await _cut_activity(db, bg_items, s, e)
        row = AnnotationLabelItem(
            annotation_record_id=record.id, label_id=label_id,
            start_time_ms=s, end_time_ms=e,
            source_type=LabelItemSource.ai_generated, is_modified=False,
            ai_confidence=it.confidence, ai_model_label=ai_model_label, ai_confirmed=False,
            ai_label_id=label_id, ai_start_ms=s, ai_end_ms=e, created_by=None,
        )
        db.add(row)
        added.append(row)
        protected.append((s, e))
    return added


async def _apply(
    db: AsyncSession, p: _Prepared, inf: SampleInference, by_name: dict[str, int], unmatched: set[str],
    ai_model_label: str | None = None,
) -> str | None:
    """把一个样本的推理结果写进任务草稿。返回 None = 成功；字符串 = 跳过原因。"""
    if p.supplement_only and p.old_ai_items:
        # 已有草稿（旧模型 AI 和/或人工标注）：只补漏检的新前景行为 + 追加不重叠的新疑似片段
        await _supplement_to_draft(db, p, inf.items, by_name, unmatched, ai_model_label=ai_model_label)
        await db.flush()
        existing = list((await db.execute(
            select(AnnotationLabelItem).where(AnnotationLabelItem.annotation_record_id == p.record.id)
        )).scalars().all()) if p.record is not None else p.old_ai_items
        await replace_candidates(db, p.task, inf.candidates, existing_items=existing, append_only=True, ai_model_label=ai_model_label)
        if p.task.task_type != TaskType.ai_assisted:
            p.task.task_type = TaskType.ai_assisted
        await db.commit()
        return None
    if p.candidates_only:
        # 片段一条不动：只换没判的疑似片段。负例片段（进食 / 饮水 / 啃 / 舔…）
        # 要写成正式片段——那几段在草稿里是「活动」，得先把那段时间剪掉
        if inf.neg_items:
            await _promote_neg_to_draft(db, p, inf.neg_items, by_name, unmatched, ai_model_label=ai_model_label)
        existing = p.old_ai_items
        if p.record is not None:
            # 重新读一遍：刚写的负例片段要算进「已占用的时间段」，剪掉的「活动」
            # 也不该再拿去挡候选
            await db.flush()
            existing = list((await db.execute(
                select(AnnotationLabelItem).where(AnnotationLabelItem.annotation_record_id == p.record.id)
            )).scalars().all())
        await replace_candidates(db, p.task, inf.candidates, existing_items=existing, reasons=p.only_reasons, ai_model_label=ai_model_label)
        await db.commit()
        return None
    record = p.record
    if record is None:
        record = AnnotationRecord(task_id=p.task.id, round_no=p.task.round_no, source_type=RecordSourceType.ai_revised)
        db.add(record)
        await db.flush()
    else:
        # 只有纯 AI 的旧片段才会走到这里（_prepare 已经把有人工痕迹的都拦住了），整批换新
        for i in p.old_ai_items:
            await db.delete(i)
        await db.flush()

    written = 0
    for it in inf.items:
        # 按名字找不到时再查别名表：模型的类别名是训练那张重映射表定的，
        # 跟标注模板早就分叉了（模型说「睡觉」，模板里叫「静止/休息」）。
        # 不查的话那些片段被静默丢掉——实测一整夜的「睡觉」一段没进来，
        # 工作台上就是一个 58.9 分钟的「未预测片段」
        label_id = model_label_alias.resolve(it.label_name, by_name)
        if label_id is None:
            unmatched.add(it.label_name)
            continue
        db.add(
            AnnotationLabelItem(
                annotation_record_id=record.id,
                label_id=label_id,
                start_time_ms=it.start_time_ms,
                end_time_ms=it.end_time_ms,
                source_type=LabelItemSource.ai_generated,
                is_modified=False,
                ai_confidence=it.confidence,
                ai_model_label=ai_model_label,
                ai_confirmed=False,
                ai_label_id=label_id,
                ai_start_ms=it.start_time_ms,
                ai_end_ms=it.end_time_ms,
                created_by=None,
            )
        )
        written += 1

    await replace_candidates(db, p.task, inf.candidates)
    p.sample.ai_label_path = inf.ai_label_path
    # 建任务时选的是"从零标注"，批量跑完 AI 之后实际上就是 AI 预标注+人工修改了，
    # 类型跟着改过来，导出时才会落到 ai_revised 那个目录
    if p.task.task_type != TaskType.ai_assisted:
        p.task.task_type = TaskType.ai_assisted
    await db.commit()
    if written == 0 and inf.items:
        return "AI 类别名跟项目标签全对不上，一段都没写入"
    # 模型跑了窗口、却一条片段都没给。一个小时里总有静止或活动，真实情况下几乎
    # 不可能——多半是算法服务那边的配置/后处理出了问题。**必须喊出来**：以前这种
    # 情况照样算"成功"，2026-09-23 项目 196 就是 437 个任务全空、界面上还显示
    # 「上次 AI 预标注：437 个」，看着像模型什么都没认出来
    if not inf.items and inf.n_windows > 0:
        return (f"模型跑了 {inf.n_windows} 个窗口却一条片段都没给——多半是算法服务的配置或后处理"
                f"出了问题，不是模型真没认出来（「疑似抓挠」候选照常写了）")
    return None


def _parse_model_and_postproc(mode: str | None, model_path: str | None) -> tuple[str, str, str]:
    """返回 (简短徽章文本如 '#83·严' / 'RF·齐', 模型全称, 后处理全称)。"""
    import os as _os
    import re as _re
    m = (mode or "").strip()
    mp = (model_path or "").strip()
    base = _os.path.basename(mp) if mp else ""

    # 1) 解析后处理（@后面的部分，或整个 mode 本身）
    pp_key = ""
    if "@" in m:
        pp_key = m.split("@", 1)[1].strip()
    elif not m.startswith(("srv:", "edge:")):
        pp_key = m
    else:
        pp_key = "viterbi"  # srv:trainXX 不带 @ 默认走稳定版v2

    pp_map = {
        "stable": ("稳1", "稳定版 v1"),
        "viterbi": ("v2", "稳定版 v2"),
        "viterbi_strict": ("严", "稳定版 v2·抓挠严格"),
        "strict": ("严", "稳定版 v2·抓挠严格"),
        "viterbi_precise": ("齐", "稳定版 v2·起止对齐"),
        "viterbi_noshake": ("去抖", "稳定版 v2·去抖"),
        "raw": ("原", "调试版（无后处理）"),
        "board": ("板", "板端后处理"),
    }
    pp_short, pp_full = pp_map.get(pp_key, (pp_key[:4] if pp_key else "v2", pp_key or "稳定版 v2"))

    # 2) 解析模型简称与全称
    mt = _re.search(r"train(\d+)", m) or _re.search(r"train(\d+)", mp)
    if mt:
        m_short = f"#{mt.group(1)}"
        m_full = f"训练 #{mt.group(1)}"
    elif base.endswith(".edge") or m.startswith("edge:"):
        bl = base.lower()
        if "cnn" in bl:
            m_short, m_full = "端CNN", f"端侧 CNN ({base})"
        elif "rf" in bl:
            m_short, m_full = "端RF", f"端侧 RF ({base})"
        else:
            m_short = "端侧"
            m_full = f"端侧 ({base or m})"
    elif "rf" in base.lower():
        m_short, m_full = "RF", "默认 RF"
    elif "xgb" in base.lower():
        m_short, m_full = "XGB", "默认 XGB"
    elif "cnn" in base.lower():
        m_short, m_full = "CNN", "默认 CNN"
    elif m.startswith("srv:"):
        raw_n = m[4:].split("@")[0]
        m_short, m_full = raw_n[:8], raw_n
    else:
        m_short, m_full = "默认", "默认模型"

    return f"{m_short}·{pp_short}", m_full, pp_full


def _short_model_label(mode: str | None, model_path: str | None) -> str:
    return _parse_model_and_postproc(mode, model_path)[0]


async def summarize_project_models(db: AsyncSession, project_ids: list[int]) -> dict[int, dict]:
    """汇总每个项目用过的主模型与辅助(补漏/负例/疑似)模型，供项目列表「项目名」下方一眼展示。"""
    import os as _os
    from collections import defaultdict
    from sqlalchemy import text as _text

    if not project_ids:
        return {}

    # Load model_versions lookup so tooltips show real model_type / model_version / note instead of generic "dl_cnn_best.pt"
    mv_rows = (
        await db.execute(
            _text("SELECT id, algo_job_id, model_type, model_version, model_path, note FROM model_versions")
        )
    ).fetchall()
    mv_by_path: dict[str, tuple] = {}
    mv_by_id: dict[int, tuple] = {}
    mv_by_job: dict[int, tuple] = {}
    for mid, ajid, mtype, mver, mpath, mnote in mv_rows:
        info = (mid, mtype or "", mver or "", (mnote or "").strip())
        mv_by_id[int(mid)] = info
        if ajid is not None:
            try:
                mv_by_job[int(ajid)] = info
            except Exception:
                pass
        if mpath:
            mv_by_path[str(mpath)] = info

    def _enrich_model(mode_s, mp_s, m_full_s):
        import re as _re
        info = mv_by_path.get(str(mp_s or ""))
        if not info and mode_s:
            mm = _re.search(r"train(\d+)", str(mode_s))
            if mm:
                num = int(mm.group(1))
                info = mv_by_job.get(num) or mv_by_id.get(num)
        if not info and mp_s:
            mm = _re.search(r"__job(\d+)", str(mp_s))
            if mm:
                info = mv_by_job.get(int(mm.group(1)))
        if info:
            _, mtype, mver, mnote = info
            full_name = f"{m_full_s} · {mtype}" if mtype and mtype not in (m_full_s or "") else m_full_s
            if mver and mver not in (full_name or ""):
                full_name = f"{full_name} ({mver})"
            short_note = (mnote[:36] + "…") if len(mnote) > 36 else mnote
            return full_name, (short_note or mver or mtype or None)
        bf = _os.path.basename(mp_s) if mp_s else None
        return m_full_s, (None if bf == "dl_cnn_best.pt" else bf)

    rows = (
        await db.execute(
            select(AuditLog)
            .where(AuditLog.action == "project.ai_prelabel", AuditLog.target_id.in_(project_ids))
            .order_by(AuditLog.id.asc())
        )
    ).scalars().all()

    by_pid: dict[int, list[dict]] = defaultdict(list)
    for r in rows:
        pid = r.target_id
        if pid is None:
            continue
        try:
            d = json.loads(r.detail or "{}")
        except ValueError:
            d = {}
        succ = int(d.get("succeeded") or 0)
        if succ <= 0:
            continue
        mode = d.get("mode")
        mp = d.get("model_path")
        lbl, m_full, pp_full = _parse_model_and_postproc(mode, mp)
        m_full, m_desc = _enrich_model(mode, mp, m_full)
        by_pid[pid].append({
            "label": lbl,
            "model_full": m_full,
            "postproc": pp_full,
            "mode": mode,
            "model_file": m_desc,
            "run_kind": d.get("run_kind"),
            "succeeded": succ,
            "total": int(d.get("total") or 0),
            "at": r.created_at.strftime("%m-%d %H:%M") if r.created_at else None,
        })

    # Fallback to sample_inference_runs for projects without audit_logs
    missing = [pid for pid in project_ids if pid not in by_pid]
    if missing:
        placeholders = ",".join(str(int(x)) for x in missing)
        fb = (
            await db.execute(
                _text(f"""
                    SELECT t.project_id, r.model_tag, r.model_path, r.mode, COUNT(*) AS cnt, MAX(r.created_at) AS last_at
                    FROM sample_inference_runs r
                    JOIN tasks t ON t.sample_id = r.sample_id
                    WHERE t.project_id IN ({placeholders})
                    GROUP BY t.project_id, r.model_tag, r.model_path, r.mode
                    ORDER BY MIN(r.created_at) ASC
                """)
            )
        ).fetchall()
        for r in fb:
            mp = r.model_path or r.model_tag
            lbl, m_full, pp_full = _parse_model_and_postproc(r.mode, mp)
            by_pid[int(r.project_id)].append({
                "label": lbl,
                "model_full": m_full,
                "postproc": pp_full,
                "mode": r.mode,
                "model_file": _os.path.basename(mp) if mp else None,
                "run_kind": None,
                "succeeded": int(r.cnt or 0),
                "total": int(r.cnt or 0),
                "at": r.last_at.strftime("%m-%d %H:%M") if r.last_at else None,
            })

    kind_zh = {"supplement": "补漏", "neg": "负例", "candidates": "疑似", "aux": "辅"}
    out: dict[int, dict] = {}
    for pid, runs in by_pid.items():
        if not runs:
            continue
        primary = None
        aux_map: dict[str, dict] = {}
        for run in runs:
            rk = run.get("run_kind")
            lbl = run["label"]
            if rk in ("supplement", "neg", "candidates"):
                if primary is None:
                    primary = run
                elif lbl != primary["label"] or rk != "supplement":
                    aux_map[lbl] = {**run, "kind": kind_zh.get(rk, "辅")}
            elif rk == "primary":
                primary = run
                # New primary overwrite clears previous aux list
                aux_map.clear()
            else:
                # Legacy run (before run_kind existed)
                if primary is None:
                    primary = run
                elif lbl == primary["label"]:
                    primary = run
                else:
                    aux_map[lbl] = {**run, "kind": "辅"}
        if primary is not None:
            aux_map.pop(primary["label"], None)
            out[pid] = {"primary": primary, "aux": list(aux_map.values())}
    return out

"""
训练集导出：把审核通过的任务的当前片段整理成 imu_train 的 train_custom.sh 认的
Label Studio 导出格式（单 csv：data.csv + annotations[].result[].value{start,end,
timeserieslabels}），写到 NAS 的 data_train/<name>/merged_tmp.json，旁边一份 meta.json
记录范围和数量。imu_train/label_service 的 /train 接 export_json 后自己整理进仓库目录。

两种取法（scope）：
  approved   —— 只取审核通过（可选加上已提交）的任务，整份都算数。最稳，但一份
                标注得从头到尾审完才用得上。
  reviewed   —— 不看任务状态，只取**人确认过的那些片段**（点过「通过」/ 改过 /
                人工加的，包括从「疑似抓挠」确认上来的）。只是打开看过、没点的
                不算——界面上别写成"人碰过的"，那读起来像"打开看一眼也算"。人工复看是很费时间的事，实际总是
                「这个任务只审了抓挠」「那个任务审了一半」，等整份审完再用，攒不出
                数据集。按片段取就能一点一点往里加。
                安全性来自导出格式本身：labelstudio_to_custom 只提取被标注区间里的
                行，没标注的时间根本不会进数据集——所以"没人看过的 AI 片段不导出"
                不会变成"把它当负样本"，那段时间是直接不参与训练。

数据来源只有一种：任务当前轮的片段。审核通过的任务里 AI 片段被确认/纠正过、人工
新增的、从候选里确认的，都已经是同一张表里的正式片段；被排除的候选和被删掉的误报
所占的时间，本来就被活动/睡觉这些状态片段覆盖着，天然是负样本，不用单独处理。

例外有两种，处理办法一样——挖洞：

1. 标了「待定」的片段（画面里没拍到狗、动作看不清，既不能确认也不舍得删）。
   只是"不导出待定条"是不够的：那段时间通常还压着一条"活动/睡觉"，不挖的话
   等于把一段可能是抓挠的数据当成负样本喂给模型，比不要这段数据更糟。
1b. 标了「待定」的**候选**（疑似抓挠里人看完拿不准的那些）。它本来就不在草稿里，
   但同样不能让那段时间以"活动/睡觉"的身份混成负样本，一并挖掉。
2. 采集时掉的数据（蓝牙断连，六轴全写 0 占帧对齐的位置，或者写 MISSING）。
   现场用 BLE 收数据才会这样，线上设备是先存本地硬盘再回传，不会缺帧——所以
   这是采集期的临时噪声，绝不能进训练集。AI 结果 JSON 里记着这些时间段
   （missing 字段），这里读出来一并挖掉。注意是挖时间段、不是丢 CSV 行：行还
   得留着，不然工作台上看视频会跳帧、波形跟时间轴对不上。
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import threading
import copy
import zlib
from collections import Counter, OrderedDict
from datetime import date, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.ai_candidate import AiCandidate, CandidateStatus
from app.models.annotation import AnnotationLabelItem, AnnotationRecord, LabelItemSource
from app.models.label import LabelDefinition
from app.models.project import Project
from app.models.sample import Sample
from app.models.task import Task, TaskStatus
from app.services import label_tracks

#: 「未佩戴」的 code。按 code 认不按显示名——名字改了这里不会报错，
#: 只会悄悄退回旧行为（又被当成设备轨丢进 aux）
NOT_WORN_CODE = "NOT_WORN"
from app.services.ai_prelabel_service import PrelabelError, _csv_start_of, ai_label_relpath, parse_ts
from app.services.skin_link_service import _read_ai_json

TRAIN_DIR = "data_train"
_NAME_RE = re.compile(r"^[A-Za-z0-9_\-]{1,64}$")
# 训练窗口默认长度（imu_train configs/data.yaml 的 window_seconds）。比它短的片段训练时会被丢掉 / 吞掉
SHORT_WINDOW_S = 2.0


class TrainingExportError(Exception):
    pass


def _merge(spans: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """把重叠/相接的区间并成不相交的一组，方便下面做差集。"""
    out: list[list[int]] = []
    for s_ms, e_ms in sorted(spans):
        if e_ms <= s_ms:
            continue
        if out and s_ms <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e_ms)
        else:
            out.append([s_ms, e_ms])
    return [(a, b) for a, b in out]


# 挖掉之后剩的碎片短于这个长度就不要了：窗口是 2 秒一个，比这更短的碎片
# 切不出完整窗口，留着只是噪声
_MIN_PIECE_MS = 1000


def _subtract(start_ms: int, end_ms: int, holes: list[tuple[int, int]]) -> list[tuple[int, int]]:
    """[start, end) 减去 holes（已合并、已排序），返回剩下的碎片。"""
    pieces = [(start_ms, end_ms)]
    for h_s, h_e in holes:
        if h_e <= start_ms or h_s >= end_ms:
            continue
        nxt: list[tuple[int, int]] = []
        for a, b in pieces:
            if h_e <= a or h_s >= b:
                nxt.append((a, b))
                continue
            if h_s > a:
                nxt.append((a, h_s))
            if h_e < b:
                nxt.append((h_e, b))
        pieces = nxt
    return [(a, b) for a, b in pieces if b - a >= _MIN_PIECE_MS]


def _fmt(t: datetime) -> str:
    return t.strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


# AI 结果 JSON 里的「掉数据」时段，按 (路径, mtime, 大小) 缓存。
# 那份 JSON 带着逐窗口结果，一份几 MB，导出 / 预览要读上千份——而我们只要里面
# 的 missing 那几条。不缓存的话每点一次「预览统计」都把上千份完整解析一遍
_MISSING_CACHE: OrderedDict[tuple, list[tuple]] = OrderedDict()
_MISSING_CACHE_MAX = 50000
_missing_lock = threading.Lock()


def _missing_raw(relpath: str) -> list[tuple]:
    """→ [(start_ts, end_ts), ...]（原始字符串，换算成毫秒要 CSV 起点，在调用方做）"""
    full = os.path.join(settings.nas_root, relpath)
    try:
        st = os.stat(full)
    except OSError:
        return []
    key = (full, st.st_mtime, st.st_size)
    with _missing_lock:
        hit = _MISSING_CACHE.get(key)
        if hit is not None:
            _MISSING_CACHE.move_to_end(key)
            return hit
    data = _read_ai_json(relpath)
    out = [(m.get("start_ts"), m.get("end_ts")) for m in (data or {}).get("missing") or []]
    with _missing_lock:
        _MISSING_CACHE[key] = out
        while len(_MISSING_CACHE) > _MISSING_CACHE_MAX:
            _MISSING_CACHE.popitem(last=False)
    return out


def _seg_sec(v: dict) -> float:
    if v.get("start_ms") is not None and v.get("end_ms") is not None:
        return max(0, int(v["end_ms"]) - int(v["start_ms"])) / 1000
    return 0.0


def _tally(ls_tasks: list[dict]) -> tuple[Counter, Counter, int, float, list[dict]]:
    """按导出结果重新数一遍：各叶子类别段数 / 秒数、总段数、总秒数，以及层级树。

    树按整条链挂：一段「舔-前左爪」同时算进「舔」「舔-前爪」「舔-前左爪」。界面上先看
    大类、点开再看细类——细类太少、要不要训练时并进上一级，看这棵树最清楚。"""
    counter: Counter[str] = Counter()
    secs: Counter[str] = Counter()
    n_seg = 0
    total = 0.0
    nodes: dict[tuple[str, ...], dict] = {}
    for t in ls_tasks:
        for seg in t["annotations"][0]["result"]:
            v = seg["value"]
            chain_ = v.get("timeserieslabels") or []
            if not chain_:
                continue
            sec = _seg_sec(v)
            counter[chain_[-1]] += 1
            secs[chain_[-1]] += sec
            n_seg += 1
            total += sec
            for i in range(len(chain_)):
                key = tuple(chain_[: i + 1])
                nd = nodes.setdefault(key, {"label": chain_[i], "n": 0, "sec": 0.0, "depth": i + 1})
                nd["n"] += 1
                nd["sec"] += sec

    def build(prefix: tuple[str, ...]) -> list[dict]:
        kids = [k for k in nodes if len(k) == len(prefix) + 1 and k[: len(prefix)] == prefix]
        out = []
        for k in sorted(kids, key=lambda k: -nodes[k]["sec"]):
            nd = dict(nodes[k])
            nd["sec"] = round(nd["sec"], 1)
            # 字段就叫 children：导出预览那张表要的正是 antd 的树形展开
            ch = build(k)
            if ch:
                nd["children"] = ch
            out.append(nd)
        return out

    return counter, secs, n_seg, total, build(())


# 减量时把长片段切成多长一块再抽（见 _reduce）
_REDUCE_CHUNK_MS = 60_000


def _reduce(ls_tasks: list[dict], reduce_labels: list[str], factor: float,
            targets: dict[str, float] | None = None) -> tuple[list[dict], list[str]]:
    """把指定的几个大头类别（活动、静止/休息…）按段抽掉一部分，原地改 ls_tasks。

    降到多少是**自适应**的：不超过「其余（没选的）大类里最大那个」的 factor 倍。
    数据量变了目标跟着变，不用人每次去算该留几小时。

    抽哪些：长片段先切成 1 分钟一块，再轮流从每个片段里各拿一块（第一轮每段一块，不够再第二轮），
    顺序按哈希固定——**同一批数据每次导出抽到的一样**（可复现），而且摊在所有片段（所有狗、
    设备、天）上，不会只留一两整段。没抽中的部分不导出，那段时间不参与训练（不会变成负样本：
    导出格式只取标注过的区间）。

    targets：{类别: 留多少秒}，界面上拖滑块定的。给了就按它，不再按倍数算。"""
    targets = {k: max(0.0, float(v)) for k, v in (targets or {}).items() if k}
    want = [x for x in dict.fromkeys([*targets, *reduce_labels]) if x]
    if not want:
        return [], []
    warnings: list[str] = []
    segs: list[tuple[int, dict, list[str]]] = []      # (任务下标, 段, 链)
    root_sec: Counter[str] = Counter()
    for ti, t in enumerate(ls_tasks):
        for seg in t["annotations"][0]["result"]:
            chain_ = seg["value"].get("timeserieslabels") or []
            if chain_:
                segs.append((ti, seg, chain_))
                root_sec[chain_[0]] += _seg_sec(seg["value"])
    # 选中的类别落在哪几个大类里：参照物要从**没被减量**的大类里找
    auto = [x for x in want if x not in targets]
    auto_target: float | None = None
    if auto:
        hit_roots = {c[0] for _ti, _s, c in segs if any(x in c for x in want)}
        others = [sec for r, sec in root_sec.items() if r not in hit_roots]
        if others:
            auto_target = max(others) * factor
        else:
            warnings.append("按倍数减量没做：选中的类别把所有大类都包了，找不到参照的类别")
    drop: set[int] = set()
    replace: dict[int, list[dict]] = {}      # 段 id → 抽中的那几小块（新段）
    report: list[dict] = []
    for name in want:
        target = targets[name] if name in targets else auto_target
        if target is None:
            continue
        mine = [(ti, s, c) for ti, s, c in segs if name in c and id(s) not in drop and id(s) not in replace]
        before = sum(_seg_sec(s["value"]) for _ti, s, _c in mine)
        if not mine:
            warnings.append(f"减量：这批数据里没有「{name}」")
            continue
        if before <= target:
            report.append({"label": name, "before_sec": round(before, 1), "after_sec": round(before, 1),
                           "before_n": len(mine), "after_n": len(mine), "target_sec": round(target, 1)})
            continue
        # 长片段先切成 1 分钟一块，再「轮流」从每个片段里各拿一块：第一轮每段拿一块，不够再第二轮……
        # 以前是整段整段地留：未佩戴 / 静止这种一段就几十分钟，上限 1 小时只能留下一两整段，
        # 也就是一两只狗、一两个设备——多样性没了，模型学到的是那两段的特点。
        # 顺序都是按哈希定的固定乱序：同一批数据每次导出抽到的一样（可复现）
        pieces: list[tuple[int, int, int, int, int]] = []   # (第几轮, 哈希, 段 id, 起 ms, 止 ms)
        seg_by_id: dict[int, tuple[int, dict]] = {}
        for ti, sg, _c in mine:
            v = sg["value"]
            a_ms, b_ms = int(v["start_ms"]), int(v["end_ms"])
            seg_by_id[id(sg)] = (ti, sg)
            span = b_ms - a_ms
            k_n = max(1, round(span / _REDUCE_CHUNK_MS)) if span > _REDUCE_CHUNK_MS * 1.5 else 1
            step = span / k_n
            key = f"{ls_tasks[ti]['id']}:{a_ms}:{name}"
            ps = [(a_ms + round(k * step), a_ms + round((k + 1) * step)) for k in range(k_n)]
            # 段内也打乱：不总是从开头拿（刚戴上 / 刚趴下那几分钟不代表整段）
            ps.sort(key=lambda p: zlib.crc32(f"{key}:{p[0]}".encode()))
            for rank, (pa, pb) in enumerate(ps):
                pieces.append((rank, zlib.crc32(f"{key}:{pa}:o".encode()), id(sg), pa, pb))
        pieces.sort(key=lambda x: (x[0], x[1]))
        keep: dict[int, list[tuple[int, int]]] = {}
        kept = 0.0
        for _rank, _h, sid, pa, pb in pieces:
            if kept >= target:
                break
            sec = (pb - pa) / 1000
            if kept + sec > target:
                rest = target - kept
                if rest < 5:          # 截出来不到 5 秒的碎块不要
                    break
                pb = pa + int(rest * 1000)
                sec = rest
            keep.setdefault(sid, []).append((pa, pb))
            kept += sec
        n_out = 0
        for sid, (ti, sg) in seg_by_id.items():
            spans = sorted(keep.get(sid, []))
            merged: list[list[int]] = []
            for pa, pb in spans:          # 挨着的小块并回一段
                if merged and pa <= merged[-1][1]:
                    merged[-1][1] = max(merged[-1][1], pb)
                else:
                    merged.append([pa, pb])
            v = sg["value"]
            a_ms, b_ms = int(v["start_ms"]), int(v["end_ms"])
            if not merged:
                drop.add(sid)
            elif len(merged) == 1 and merged[0] == [a_ms, b_ms]:
                n_out += 1
            else:
                start_dt = datetime.strptime(v["start"], "%Y-%m-%d %H:%M:%S.%f")
                outs = []
                for k, (pa, pb) in enumerate(merged):
                    ns = copy.deepcopy(sg)
                    nv = ns["value"]
                    nv["start_ms"], nv["end_ms"] = pa, pb
                    nv["start"] = _fmt(start_dt + timedelta(milliseconds=pa - a_ms))
                    nv["end"] = _fmt(start_dt + timedelta(milliseconds=pb - a_ms))
                    if "id" in ns:
                        ns["id"] = f"{ns['id']}_{k}"
                    outs.append(ns)
                replace[sid] = outs
                n_out += len(outs)
        report.append({"label": name, "before_sec": round(before, 1), "after_sec": round(kept, 1),
                       "before_n": len(mine), "after_n": n_out, "from_segs": len(keep),
                       "target_sec": round(target, 1)})
    if drop or replace:
        for t in ls_tasks:
            ann = t["annotations"][0]
            out = []
            for sg in ann["result"]:
                if id(sg) in drop:
                    continue
                out.extend(replace.get(id(sg), [sg]))
            ann["result"] = out
    return report, warnings


async def export_dataset(
    db: AsyncSession, name: str, date_from: date | None = None, date_to: date | None = None,
    project_ids: list[int] | None = None,
    include_submitted: bool = False, scope: str = "approved",
    flatten: bool = True, track_priority: list[str] | None = None,
    reduce_labels: list[str] | None = None, reduce_factor: float = 3.0,
    reduce_targets: dict[str, float] | None = None,
    dry_run: bool = False,
    dog_ids: list[int] | None = None,
    sites: list[str] | None = None,
    dog_sizes: list[str] | None = None,
    sample_hz: list[float] | None = None,
    only_labels: list[str] | None = None,
    min_seg_sec: float | None = None,
) -> dict:
    """dry_run=True：照常挑数据、算统计，但不落盘——导出前先看这批数据长什么样（类别时长、
    跳过了多少没人看的 AI 片段、冲突…），返回的 meta 跟真导出完全一样。

    flatten：分了互斥轨的项目（姿态 / 运动 / 行为可以同时标）导出时按 track_priority
    折叠成"一个时刻一个标签"——高优先级轨盖住的时间从低优先级轨的段里挖掉，模型侧照旧是
    单标签分类。每段另带 tracks={轨: 同时在标什么}，以后训分轨模型不用重标。
    设备轨（颈圈松动）不参与折叠，单独放在 annotations[0].aux.device 里。
    flatten=False 就各轨原样导（同一时刻多条），给分轨训练用。没分轨的项目两种一样。"""
    if not _NAME_RE.match(name):
        raise TrainingExportError("数据集名只能用字母/数字/下划线/横线，1–64 位")
    if scope not in ("approved", "reviewed", "seg_approved", "pool"):
        raise TrainingExportError("scope 只能是 approved / reviewed / seg_approved / pool")
    priority = [t for t in (track_priority or label_tracks.DEFAULT_PRIORITY) if t in label_tracks.TRACK_NAMES and t != "device"]
    for t in label_tracks.DEFAULT_PRIORITY:
        if t not in priority:
            priority.append(t)          # 没点到的轨排在后面，别丢
    # 没分轨的标签（老项目）排最后：跟分了轨的混在一个项目里时让分了轨的赢
    rank_of = {t: i for i, t in enumerate(priority)}
    # 老项目里未显式填 track 的具体行为（""）与行为轨同级，优先级高于运动轨（活动/静止），
    # 导出折叠时自动从活动/静止里挖掉重叠部分，不再把「活动 + 抓挠/舔」误判为冲突丢弃
    rank_of[""] = rank_of.get("behavior", 0)
    # 「未佩戴」压过所有轨。设备轨里只剩它（颈圈松动已经拿去 aux 了），
    # 所以给整条 device 轨排在最前就行。
    # 为什么必须它赢：项圈不在狗身上时，IMU 测的是桌子，那段时间里任何"行为"
    # 都不成立——让「活动」赢的话，等于把一段桌子的数据当成狗在活动喂给模型
    rank_of["device"] = -1
    # seg_approved：只要「片段审核」里审核通过的片段，任务状态不管（跟 reviewed 一样按片段取）
    only_seg_approved = scope == "seg_approved"
    # pool：数据池里的（审核通过的 + 手动加入的，减去手动移出的），见 data_pool.in_pool
    only_pool = scope == "pool"
    only_reviewed = scope in ("reviewed", "seg_approved", "pool")
    q = select(Task, Sample).join(Sample, Sample.id == Task.sample_id).order_by(Task.id)
    # 日期和项目各自可选。都不给就是"全部"——那是合理需求（把手上所有标注导成
    # 一份），只是导出来会很大，n_tasks 会如实报出来。
    # 选了项目就按项目取，日期不再限制：老项目的名字不按日期来
    # （2026_7_17-2026_7_29_old、2026_8_28_imu4_xiaoman…），采集日期也早过了
    # 默认的「最近 30 天」——两个条件同时生效的话，挑了项目却一条都导不出来
    if not project_ids:
        if date_from is not None:
            q = q.where(Sample.session_date >= date_from)
        if date_to is not None:
            q = q.where(Sample.session_date <= date_to)
    if not only_reviewed:
        # 整份取：任务本身得审过
        statuses = [TaskStatus.APPROVED] + ([TaskStatus.SUBMITTED] if include_submitted else [])
        q = q.where(Task.status.in_(statuses))
    if sites or dog_ids or dog_sizes:
        from app.services import data_pool as _dp_svc
        _sids = await _dp_svc.matching_sample_ids(db, sites=sites, dog_ids=dog_ids, dog_sizes=dog_sizes)
        q = q.where(Sample.id.in_(_sids or [-1]))
    if project_ids:
        q = q.where(Task.project_id.in_(project_ids))
    else:
        # 没指定项目时跳过停用的项目：老项目「按日期拆分」之后原项目留着对照，
        # 核对完停用它——不跳过的话同一段标注（原项目 + 拆出来的）会算两遍
        q = q.where(Task.project_id.in_(select(Project.id).where(Project.is_active.is_(True))))
    rows = (await db.execute(q)).all()
    # 模型测试数据不进训练（测试数据被训练吃进去，测试就作废了），见 model_test_service.test_exclusion：
    # 测试集自己的任务、整个任务加进测试集的样本 → 整份不要；只挑了窗口的 → 窗口 ±60 秒挖洞（哪个项目里的同一个样本都挖）
    from app.services.model_test_service import test_exclusion
    _excl, _test_tasks = await test_exclusion(db)

    def _whole_out(t, smp) -> bool:
        return t.id in _test_tasks or (smp.id in _excl and _excl[smp.id] is None)
    n_skipped_test = sum(1 for t, smp in rows if _whole_out(t, smp))
    if n_skipped_test:
        rows = [(t, smp) for t, smp in rows if not _whole_out(t, smp)]
    test_holes = {sid: w for sid, w in _excl.items() if w}
    n_test_holed = sum(1 for _t, smp in rows if smp.id in test_holes)
    if sample_hz:
        # 按样本的原始采样率挑（训 31.25 Hz 只能用 50 Hz 采的；老的 16 Hz 数据升不上去）
        # 按名义档位比（设备实际报 51 / 57 / 66Hz，选「50Hz」要都算上），见 data_pool.nominal_hz
        from app.services.data_pool import nominal_hz
        want_hz = {nominal_hz(float(h)) for h in sample_hz}
        rows = [(t, smp) for t, smp in rows if nominal_hz(float(smp.sample_hz or smp.imu_sample_rate_hz or 0)) in want_hz]
    if not rows:
        raise TrainingExportError(
            "这个范围里没有任务" if only_reviewed else "这个范围里没有审核通过的任务"
        )

    label_rows = (await db.execute(select(LabelDefinition.id, LabelDefinition.display_name, LabelDefinition.parent_id,
                                          LabelDefinition.track, LabelDefinition.code))).all()
    label_names = {i: n for i, n, _p, _t, _c in label_rows}
    # 「未佩戴」要按 code 认，不按显示名——名字是会改的，改完这里悄无声息地
    # 退回旧行为（又被当成设备轨丢进 aux），而那正是它一段都进不了训练的原因
    not_worn_ids = {i for i, _n, _p, _t, c in label_rows if c == NOT_WORN_CODE}
    # 「无信号」是设备断流补零标记，永远不进训练，且按挖洞处理避免任何训练窗口踩到断流区
    no_signal_ids = {i for i, n, _p, _t, c in label_rows if c == "NO_SIGNAL" or n == "无信号"}
    # 层级：一段标了「舔-前左爪」也算「舔-前爪」「舔」，导出时带整条链，训练用哪层自己挑
    parent_of = {i: p for i, _n, p, _t, _c in label_rows}
    own_track = {i: t for i, _n, _p, t, _c in label_rows}

    def track(label_id: int) -> str:
        return label_tracks.track_of(parent_of, own_track, label_id, label_names)

    def chain(label_id: int) -> list[int]:
        out: list[int] = []
        cur: int | None = label_id
        while cur is not None and cur not in out and cur in label_names:
            out.append(cur)
            cur = parent_of.get(cur)
        return out[::-1]

    def label_names_of(label_id: int) -> set[str]:
        return {label_names[i] for i in chain(label_id)}

    def related(a: int, b: int) -> bool:
        """一个是另一个的祖先（父子重叠不算矛盾：细的那段本来就在粗的里面）。"""
        return a in chain(b) or b in chain(a)
    task_ids = [t.id for t, _ in rows]
    items_by_task: dict[int, list[tuple[int, int, int]]] = {}
    holes_by_task: dict[int, list[tuple[int, int]]] = {}
    item_rows = await db.execute(
        select(
            AnnotationRecord.task_id,
            AnnotationLabelItem.label_id,
            AnnotationLabelItem.start_time_ms,
            AnnotationLabelItem.end_time_ms,
            AnnotationLabelItem.uncertain,
            AnnotationLabelItem.ai_confirmed,
            AnnotationLabelItem.is_modified,
            AnnotationLabelItem.source_type,
            AnnotationLabelItem.seg_status,
            AnnotationLabelItem.pool_state,
        )
        .join(AnnotationLabelItem, AnnotationLabelItem.annotation_record_id == AnnotationRecord.id)
        .join(Task, Task.id == AnnotationRecord.task_id)
        .where(AnnotationRecord.task_id.in_(task_ids), AnnotationRecord.round_no == Task.round_no)
    )
    n_skipped_untouched = 0
    n_skipped_unapproved = 0
    from app.services.data_pool import in_pool as _in_pool
    # 参数名不能叫 label_names：函数里下面还有个 label_names = {id: 名字}，会把它盖掉
    want_names = set(only_labels or [])
    n_skipped_not_pool = 0
    n_skipped_short = 0
    for task_id, label_id, s_ms, e_ms, uncertain, confirmed, modified, source, seg_st, pool_st in item_rows.all():
        if uncertain or label_id in no_signal_ids:
            # 「待定」和「无信号」永远挖洞，既不进训练也不当负例
            holes_by_task.setdefault(task_id, []).append((int(s_ms), int(e_ms)))
            continue
        if only_pool and not _in_pool(seg_st, pool_st):
            # 不在数据池里的不要（不挖洞：那段时间不导出，不参与训练）
            n_skipped_not_pool += 1
            continue
        if min_seg_sec and (int(e_ms) - int(s_ms)) < min_seg_sec * 1000:
            # 太短的这次不要（长片段更干净）；不挖洞，那段时间不导出
            n_skipped_short += 1
            continue
        if want_names and not want_names.intersection(label_names_of(label_id)):
            # 只挑这几个类别（含它们的细类）；别的类别这次不用，同样不挖洞
            continue
        if only_seg_approved and seg_st != "approved":
            # 没在片段审核里通过的不要。注意：不挖洞——那段时间不导出，不参与训练
            n_skipped_unapproved += 1
            continue
        if only_reviewed and not only_pool:
            # 数据池里的不再看这个：进池就是人认可过的（审核通过 / 手动加入）
            # 人确认过才算数：点过「通过」、改过、或者本来就是人加的（含从候选
            # 确认上来的）。**打开看过但没点的不算**，那正是 n_skipped_untouched。
            # 没人看过的纯 AI 片段跳过——它只是模型自己的输出，拿去训练就是自我强化
            touched = bool(confirmed) or bool(modified) or source == LabelItemSource.human_added
            if not touched:
                n_skipped_untouched += 1
                continue
        items_by_task.setdefault(task_id, []).append((label_id, int(s_ms), int(e_ms)))

    # 候选里被标成「待定」的：不在草稿里，但那段时间同样不能当负样本用
    cand_holes: dict[int, list[tuple[int, int]]] = {}
    cand_rows = await db.execute(
        select(AiCandidate.task_id, AiCandidate.start_time_ms, AiCandidate.end_time_ms)
        .join(Task, Task.id == AiCandidate.task_id)
        .where(
            AiCandidate.task_id.in_(task_ids),
            AiCandidate.round_no == Task.round_no,
            AiCandidate.status == CandidateStatus.uncertain,
        )
    )
    for tid, s_ms, e_ms in cand_rows.all():
        cand_holes.setdefault(tid, []).append((int(s_ms), int(e_ms)))

    # 每个任务要去 NAS 读两样东西：IMU CSV 的起点时间、AI 结果里的掉数据时段。
    # **先并发全读好**，下面的循环只算不等。以前在循环里一个个 await，
    # 上千个任务就是上千次串行的 NAS 往返，预览要等好几分钟
    sem = asyncio.Semaphore(16)

    async def _prep(sample: Sample) -> tuple[datetime | PrelabelError, list[tuple]]:
        async with sem:
            try:
                cs = await _csv_start_of(sample)
            except PrelabelError as e:
                return e, []
            raw = await asyncio.to_thread(_missing_raw, ai_label_relpath(sample.imu_csv_path))
            return cs, raw

    need = [(t.id, s) for t, s in rows if items_by_task.get(t.id)]
    prepped = dict(zip([tid for tid, _ in need], await asyncio.gather(*(_prep(s) for _, s in need)), strict=True))

    def _missing_holes(raw: list[tuple], csv_start: datetime) -> list[tuple[int, int]]:
        """AI 结果里记的掉数据时间段，换算成相对 CSV 起点的毫秒。"""
        out: list[tuple[int, int]] = []
        for s_ts, e_ts in raw:
            a, b = parse_ts(s_ts), parse_ts(e_ts)
            if a and b and b > a:
                out.append((
                    int(round((a - csv_start).total_seconds() * 1000)),
                    int(round((b - csv_start).total_seconds() * 1000)),
                ))
        return out

    n_holes = sum(len(v) for v in holes_by_task.values()) + sum(len(v) for v in cand_holes.values())
    n_missing_ms = 0
    # 同类别重叠并掉了几段、不同类别压在一起有几处，导出后能对上账
    n_merged_overlaps = 0
    n_conflicts = 0
    n_conflict_ms = 0
    conflicts: list[dict] = []
    # 折叠：低优先级轨被高优先级轨盖掉了多少毫秒；各轨各导了多少段
    n_flattened_ms = 0
    track_counter: Counter[str] = Counter()
    n_device = 0

    ls_tasks: list[dict] = []
    # 实际进了这份数据集的采集日，用来回显"范围"。
    # 名字别叫 spans——这个函数里下面的合并循环有个
    # `for label_id, spans in by_label.items()`，会把同名变量重新绑成一堆
    # (起, 止) 毫秒元组。第一版就叫 spans，结果日期和元组混在一个列表里，
    # min() 直接 TypeError: '<' not supported between 'date' and 'tuple'。
    session_days: list[date] = []
    label_counter: Counter[str] = Counter()
    label_sec: Counter[str] = Counter()
    warnings: list[str] = []
    # 这份数据集里各种采样率各占多少个任务。混了频率是要当场看见的事，
    # 不是等模型训出来效果不对再回头查。
    hz_counter: Counter[int] = Counter()
    n_hz_unknown = 0
    n_segments = 0
    total_sec = 0.0
    for task, sample in rows:
        items = items_by_task.get(task.id) or []
        if not items:
            warnings.append(f"任务 #{task.id} 没有片段，跳过")
            continue
        csv_start, raw_missing = prepped[task.id]
        if isinstance(csv_start, PrelabelError):
            warnings.append(f"任务 #{task.id}：{csv_start}")
            continue
        result = []
        # 「待定」和「采集时掉数据」都要挖掉，合成一组洞一起处理
        missing = _missing_holes(raw_missing, csv_start)
        n_missing_ms += sum(b - a for a, b in missing)
        holes = _merge((holes_by_task.get(task.id) or []) + (cand_holes.get(task.id) or []) + missing
                       + (test_holes.get(sample.id) or []))

        # 同一类别里压在一起的段先并掉。会出现是因为「疑似抓挠」补上来的段常常跟
        # 已有的 AI 段覆盖同一次抓挠，只是起止差几百毫秒——不并的话重叠那部分的
        # 数据行会被导两遍，等于给这一段偷偷加了权。标签是"这段时间是什么"，
        # 两段都说是抓挠，并成一段是等价的，不丢信息。
        by_label: dict[int, list[tuple[int, int]]] = {}
        for label_id, s_ms, e_ms in items:
            by_label.setdefault(label_id, []).append((s_ms, e_ms))
        merged_items: list[tuple[int, int, int]] = []
        for label_id, spans in by_label.items():
            merged = _merge(spans)
            n_merged_overlaps += len(spans) - len(merged)
            merged_items.extend((label_id, a_ms, b_ms) for a_ms, b_ms in merged)

        # 设备轨里这两个性质完全不同，不能一起处理：
        #
        #   颈圈松动  项圈还在狗身上，只是松了。跟什么行为都能同时发生，
        #             也不该进 22 类里 → 单独放 aux，训练不读
        #   未佩戴    项圈根本不在狗身上，IMU 测的是桌子不是狗。它**是**训练的
        #             一个类别（configs/remap_custom_3class.yaml 里写着"作为独立
        #             类别参与训练"），而且那段时间里任何"行为"都不成立
        #
        # 以前两个一起丢进 aux，结果实测 2026-09-23：项目 195 有 411 段未佩戴、
        # 233 个任务，一段都到不了训练，而模型那边偏偏有这么个类别要喂。
        device_items = sorted(
            (x for x in merged_items if track(x[0]) == "device" and x[0] not in not_worn_ids),
            key=lambda x: x[1],
        )
        merged_items = [x for x in merged_items
                        if track(x[0]) != "device" or x[0] in not_worn_ids]

        # 不同类别压在一起是矛盾标注（同一段时间既是活动又是抓挠）。两条都导出的话，
        # 同一批数据行会以两个类别各进一次，模型学到的是纯噪声——比不要这段更糟。
        # 不能替人决定谁对，所以按跟「待定」一样的办法：把重叠那一小段从两边都挖掉，
        # 各自剩下的部分照常用。宁可少一点数据，也不喂矛盾的。
        # 不同互斥轨的（卧 + 舔）不是矛盾，是同时发生的两件事，下面按优先级折叠
        ordered = sorted(merged_items, key=lambda x: x[1])
        conflict_spans: list[tuple[int, int]] = []
        for i in range(len(ordered) - 1):
            l1, a1, b1 = ordered[i]
            for l2, a2, b2 in ordered[i + 1 :]:
                if a2 >= b1:
                    break
                if l1 == l2 or related(l1, l2) or track(l1) != track(l2):
                    continue
                lo, hi = a2, min(b1, b2)
                conflict_spans.append((lo, hi))
                n_conflicts += 1
                # 结构化记一份：前端要按这个直接把工作台开到出问题的时刻，
                # 不能让人拿着一句话回去自己找
                if len(conflicts) < 200:
                    conflicts.append({
                        "task_id": task.id,
                        "sample_code": sample.sample_code,
                        "label_a": label_names.get(l1, str(l1)),
                        "label_b": label_names.get(l2, str(l2)),
                        "start_ms": lo,
                        "end_ms": hi,
                        "seconds": round((hi - lo) / 1000, 2),
                    })
        if conflict_spans:
            merged_conflicts = _merge(conflict_spans)
            n_conflict_ms += sum(b - a for a, b in merged_conflicts)
            holes = _merge(holes + merged_conflicts)

        # 折叠用：每一轨里"最细"的段（叶子层）按时间排好，给别的轨的段查"这时候同时在标什么"，
        # 以及给低优先级轨挖洞（高优先级轨盖住的时间不归它）
        by_track: dict[str, list[tuple[int, int, int]]] = {}
        for l, a, b in ordered:
            by_track.setdefault(track(l), []).append((l, a, b))

        def context(a_ms: int, b_ms: int, skip: str) -> dict[str, str]:
            """[a, b) 这段时间里别的轨各在标什么：取重叠最多的那条、最细那层的名字。"""
            out: dict[str, str] = {}
            for t, segs in by_track.items():
                if t == skip or not t:
                    continue
                best, best_ov = None, 0
                for l, x, y in segs:
                    ov = min(b_ms, y) - max(a_ms, x)
                    if ov <= 0:
                        continue
                    # 同一轨里父子都在（舔 / 舔-前左爪）：细的那条更准
                    if ov > best_ov or (ov == best_ov and best is not None and best in chain(l)):
                        best, best_ov = l, ov
                if best is not None:
                    out[t] = label_names.get(best, str(best))
            return out

        def segment(label_id: int, a_ms: int, b_ms: int, extra: dict) -> dict:
            return {
                "from_name": "label", "to_name": "ts", "type": "timeserieslabels",
                "value": {
                    "start": _fmt(csv_start + timedelta(milliseconds=a_ms)),
                    "end": _fmt(csv_start + timedelta(milliseconds=b_ms)),
                    # 整条链：[舔, 舔-前爪, 舔-前左爪]。没有层级的就一个
                    "timeserieslabels": [label_names.get(i, str(i)) for i in chain(label_id)],
                    # 相对 CSV 起点的毫秒：核对时「去修」要拿它把工作台开到
                    # 这一刻。训练那边只读上面三个 key，多带几个不影响
                    "start_ms": a_ms,
                    "end_ms": b_ms,
                    **extra,
                },
            }

        for label_id, s_ms, e_ms in ordered:
            if e_ms <= s_ms:
                continue
            name_ = label_names.get(label_id, str(label_id))
            t = track(label_id)
            # 粗标签的段里，被它子孙标签盖住的部分挖掉：那部分由细的那段导出，
            # 细的那段自己带着整条链（含这个粗标签），不挖的话同一段时间导两遍
            finer = [(a, b) for l, a, b in ordered if l != label_id and label_id in chain(l) and a < e_ms and b > s_ms]
            # 折叠：优先级更高的轨盖住的时间也挖掉（卧着舔前爪 → 那几秒归「舔」，「卧」让开）
            above: list[tuple[int, int]] = []
            if flatten:
                for t2, segs in by_track.items():
                    if rank_of.get(t2, len(priority)) < rank_of.get(t, len(priority)):
                        above.extend((a, b) for _l, a, b in segs if a < e_ms and b > s_ms)
            own_holes = _merge(holes + finer + above) if (finer or above) else holes
            kept_ms = 0
            # 跟「待定」重叠的部分挖掉，剩下的碎片各导一条
            for a_ms, b_ms in _subtract(s_ms, e_ms, own_holes):
                extra: dict = {}
                if t:
                    extra["track"] = t
                ctx = context(a_ms, b_ms, t)
                if ctx:
                    extra["tracks"] = ctx
                result.append(segment(label_id, a_ms, b_ms, extra))
                kept_ms += b_ms - a_ms
                label_counter[name_] += 1
                track_counter[t or "-"] += 1
                # 段数不等于份量：一段睡觉 30 分钟和一段抓挠 2 秒都算"1 段"。
                # 判断类别均不均衡要看时长，看段数会得出完全相反的结论。
                label_sec[name_] += (b_ms - a_ms) / 1000
                total_sec += (b_ms - a_ms) / 1000
            if above:
                covered = sum(b - a for a, b in _subtract(s_ms, e_ms, _merge(holes + finer))) - kept_ms
                n_flattened_ms += max(0, covered)
        n_segments += len(result)
        aux: dict = {}
        if device_items:
            aux["device"] = [segment(l, a, b, {"track": "device"}) for l, s_, e_ in device_items
                             for a, b in _subtract(s_, e_, holes)]
            n_device += len(aux["device"])
        # 带上这份 CSV 自己的采样率，别让下游按一个全局假设去重采样。
        # 这批数据是混的：8-11 之前采集端就已经降到 16Hz 存了，8-11 起才是 50Hz
        # 原始流。全按 50Hz 处理的话，本来就是 16Hz 的那批会被再降一次到 ~5Hz——
        # 而抓挠的判据是陀螺仪 4–8Hz 的能量占比，5Hz 采样的奈奎斯特频率才 2.5Hz，
        # 那个频带整个没了。训出来的模型不会报错，只是认不出抓挠。
        # 扫描导入时已经逐个文件量过并存在 samples.imu_sample_rate_hz 上，这里
        # 只是把它带出去。量不出来的留 None，下游自己决定退回什么默认值。
        if sample.imu_sample_rate_hz:
            hz_counter[int(sample.imu_sample_rate_hz)] += 1
        else:
            n_hz_unknown += 1
        if sample.session_date is not None:
            session_days.append(sample.session_date)
        ls_tasks.append({
            "id": task.id,
            "data": {
                "csv": sample.imu_csv_path,
                "sample_code": sample.sample_code,
                "sample_rate_hz": sample.imu_sample_rate_hz,
            },
            # aux 是训练那边不读的附加信息（设备轨的段）；没有就不带，老格式原样
            "annotations": [{"id": task.id, "result": result, **({"aux": aux} if aux else {})}],
        })
    if not ls_tasks:
        raise TrainingExportError("没有可导出的任务；" + "；".join(warnings[:3]))

    # 减量放在最后：要知道各大类一共多少才定得出目标
    # 减量前的层级树也留一份：界面上滑块的上限是「原来有多少」，不是减完剩多少
    tree_before = _tally(ls_tasks)[4] if (reduce_labels or reduce_targets) else None
    reduced, w_reduce = _reduce(ls_tasks, reduce_labels or [], reduce_factor, reduce_targets)
    warnings[:0] = w_reduce
    if n_skipped_test:
        warnings.insert(0, f"模型测试集里的 {n_skipped_test} 个任务没导出（测试数据不进训练）")
    if n_test_holed:
        warnings.insert(0, f"{n_test_holed} 个任务里挖掉了模型测试窗口（前后各 60 秒）")
    if reduced:
        ls_tasks = [t for t in ls_tasks if t["annotations"][0]["result"]]
    label_counter, label_sec, n_segments, total_sec, label_tree = _tally(ls_tasks)

    # 混了采样率就喊一声，放在 warnings 最前面。不拦着导出——混着导是合理需求，
    # 只要下游按每个任务的 sample_rate_hz 处理就行；但绝不能让它悄无声息。
    if len(hz_counter) > 1:
        parts = "、".join(f"{k}Hz {v} 个任务" for k, v in sorted(hz_counter.items()))
        warnings.insert(0, (
            f"⚠ 这份数据集混了 {len(hz_counter)} 种采样率（{parts}）。"
            "每个任务的 data.sample_rate_hz 里有各自的频率，训练时按它来重采样；"
            "统一按某一个频率处理会把另一批算错，而且不会报错。"
        ))
    if n_hz_unknown:
        warnings.insert(0, (
            f"⚠ 有 {n_hz_unknown} 个任务量不出采样率（sample_rate_hz 为 null）。"
            "多半是 CSV 时间戳列有问题；下游会退回默认频率，那批数据可能算错。"
        ))

    rel_dir = os.path.join(TRAIN_DIR, name)
    full_dir = os.path.join(settings.nas_root, rel_dir)
    meta = {
        "name": name,
        # 回显的是**实际包含进来的**最早/最晚采集日，不是筛选条件。
        # 不给日期范围时筛选条件本来就是空的；就算给了，圈到的样本也未必铺满整个
        # 区间——列表上那一列写着"范围"，人看的是"这份数据集里装的是哪几天"。
        "date_from": (min(session_days).isoformat() if session_days else None),
        "date_to": (max(session_days).isoformat() if session_days else None),
        # 筛选条件另存一份，重导时照着填
        "filter": {
            "date_from": date_from.isoformat() if date_from else None,
            "date_to": date_to.isoformat() if date_to else None,
            "project_ids": project_ids or [],
        },
        "include_submitted": include_submitted,
        "scope": scope,
        "n_skipped_test": n_skipped_test,
        "n_test_holed": n_test_holed,
        **({"pool_filters": {"dog_ids": dog_ids or [], "sample_hz": sample_hz or [], "label_names": only_labels or [],
                             "n_skipped_not_pool": n_skipped_not_pool}} if only_pool else {}),
        **({"min_seg_sec": min_seg_sec, "n_skipped_short": n_skipped_short} if min_seg_sec else {}),
        # 互斥轨的折叠：按哪个优先级把"同时发生的几件事"折成一个标签、折掉了多少秒；
        # 各轨各导了几段（"-" 是没分轨的）；设备轨单独导了几段
        "flatten": flatten,
        "track_priority": priority,
        "flattened_sec": round(n_flattened_ms / 1000, 1),
        "tracks": dict(track_counter),
        "n_device_segments": n_device,
        # 按片段取时跳过了多少条"没人看过的 AI 片段"，导出后能对上账
        "n_untouched_skipped": n_skipped_untouched,
        # 只要片段审核通过的：没通过（待审 / 退回）而没导出的条数
        "n_unapproved_skipped": n_skipped_unapproved,
        # 同类别压在一起并掉了几段（「疑似抓挠」补上来的常跟已有 AI 段覆盖同一次动作）
        "n_merged_overlaps": n_merged_overlaps,
        # 不同类别压在一起的处数：这是矛盾标注，得回工作台改
        "n_label_conflicts": n_conflicts,
        # 因为类别冲突挖掉了多少秒
        "label_conflict_excluded_sec": round(n_conflict_ms / 1000, 1),
        "conflicts": conflicts,
        "n_tasks": len(ls_tasks), "n_segments": n_segments, "total_hours": round(total_sec / 3600, 2),
        # 有多少段被判「待定」而挖掉了，以及采集时掉数据挖掉了多久，导出后能对上账
        "n_uncertain_excluded": n_holes,
        "missing_excluded_min": round(n_missing_ms / 60000, 1),
        # 采样率分布：{16: 641, 50: 284} 这种。下游按每份文件自己的频率处理即可，
        # 不用也不该去猜一个全局值。
        "sample_rate_hz": {str(k): v for k, v in sorted(hz_counter.items())},
        "n_sample_rate_unknown": n_hz_unknown,
        "labels": dict(label_counter),
        # 每个类别的总时长（秒）。段数看不出份量，均衡与否得按时长算。
        "label_seconds": {k: round(v, 1) for k, v in label_sec.items()},
        # 按层级汇总（大类 → 细类 → …），每层的段数 / 秒数含它底下所有细类
        "label_tree": label_tree,
        "label_tree_before": tree_before or label_tree,
        # 减量：选了哪些类别、各从多少减到多少
        "reduce": {"labels": reduce_labels or [], "factor": reduce_factor,
                   "targets": reduce_targets or {}, "result": reduced},
        "warnings": warnings[:50],
        "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "export_json": os.path.join(rel_dir, "merged_tmp.json"),
    }

    def _write() -> None:
        os.makedirs(full_dir, exist_ok=True)
        with open(os.path.join(full_dir, "merged_tmp.json"), "w", encoding="utf-8") as f:
            json.dump(ls_tasks, f, ensure_ascii=False)
        with open(os.path.join(full_dir, "meta.json"), "w", encoding="utf-8") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)

    if dry_run:
        meta["dry_run"] = True
        return meta
    await asyncio.to_thread(_write)
    return meta


def read_task_ids(name: str) -> list[int]:
    """这份导出里装了哪些任务（去重，保持文件里的顺序）。数据集去重按它逐个任务跑"""
    if not _NAME_RE.match(name):
        raise TrainingExportError("数据集名不合法")
    path = os.path.join(settings.nas_root, TRAIN_DIR, name, "merged_tmp.json")
    if not os.path.isfile(path):
        raise TrainingExportError("这个数据集没有导出文件")
    with open(path, encoding="utf-8") as f:
        tasks = json.load(f)
    out: list[int] = []
    seen: set[int] = set()
    for t in tasks:
        tid = t.get("id")
        if isinstance(tid, int) and tid not in seen:
            seen.add(tid)
            out.append(tid)
    return out


def read_segments(name: str, limit: int = 5000) -> dict:
    """
    把导出文件里的片段摊平成一张表，用来核对"这份数据集到底装了什么"。

    读的就是最终喂给训练的那份 merged_tmp.json，不是重新从数据库算——要核对的
    正是"落到文件里的是什么"，重算一遍等于换了个东西看。
    """
    if not _NAME_RE.match(name):
        raise TrainingExportError("数据集名不合法")
    path = os.path.join(settings.nas_root, TRAIN_DIR, name, "merged_tmp.json")
    if not os.path.isfile(path):
        raise TrainingExportError("这个数据集没有导出文件")
    with open(path, encoding="utf-8") as f:
        tasks = json.load(f)

    rows: list[dict] = []
    total = 0
    for t in tasks:
        code = (t.get("data") or {}).get("sample_code") or ""
        for ann in t.get("annotations") or []:
            for seg in ann.get("result") or []:
                total += 1
                if len(rows) >= limit:
                    continue
                v = seg.get("value") or {}
                labels = v.get("timeserieslabels") or []
                start, end = v.get("start") or "", v.get("end") or ""
                sec = None
                try:
                    a_ = datetime.strptime(start, "%Y-%m-%d %H:%M:%S.%f")
                    b_ = datetime.strptime(end, "%Y-%m-%d %H:%M:%S.%f")
                    sec = round((b_ - a_).total_seconds(), 2)
                except ValueError:
                    pass
                leaf_lbl = labels[-1] if labels else ""
                rows.append({
                    "seg_key": f"{t.get('id')}|{start}|{end}|{leaf_lbl}",
                    "task_id": t.get("id"),
                    "sample_code": code,
                    # 根那一级：老前端只认这个字段，别改它的含义
                    "label": labels[0] if labels else "",
                    # **整条链**（[抓挠, 抓挠-躯干]）。只给根的话，明细表里永远是
                    # 「抓挠」，跟上面按类别统计出来的「抓挠-躯干 15」对不上，
                    # 人会以为二级标签没导进去——其实导出文件里一直是全的
                    "labels": labels,
                    "start": start,
                    "end": end,
                    "seconds": sec,
                    # 老数据集没有这两个字段，前端要能忍
                    "start_ms": v.get("start_ms"),
                    "end_ms": v.get("end_ms"),
                })
    return {"total": total, "truncated": total > len(rows), "rows": rows}


def label_stats(names: list[str]) -> dict:
    """按类别统计这些数据集的段数和时长，用来看类别均不均衡。

    直接读各自的 merged_tmp.json 现算，不读 meta.json 里的汇总：
    label_seconds 是后加的字段，之前导出的数据集里没有；而"哪些类别不够、要不要
    补采"这种判断，最不该因为"这份数据集导得早"就少一块。现算就都有。

    多选是重点。单份数据集看均衡没什么意义——真正要回答的是"我手上所有训练数据
    加起来，抓挠占多少"，而数据是一批批攒的，答案只能跨数据集看。
    """
    per: dict[str, Counter] = {}
    per_sec: dict[str, Counter] = {}
    # 细类（整条链的最后一级）的那一份。导出文件里 timeserieslabels 存的是
    # **整条链** [抓挠, 抓挠-躯干]，之前统计只取 labels[0]，于是「抓挠 1125 秒」
    # 底下 34 段躯干、94 段头颈耳全看不见——而要判断"够不够训二级"恰恰得看这个。
    # 键是 (根, 叶)：叶子名要挂回自己的根，不然排序和占比算不出层次
    per_leaf: dict[str, Counter] = {}
    per_leaf_sec: dict[str, Counter] = {}
    # 细类的整条链（[舔, 舔-前爪, 舔-前左爪]）：训练时「太少的并进上一级」要知道上一级是谁
    leaf_chain: dict[tuple[str, str], list[str]] = {}
    # 比训练窗口（默认 2 秒）短的片段有几段：这些不补齐的话训练时会被丢掉 / 被多数投票吞掉，
    # 训练页「短促动作补齐」按这个数默认勾、给人看（不按类别名猜——抓挠也常常很短）
    short_c: Counter = Counter()
    short_leaf: Counter = Counter()
    missing: list[str] = []
    for name in names:
        if not _NAME_RE.match(name):
            continue
        path = os.path.join(settings.nas_root, TRAIN_DIR, name, "merged_tmp.json")
        if not os.path.isfile(path):
            missing.append(name)
            continue
        with open(path, encoding="utf-8") as f:
            tasks = json.load(f)
        c, s = Counter(), Counter()
        lc, ls = Counter(), Counter()
        for t_ in tasks:
            for ann in t_.get("annotations") or []:
                for seg in ann.get("result") or []:
                    v = seg.get("value") or {}
                    labels = v.get("timeserieslabels") or []
                    if not labels:
                        continue
                    try:
                        a_ = datetime.strptime(v.get("start") or "", "%Y-%m-%d %H:%M:%S.%f")
                        b_ = datetime.strptime(v.get("end") or "", "%Y-%m-%d %H:%M:%S.%f")
                        sec = (b_ - a_).total_seconds()
                    except ValueError:
                        sec = 0.0
                    c[labels[0]] += 1
                    s[labels[0]] += sec
                    if 0 < sec < SHORT_WINDOW_S:
                        short_c[labels[0]] += 1
                        short_leaf[(labels[0], labels[-1])] += 1
                    lc[(labels[0], labels[-1])] += 1
                    ls[(labels[0], labels[-1])] += sec
                    leaf_chain.setdefault((labels[0], labels[-1]), list(labels))
        per[name] = c
        per_sec[name] = s
        per_leaf[name] = lc
        per_leaf_sec[name] = ls

    total_c, total_s = Counter(), Counter()
    leaf_c, leaf_s = Counter(), Counter()
    for name in per:
        total_c.update(per[name])
        total_s.update(per_sec[name])
        leaf_c.update(per_leaf[name])
        leaf_s.update(per_leaf_sec[name])
    grand = sum(total_s.values()) or 1.0

    def _children(root: str) -> list[dict]:
        """这个大类底下各细类。没打过二级标签的那部分也要单独摆出来。

        **「未细分」不能省。** 抓挠 129 段里有 94 段头颈耳、34 段躯干，还剩
        1 段只标到「抓挠」——省掉的话各细类加起来对不上大类，人会以为统计错了。
        占比按**本大类内部**算，不是全局：要回答的是"抓挠里头颈耳占多少"。
        """
        kids = [(leaf, leaf_c[(root, leaf)], leaf_s[(root, leaf)])
                for (r, leaf) in leaf_s if r == root]
        base = total_s[root] or 1.0
        return [
            {
                "label": leaf if leaf != root else f"{root}（未细分）",
                "is_root_only": leaf == root,
                "chain": leaf_chain.get((root, leaf), [root, leaf]),
                "n_segments": n,
                "n_short": short_leaf[(root, leaf)],
                "seconds": round(sec, 1),
                "pct_in_parent": round(sec / base * 100, 1),
                "by_dataset": {d: round(per_leaf_sec[d][(root, leaf)], 1)
                               for d in per if per_leaf_sec[d][(root, leaf)] > 0},
            }
            for leaf, n, sec in sorted(kids, key=lambda x: -x[2])
        ]

    rows = [
        {
            "label": k,
            "n_segments": total_c[k],
            "n_short": short_c[k],
            "seconds": round(total_s[k], 1),
            "hours": round(total_s[k] / 3600, 3),
            "pct": round(total_s[k] / grand * 100, 2),
            # 每份数据集各贡献了多少秒，一眼看出"这个类别只有某一批有"
            "by_dataset": {n: round(per_sec[n][k], 1) for n in per if per_sec[n][k] > 0},
            # 大类底下的细类。**大类够不等于细类够**：抓挠 1125 秒看着很多，
            # 摊到头颈耳/躯干/肩胸上可能某一类只有几十秒，训不出来。
            #
            # **字段名不能叫 children**：antd 的 Table 会把 dataSource 里的
            # children 当成树形子行自动展开，跟界面自己写的明细表叠在一起，
            # 每个细类出现两次（实测 2026-09-23，而且第二份用外层的列渲染，
            # 占比那格是空的）。换个名字比在前端关掉那个默认行为稳——
            # 关掉要记得关，换名字是忘不掉的
            "sub_labels": _children(k),
        }
        for k in sorted(total_s, key=lambda x: -total_s[x])
    ]
    return {
        "datasets": list(per),
        "missing": missing,
        "total_hours": round(grand / 3600, 2),
        "total_segments": sum(total_c.values()),
        "rows": rows,
    }


def check_dataset(name: str, max_examples: int = 200) -> dict:
    """
    体检这份导出：有没有重复的段、有没有时间上压在一起的段。

    为什么要查：
      - 完全相同的段进两次 = 同一份数据在训练里被数了两遍，等于偷偷加权
      - 同一任务里两段时间重叠：同类别的说明该合成一段；不同类别的是矛盾标注
        （同一段时间既是活动又是抓挠），模型学到的是噪声
      - 同一个样本出现在两个任务里（比如同一份数据建了两次任务），两边都审过的话
        同一段时间会以两条记录进训练集——这是最难自己发现的一种重复

    只看导出文件本身，不回数据库——要查的就是"喂给训练的这份有没有毛病"。
    """
    data = read_segments(name, limit=10**9)
    rows = data["rows"]

    def _t(v: str) -> datetime | None:
        try:
            return datetime.strptime(v, "%Y-%m-%d %H:%M:%S.%f")
        except ValueError:
            return None

    exact: dict[tuple, int] = {}
    bad_range: list[dict] = []
    by_task: dict[int, list[dict]] = {}
    by_sample: dict[str, set[int]] = {}
    for r in rows:
        key = (r["task_id"], r["label"], r["start"], r["end"])
        exact[key] = exact.get(key, 0) + 1
        if r["seconds"] is None or r["seconds"] <= 0:
            bad_range.append(r)
        by_task.setdefault(r["task_id"], []).append(r)
        if r["sample_code"]:
            by_sample.setdefault(r["sample_code"], set()).add(r["task_id"])

    dup_rows = [
        {"task_id": k[0], "label": k[1], "start": k[2], "end": k[3], "count": n}
        for k, n in exact.items()
        if n > 1
    ]

    overlaps: list[dict] = []
    n_overlap_total = 0
    for task_id, segs in by_task.items():
        parsed = []
        for r in segs:
            a_, b_ = _t(r["start"]), _t(r["end"])
            if a_ and b_ and b_ > a_:
                parsed.append((a_, b_, r))
        parsed.sort(key=lambda x: x[0])
        for i in range(len(parsed) - 1):
            a1, b1, r1 = parsed[i]
            # 只跟后面那些"开始时间早于我结束时间"的比，排完序之后一撞上就可以停
            for j in range(i + 1, len(parsed)):
                a2, b2, r2 = parsed[j]
                if a2 >= b1:
                    break
                sec = (min(b1, b2) - a2).total_seconds()
                if sec <= 0:
                    continue
                # 完全一样的两条上面按「完全重复」报过了，这里不再当成重叠重复报一遍
                if (
                    r1["label"] == r2["label"]
                    and r1["start"] == r2["start"]
                    and r1["end"] == r2["end"]
                ):
                    continue
                n_overlap_total += 1
                if len(overlaps) < max_examples:
                    overlaps.append({
                        "task_id": task_id,
                        "sample_code": r1["sample_code"],
                        "label_a": r1["label"], "start_a": r1["start"], "end_a": r1["end"],
                        "label_b": r2["label"], "start_b": r2["start"], "end_b": r2["end"],
                        "overlap_sec": round(sec, 2),
                        "same_label": r1["label"] == r2["label"],
                    })

    shared = [
        {"sample_code": code, "task_ids": sorted(tids)}
        for code, tids in by_sample.items()
        if len(tids) > 1
    ]

    return {
        "n_segments": len(rows),
        "n_exact_dups": sum(n - 1 for n in exact.values() if n > 1),
        "exact_dups": dup_rows[:max_examples],
        "n_overlaps": n_overlap_total,
        "overlaps": overlaps,
        "n_bad_range": len(bad_range),
        "bad_range": bad_range[:max_examples],
        "shared_samples": shared[:max_examples],
        "n_shared_samples": len(shared),
    }


def delete_dataset(name: str) -> None:
    """删掉 NAS 上这个数据集目录。名字先过一遍白名单，别让 ../ 之类的跑出去。"""
    if not _NAME_RE.match(name):
        raise TrainingExportError("数据集名不合法")
    root = os.path.realpath(os.path.join(settings.nas_root, TRAIN_DIR))
    full = os.path.realpath(os.path.join(root, name))
    if full != root and not full.startswith(root + os.sep):
        raise TrainingExportError("非法路径")
    if not os.path.isdir(full):
        raise TrainingExportError("这个数据集不存在")
    shutil.rmtree(full)


_DIRTY_CACHE: dict[str, tuple[float, int, int]] = {}


def dirty_reason_of(label: str | None, seconds: float | None) -> tuple[str | None, str | None]:
    """基于物理时长常识识别疑似脏数据片段，返回 (原因文案, 级别 error|warning)。"""
    if seconds is None:
        return None, None
    lb = str(label or "")
    sec = float(seconds)
    if "抓挠" in lb:
        if sec >= 60.0:
            return "抓挠超长 ≥60s（极高概率走路/蹦跳误标）", "error"
        if sec >= 25.0:
            return "抓挠偏长 ≥25s（建议核对）", "warning"
    if ("甩头" in lb or "抖身" in lb or "甩身体" in lb) and sec >= 10.0:
        return "甩头/抖身超长 ≥10s", "warning"
    if 0 < sec < 0.5:
        return "超短碎片 <0.5s", "warning"
    return None, None


def _count_dirty_in_dataset(ds_dir: str) -> tuple[int, int]:
    jp = os.path.join(ds_dir, "merged_tmp.json")
    if not os.path.isfile(jp):
        return 0, 0
    try:
        mt = os.path.getmtime(jp)
    except OSError:
        return 0, 0
    cached = _DIRTY_CACHE.get(jp)
    if cached and cached[0] == mt:
        return cached[1], cached[2]
    n_dirty = 0
    n_severe = 0
    try:
        with open(jp, encoding="utf-8") as f:
            tasks = json.load(f)
        for t in (tasks if isinstance(tasks, list) else []):
            for ann in (t.get("annotations") or []):
                for r in (ann.get("result") or []):
                    val = r.get("value") or {}
                    lbs = val.get("timeserieslabels") or val.get("labels") or []
                    if not lbs:
                        continue
                    st, en = val.get("start"), val.get("end")
                    dur = 0.0
                    if isinstance(st, (int, float)) and isinstance(en, (int, float)):
                        dur = float(en - st)
                        if dur > 10000:
                            dur /= 1000.0
                    elif isinstance(st, str) and isinstance(en, str):
                        try:
                            t0 = datetime.fromisoformat(st.replace("Z", "+00:00"))
                            t1 = datetime.fromisoformat(en.replace("Z", "+00:00"))
                            dur = (t1 - t0).total_seconds()
                        except Exception:
                            pass
                    reason, sev = dirty_reason_of(lbs[0], dur)
                    if reason:
                        n_dirty += 1
                        if sev == "error":
                            n_severe += 1
    except Exception:
        return 0, 0
    _DIRTY_CACHE[jp] = (mt, n_dirty, n_severe)
    return n_dirty, n_severe


def list_datasets() -> list[dict]:
    root = os.path.join(settings.nas_root, TRAIN_DIR)
    if not os.path.isdir(root):
        return []
    out = []
    for d in sorted(os.listdir(root), reverse=True):
        ds_dir = os.path.join(root, d)
        p = os.path.join(ds_dir, "meta.json")
        if not os.path.isfile(p):
            continue
        try:
            with open(p, encoding="utf-8") as f:
                item = json.load(f)
            nd, ns = _count_dirty_in_dataset(ds_dir)
            item["n_dirty"] = nd
            item["n_dirty_severe"] = ns
            out.append(item)
        except (OSError, ValueError):
            continue
    return out


def _review_path(name: str) -> str:
    if not _NAME_RE.match(name):
        raise TrainingExportError("数据集名不合法")
    return os.path.join(settings.nas_root, TRAIN_DIR, name, "review.json")


def load_checked_keys(name: str) -> set[str]:
    rp = _review_path(name)
    if not os.path.isfile(rp):
        return set()
    try:
        with open(rp, encoding="utf-8") as f:
            data = json.load(f)
        return set(data.get("checked") or [])
    except Exception:
        return set()


def _global_review_path() -> str:
    return os.path.join(settings.nas_root, TRAIN_DIR, "_global_checked.json")


def load_global_checked() -> dict:
    """读取全局已核对记录（跨所有训练集生效，按 item_id 和 seg_key 双索引）。"""
    gp = _global_review_path()
    if os.path.isfile(gp):
        try:
            with open(gp, encoding="utf-8") as f:
                d = json.load(f)
            return {
                "keys": dict(d.get("keys") or {}),
                "item_ids": dict(d.get("item_ids") or {}),
            }
        except Exception:
            pass
    # 首次初始化：把各数据集已有的 review.json 汇总进全局索引
    out: dict = {"keys": {}, "item_ids": {}}
    root = os.path.join(settings.nas_root, TRAIN_DIR)
    if os.path.isdir(root):
        for nm in os.listdir(root):
            rp = os.path.join(root, nm, "review.json")
            if not os.path.isfile(rp):
                continue
            try:
                ck = json.load(open(rp, encoding="utf-8")).get("checked") or []
                for k in ck:
                    out["keys"].setdefault(k, {"source": nm})
            except Exception:
                continue
    return out


def _safe_write_json(path: str, obj: dict) -> None:
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)
        os.replace(tmp, path)
    except OSError:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass
        with open(path, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False)


def _with_file_lock(lock_path: str, fn):
    import fcntl
    with open(lock_path, "a+", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            return fn()
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def load_checked_meta(name: str) -> dict[str, dict]:
    rp = _review_path(name)
    if not os.path.isfile(rp):
        return {}
    try:
        with open(rp, encoding="utf-8") as f:
            d = json.load(f)
        m = d.get("meta")
        return dict(m) if isinstance(m, dict) else {}
    except Exception:
        return {}


def update_global_checked(
    source_name: str,
    keys: list[str],
    checked: bool,
    item_ids: list[int] | None = None,
    user_id: int | None = None,
    user_name: str | None = None,
) -> None:
    gp = _global_review_path()
    def _do():
        data = load_global_checked()
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M")
        rec = {"source": source_name, "at": now_str}
        if user_name:
            rec["by"] = user_name
        if user_id is not None:
            rec["by_id"] = int(user_id)
        if checked:
            for k in keys:
                data["keys"][k] = dict(rec)
            for iid in (item_ids or []):
                data["item_ids"][str(int(iid))] = dict(rec)
        else:
            for k in keys:
                data["keys"].pop(k, None)
            for iid in (item_ids or []):
                data["item_ids"].pop(str(int(iid)), None)
        _safe_write_json(gp, data)
    _with_file_lock(gp + ".lock", _do)


def set_checked_keys(
    name: str,
    keys: list[str],
    checked: bool,
    item_ids: list[int] | None = None,
    user_id: int | None = None,
    user_name: str | None = None,
) -> int:
    rp = _review_path(name)
    if not os.path.isdir(os.path.dirname(rp)):
        raise TrainingExportError("数据集不存在")
    def _do():
        cur = load_checked_keys(name)
        meta = load_checked_meta(name)
        now_str = datetime.now().strftime("%Y-%m-%d %H:%M")
        rec = {"at": now_str}
        if user_name:
            rec["by"] = user_name
        if user_id is not None:
            rec["by_id"] = int(user_id)
        if checked:
            cur.update(keys)
            for k in keys:
                meta[k] = dict(rec)
        else:
            cur.difference_update(keys)
            for k in keys:
                meta.pop(k, None)
        _safe_write_json(rp, {"checked": sorted(cur), "meta": meta})
        return len(cur)
    n = _with_file_lock(rp + ".lock", _do)
    try:
        update_global_checked(name, keys, checked, item_ids=item_ids, user_id=user_id, user_name=user_name)
    except Exception:
        pass
    return n


def remove_segments_from_dataset(name: str, keys: list[str]) -> dict:
    """直接从已导出的 merged_tmp.json 里拿掉指定片段，并实时重算 meta.json。"""
    if not _NAME_RE.match(name):
        raise TrainingExportError("数据集名不合法")
    if not keys:
        raise TrainingExportError("未指定要拿掉的片段")
    base = os.path.join(settings.nas_root, TRAIN_DIR, name)
    jp = os.path.join(base, "merged_tmp.json")
    mp = os.path.join(base, "meta.json")
    if not os.path.isfile(jp) or not os.path.isfile(mp):
        raise TrainingExportError("这个数据集没有导出文件或 meta.json")

    key_set = set(keys)
    with open(jp, encoding="utf-8") as f:
        tasks = json.load(f)
    with open(mp, encoding="utf-8") as f:
        meta = json.load(f)

    removed = 0
    new_tasks = []
    labels: dict[str, int] = {}
    label_sec: dict[str, float] = {}
    tree_map: dict[str, dict] = {}
    total_sec = 0.0
    n_segments = 0

    for t in tasks:
        tid = t.get("id")
        task_has_seg = False
        new_anns = []
        for ann in t.get("annotations") or []:
            new_res = []
            for seg in ann.get("result") or []:
                v = seg.get("value") or {}
                chain = v.get("timeserieslabels") or []
                start, end = v.get("start") or "", v.get("end") or ""
                leaf = chain[-1] if chain else ""
                k = f"{tid}|{start}|{end}|{leaf}"
                if k in key_set:
                    removed += 1
                    continue
                new_res.append(seg)
                task_has_seg = True
                n_segments += 1
                sec = 0.0
                if v.get("start_ms") is not None and v.get("end_ms") is not None:
                    sec = max(0.0, (float(v["end_ms"]) - float(v["start_ms"])) / 1000.0)
                else:
                    try:
                        a_ = datetime.strptime(start, "%Y-%m-%d %H:%M:%S.%f")
                        b_ = datetime.strptime(end, "%Y-%m-%d %H:%M:%S.%f")
                        sec = max(0.0, (b_ - a_).total_seconds())
                    except ValueError:
                        sec = 0.0
                total_sec += sec
                if leaf:
                    labels[leaf] = labels.get(leaf, 0) + 1
                    label_sec[leaf] = label_sec.get(leaf, 0.0) + sec
                    root = chain[0]
                    rn = tree_map.setdefault(root, {"n": 0, "sec": 0.0, "children": {}})
                    rn["n"] += 1
                    rn["sec"] += sec
                    if len(chain) > 1:
                        cn = rn["children"].setdefault(leaf, {"n": 0, "sec": 0.0})
                        cn["n"] += 1
                        cn["sec"] += sec
            if new_res:
                new_anns.append({**ann, "result": new_res})
        if task_has_seg:
            new_tasks.append({**t, "annotations": new_anns})

    if removed == 0:
        return {
            "removed": 0,
            "n_tasks": meta.get("n_tasks", len(new_tasks)),
            "n_segments": meta.get("n_segments", n_segments),
            "total_hours": meta.get("total_hours", round(total_sec / 3600.0, 2)),
        }

    labels = dict(sorted(labels.items(), key=lambda x: -x[1]))
    label_sec_r = {k: round(label_sec[k], 1) for k in labels}
    label_tree = []
    for root, info in sorted(tree_map.items(), key=lambda x: -x[1]["n"]):
        node: dict = {"label": root, "n": info["n"], "sec": round(info["sec"], 1), "depth": 1}
        if info["children"]:
            node["children"] = [
                {"label": ck, "n": cv["n"], "sec": round(cv["sec"], 1), "depth": 2}
                for ck, cv in sorted(info["children"].items(), key=lambda x: -x[1]["n"])
            ]
        label_tree.append(node)

    meta["n_tasks"] = len(new_tasks)
    meta["n_segments"] = n_segments
    meta["total_hours"] = round(total_sec / 3600.0, 2)
    meta["labels"] = labels
    meta["label_seconds"] = label_sec_r
    meta["label_tree"] = label_tree

    tmp_j = jp + ".tmp"
    with open(tmp_j, "w", encoding="utf-8") as f:
        json.dump(new_tasks, f, ensure_ascii=False)
    os.replace(tmp_j, jp)

    tmp_m = mp + ".tmp"
    with open(tmp_m, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    os.replace(tmp_m, mp)

    # 同步清理 review.json 里被拿掉的 key
    set_checked_keys(name, list(key_set), False)

    return {
        "removed": removed,
        "n_tasks": meta["n_tasks"],
        "n_segments": meta["n_segments"],
        "total_hours": meta["total_hours"],
    }

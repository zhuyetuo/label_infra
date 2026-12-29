"""上游行为识别模型快照服务：支持用任意服务端/端侧行为模型（#83/#82/未来新模型）
批量跑指定日期范围并保存独立快照，不覆盖库内 AI 预标和人工标注，方便多模型横向对比。"""
from __future__ import annotations

import asyncio
import json
import os
import re
import uuid
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import func, select

from app.db.session import SessionLocal
from app.models.sample import Sample

SUITE_DIR = Path(os.environ.get("NAS_ROOT", "/home/toky/ai_data")) / ".skin_suite"
SNAP_DIR = SUITE_DIR / "snapshots"
SNAPS_META = SUITE_DIR / "snapshots.json"

_RUNNING_TASKS: dict[str, asyncio.Task] = {}


def _ensure_dir() -> None:
    SNAP_DIR.mkdir(parents=True, exist_ok=True)


def _read_snaps() -> list[dict]:
    if not SNAPS_META.exists():
        return []
    try:
        return json.loads(SNAPS_META.read_text(encoding="utf-8"))
    except Exception:
        return []


def _write_snaps(snaps: list[dict]) -> None:
    _ensure_dir()
    SNAPS_META.write_text(json.dumps(snaps, ensure_ascii=False, indent=2), encoding="utf-8")


def list_snapshots() -> list[dict]:
    return _read_snaps()


async def list_snapshots_with_pending() -> list[dict]:
    """列出所有快照，并自动检测库内 samples 表里是否有晚于每个快照 date_to 的新数据。"""
    snaps = _read_snaps()
    if not snaps:
        return []

    date_tos = []
    for s in snaps:
        dt = s.get("date_to")
        if dt:
            try:
                date_tos.append(date.fromisoformat(str(dt)))
            except Exception:
                pass

    # Query distinct dates > min(date_to) and overall latest date
    day_counts: list[tuple[date, int]] = []
    latest_date: date | None = None
    try:
        async with SessionLocal() as db:
            latest_date = (
                await db.execute(
                    select(func.max(Sample.session_date)).where(Sample.imu_csv_path.isnot(None))
                )
            ).scalar()
            if date_tos and latest_date:
                min_dt = min(date_tos)
                if latest_date > min_dt:
                    rows = (
                        await db.execute(
                            select(Sample.session_date, func.count(Sample.id))
                            .where(
                                Sample.imu_csv_path.isnot(None),
                                Sample.session_date > min_dt,
                            )
                            .group_by(Sample.session_date)
                            .order_by(Sample.session_date)
                        )
                    ).all()
                    day_counts = [(r[0], int(r[1])) for r in rows if r[0] is not None]
    except Exception:
        pass

    latest_str = latest_date.isoformat() if latest_date else None
    out = []
    for s in snaps:
        item = dict(s)
        item["latest_data_date"] = latest_str
        item["pending_days"] = 0
        item["pending_from"] = None
        item["pending_to"] = None
        item["pending_samples"] = 0
        if item.get("status") == "done" and item.get("date_to"):
            try:
                cur_to = date.fromisoformat(str(item["date_to"]))
                newer = [(d, c) for d, c in day_counts if d > cur_to]
                if newer:
                    item["pending_days"] = len(newer)
                    item["pending_from"] = newer[0][0].isoformat()
                    item["pending_to"] = newer[-1][0].isoformat()
                    item["pending_samples"] = sum(c for _, c in newer)
            except Exception:
                pass
        out.append(item)
    return out


def _replace_date_in_name(name: str, old_to: str, new_to: str) -> str:
    """续跑完成后自动把快照名里的截止日期从旧日期更新成新日期。"""
    if not name or not old_to or not new_to:
        return name
    try:
        d_old = date.fromisoformat(old_to)
        d_new = date.fromisoformat(new_to)
    except Exception:
        return name
    out = name.replace(old_to, new_to)
    out = out.replace(d_old.strftime("%m-%d"), d_new.strftime("%m-%d"))
    out = out.replace(d_old.strftime("%m/%d"), d_new.strftime("%m/%d"))
    old_short = f"{d_old.month}/{d_old.day}"
    new_short = f"{d_new.month}/{d_new.day}"
    if old_short != d_old.strftime("%m/%d"):
        out = out.replace(old_short, new_short)
    return out


def load_snapshot_rows(snap_id: str) -> list[dict]:
    p = SNAP_DIR / f"{snap_id}.json"
    if not p.exists():
        return []
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return []


def delete_snapshot(snap_id: str) -> bool:
    t = _RUNNING_TASKS.pop(snap_id, None)
    if t and not t.done():
        t.cancel()
    snaps = _read_snaps()
    nxt = [s for s in snaps if s.get("id") != snap_id]
    if len(nxt) == len(snaps):
        return False
    _write_snaps(nxt)
    p = SNAP_DIR / f"{snap_id}.json"
    if p.exists():
        p.unlink(missing_ok=True)
    return True


def _tag_num(tag: str) -> int:
    m = re.search(r"(\d+)", str(tag))
    return int(m.group(1)) if m else -1


async def list_upstream_models() -> list[dict]:
    """列出所有可用于生成快照的服务端与端侧行为识别模型（按编号倒序，最新的排前面）。"""
    from app.services import algo_client, edge_client

    out: list[dict] = []
    try:
        s_models = await algo_client.models()
        s_models_sorted = sorted(s_models, key=lambda x: _tag_num(x.get("tag", "")), reverse=True)
        for m in s_models_sorted:
            tag = m.get("tag")
            if not tag or tag == "default":
                continue
            tr = m.get("train") or {}
            mtype = tr.get("model_type") or m.get("name") or ""
            f1 = tr.get("macro_f1")
            f1_str = f" · F1 {f1*100:.1f}%" if isinstance(f1, (int, float)) else ""
            out.append({
                "spec": f"srv:{tag}@viterbi_precise",
                "group": "server",
                "tag": tag,
                "label": f"[服务端] {tag} ({mtype}){f1_str}",
            })
    except Exception:
        pass

    try:
        e_models = await edge_client.available()
        e_models_sorted = sorted(e_models, key=lambda x: _tag_num(x.get("tag", "")), reverse=True)
        for m in e_models_sorted:
            tag = m.get("tag")
            if not tag:
                continue
            kind = m.get("kind") or ""
            eg = m.get("edge") or {}
            f1 = eg.get("macro_f1")
            f1_str = f" · F1 {f1*100:.1f}%" if isinstance(f1, (int, float)) else ""
            out.append({
                "spec": f"edge:{tag}@board",
                "group": "edge",
                "tag": tag,
                "label": f"[端侧板上] {tag} ({kind}){f1_str}",
            })
    except Exception:
        pass

    return out


def _parse_ts(ts: Any) -> datetime | None:
    if not ts:
        return None
    if isinstance(ts, (int, float)):
        try:
            v = float(ts)
            if v > 1e12:
                v /= 1000.0
            return datetime.fromtimestamp(v)
        except Exception:
            return None
    s = str(ts).strip().replace("T", " ").replace("Z", "")
    for fmt in ("%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"):
        try:
            return datetime.strptime(s[:26], fmt)
        except Exception:
            pass
    return None



_ACTIVE_SEG_KEYS = (
    "活动", "行走", "奔跑", "跑跳", "玩耍",
    "甩头", "甩头/抖身", "摇摆",
    "进食", "饮水", "舔", "舔舐", "啃", "啃咬物体",
    "吠叫", "人狗互动", "蹭", "嗅闻",
)


def _extract_active_points(segs_map: dict) -> list[datetime]:
    """收集所有非静息活动时间点（含长活动段的起点/每5分钟插值点/终点），防止在长「活动」段中间抓挠被误算成打断睡眠。"""
    pts: list[datetime] = []
    for k, segs in (segs_map or {}).items():
        if not segs:
            continue
        if not (k in _ACTIVE_SEG_KEYS or any(k.startswith(p + "-") for p in _ACTIVE_SEG_KEYS)):
            continue
        min_dur = 30.0 if (k == "活动" or k.startswith("活动-")) else 10.0
        for seg in segs:
            a_act = _parse_ts(seg.get("start_ts"))
            b_act = _parse_ts(seg.get("end_ts"))
            if a_act and b_act and (b_act - a_act).total_seconds() < min_dur:
                # 忽略睡醒抓挠前短暂的 1~10s 翻身/起身微动，只把持续活动算作非睡眠
                continue
            if b_act:
                pts.append(b_act)
            if a_act:
                pts.append(a_act)
                if b_act and (b_act - a_act).total_seconds() > 300.0:
                    cur = a_act + timedelta(seconds=300)
                    while cur < b_act:
                        pts.append(cur)
                        cur += timedelta(seconds=300)
    return pts


def _count_rest_interrupted(evs: list[tuple], active_ends: list) -> int:
    """统计“静息态打断抓挠”：某次抓挠开始前 10 分钟内无任何活动或抓挠（不受主人晚睡作息影响）。"""
    if not evs:
        return 0
    cnt = 0
    # Combine previous scratch ends and other active motion ends
    all_ends = sorted([b for _, b, _ in evs] + list(active_ends))
    import bisect
    for a, _, _ in evs:
        # Find latest activity/scratch ending strictly before `a`
        pos = bisect.bisect_left(all_ends, a)
        if pos == 0:
            # First event of the day/window: count as rest-interrupted only if in quiet hours (0~6 or 22~24)
            if a.hour < 6 or a.hour >= 22:
                cnt += 1
        else:
            prev_end = all_ends[pos - 1]
            if (a - prev_end).total_seconds() >= 600.0:
                cnt += 1
    return cnt


def _proxy_tier_from_rate(rate: float, dur_min: float, ev_cnt: int) -> str:
    """无问答/无真值时基于速率的保守代理分档（与 PM C档映射对齐）。"""
    if rate >= 1.2 or (ev_cnt >= 25 and dur_min >= 2.0):
        return "S2"
    if rate >= 0.55 or (ev_cnt >= 10 and dur_min >= 0.8):
        return "S1"
    return "S0"



EVENT_CACHE_DIR = Path(os.environ.get("NAS_ROOT", "/home/toky/ai_data")) / ".skin_suite" / "event_cache"


def _spec_cache_dir(behavior_spec: str) -> Path:
    safe = "".join(ch if ch.isalnum() or ch in ("-", "_", ".") else "_" for ch in str(behavior_spec or "default"))
    d = EVENT_CACHE_DIR / safe
    d.mkdir(parents=True, exist_ok=True)
    return d


def _load_day_event_cache(behavior_spec: str, dstr: str) -> dict[int, dict]:
    p = _spec_cache_dir(behavior_spec) / f"{dstr}.json"
    if not p.exists():
        return {}
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            return {int(k): v for k, v in raw.items() if isinstance(v, dict)}
    except Exception:
        pass
    return {}


def _save_day_event_cache(behavior_spec: str, dstr: str, mapping: dict[int, dict]) -> None:
    try:
        p = _spec_cache_dir(behavior_spec) / f"{dstr}.json"
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps({str(k): v for k, v in mapping.items()}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, p)
    except Exception:
        pass


def _extract_sample_events(res: dict) -> dict:
    segs_map = res.get("segments") or {}
    wins = res.get("windows") or []
    span_sec = 3600.0
    if len(wins) >= 2:
        t0 = _parse_ts(wins[0].get("ts"))
        t1 = _parse_ts(wins[-1].get("ts"))
        if t0 and t1 and t1 > t0:
            span_sec = min(3700.0, max(60.0, (t1 - t0).total_seconds()))
    nw_sec = 0.0
    for nw in segs_map.get("未佩戴") or []:
        a, b = _parse_ts(nw.get("start_ts")), _parse_ts(nw.get("end_ts"))
        if a and b and b > a:
            nw_sec += (b - a).total_seconds()
    wear_sec = max(0.0, span_sec - nw_sec)
    evs_out = []
    for seg in segs_map.get("抓挠") or []:
        a, b = _parse_ts(seg.get("start_ts")), _parse_ts(seg.get("end_ts"))
        if a and b and b > a:
            evs_out.append([a.isoformat(), b.isoformat(), round((b - a).total_seconds(), 2)])
    act_out = [dt.isoformat() for dt in _extract_active_points(segs_map)]
    return {"wear_sec": round(wear_sec, 1), "events": evs_out, "active_ends": act_out}


async def _infer_samples_cached(
    samples: list,
    behavior_spec: str,
    on_progress=None,
    concurrency: int = 4,
    batch_size: int = 64,
) -> dict[int, dict]:
    """优先复用事件级磁盘缓存（命中后毫秒级重算）；未命中样本按 4 路并发大 Batch 送推理服务并回写缓存。"""
    from app.services import edge_client

    by_day_cache: dict[str, dict[int, dict]] = {}
    dirty_days: set[str] = set()
    results: dict[int, dict] = {}
    missing: list = []

    for s in samples:
        dstr = str(s.session_date)
        if dstr not in by_day_cache:
            by_day_cache[dstr] = _load_day_event_cache(behavior_spec, dstr)
        hit = by_day_cache[dstr].get(s.id)
        if hit is not None:
            results[s.id] = hit
        else:
            missing.append(s)

    done = len(results)
    ok_cnt = len(results)
    if on_progress and done > 0:
        on_progress(done, ok_cnt)

    if missing:
        sem = asyncio.Semaphore(max(1, concurrency))
        chunks = [missing[i : i + batch_size] for i in range(0, len(missing), batch_size)]

        async def _run_chunk(chunk):
            nonlocal done, ok_cnt
            items = [{"sample_id": s.id, "path": s.imu_csv_path} for s in chunk]
            s_by_id = {s.id: s for s in chunk}
            async with sem:
                try:
                    res_list = await edge_client.dispatch_batch(items, behavior_spec)
                except Exception:
                    done += len(chunk)
                    if on_progress:
                        on_progress(done, ok_cnt)
                    return
            for r in res_list:
                done += 1
                if not r.get("ok") or not r.get("result"):
                    continue
                sid = r.get("sample_id")
                s_obj = s_by_id.get(sid)
                if not s_obj:
                    continue
                ok_cnt += 1
                rec = _extract_sample_events(r["result"])
                results[sid] = rec
                dstr = str(s_obj.session_date)
                by_day_cache.setdefault(dstr, {})[sid] = rec
                dirty_days.add(dstr)
            if on_progress:
                on_progress(done, ok_cnt)

        await asyncio.gather(*[_run_chunk(ch) for ch in chunks])
        for dstr in dirty_days:
            _save_day_event_cache(behavior_spec, dstr, by_day_cache[dstr])

    return results


_SAMPLE_TIME_RE = re.compile(r"(\d{8})[_-](\d{2})(\d{2})(\d{2})")


def _logical_date_str(sample_code: str, session_date: date, day_start_hour: int = 0) -> str:
    """方案 A 睡眠完整日切日：day_start_hour=6 时，00:00~05:59 归入前一天，
    使日期 D 覆盖 [D 06:00, D+1 06:00) 完整白天 + 完整一整夜。"""
    if day_start_hour <= 0:
        return str(session_date)
    m = _SAMPLE_TIME_RE.search(str(sample_code or ""))
    if m:
        try:
            hh = int(m.group(2))
            if hh < day_start_hour:
                return str(session_date - timedelta(days=1))
        except Exception:
            pass
    return str(session_date)


def _update_snap(snap_id: str, patch: dict) -> None:
    snaps = _read_snaps()
    for s in snaps:
        if s.get("id") == snap_id:
            s.update(patch)
            _write_snaps(snaps)
            return


async def _run_snapshot_job(snap_id: str, behavior_spec: str, date_from: str, date_to: str, day_start_hour: int = 6) -> None:
    from app.services import edge_client
    from app.services.dog_name_service import imu_dog_map
    from app.services.skin_link_service import imu_of
    from app.services.skin_suite_service import canonical_dog_name

    try:
        d_lo = date.fromisoformat(date_from)
        d_hi = date.fromisoformat(date_to)
        dog_map = await imu_dog_map()

        q_hi = d_hi + timedelta(days=1) if day_start_hour > 0 else d_hi
        async with SessionLocal() as db:
            raw_samples = (
                await db.execute(
                    select(Sample)
                    .where(
                        Sample.session_date >= d_lo,
                        Sample.session_date <= q_hi,
                        Sample.imu_csv_path.isnot(None),
                    )
                    .order_by(Sample.session_date, Sample.id)
                )
            ).scalars().all()
        if day_start_hour > 0:
            samples = [
                s for s in raw_samples
                if date_from <= _logical_date_str(s.sample_code, s.session_date, day_start_hour) <= date_to
            ]
        else:
            samples = raw_samples

        total = len(samples)
        _update_snap(snap_id, {"total_samples": total, "done_samples": 0, "status": "running"})
        if total == 0:
            _update_snap(snap_id, {"status": "failed", "error": f"{date_from}~{date_to} 范围内没有带 IMU CSV 的样本"})
            return

        # Accumulate per (canonical_dog_name, date_str)
        agg: dict[tuple[str, str], dict] = defaultdict(lambda: {
            "imus": set(),
            "wear_sec": 0.0,
            "events": [], "active_ends": [],  # list of (start_dt, end_dt, dur_s)
        })

        ok_cnt = 0
        done = 0
        def _prog(d_cur: int, o_cur: int):
            nonlocal done, ok_cnt
            done, ok_cnt = d_cur, o_cur
            _update_snap(snap_id, {"done_samples": done, "ok_samples": ok_cnt})

        ev_map = await _infer_samples_cached(samples, behavior_spec, on_progress=_prog, concurrency=4, batch_size=64)
        for s in samples:
            rec = ev_map.get(s.id)
            if not rec:
                continue
            imu = imu_of(s.sample_code) or "UNKNOWN"
            dname = canonical_dog_name(imu, dog_map)
            dstr = _logical_date_str(s.sample_code, s.session_date, day_start_hour)
            bucket = agg[(dname, dstr)]
            bucket["imus"].add(imu)
            bucket["wear_sec"] += float(rec.get("wear_sec") or 0.0)
            for a_s, b_s, dur_s in rec.get("events") or []:
                a, b = _parse_ts(a_s), _parse_ts(b_s)
                if a and b and b > a:
                    bucket["events"].append((a, b, float(dur_s)))
            for ae in rec.get("active_ends") or []:
                b_act = _parse_ts(ae)
                if b_act:
                    bucket["active_ends"].append(b_act)

        # Finalize daily rows
        rows_out = []
        dogs_set = set()
        for (dname, dstr), b in sorted(agg.items()):
            dogs_set.add(dname)
            wear_h = min(24.0, b["wear_sec"] / 3600.0)
            evs = sorted(b["events"], key=lambda x: x[0])
            ev_cnt = len(evs)
            dur_sec = sum(x[2] for x in evs)
            dur_min = dur_sec / 60.0
            max_dur = max((x[2] for x in evs), default=0.0)
            # Clusters: events separated by <= 300s (5 min)
            clusters = 0
            in_cl = False
            for idx in range(1, len(evs)):
                gap = (evs[idx][0] - evs[idx - 1][1]).total_seconds()
                if gap <= 300.0:
                    if not in_cl:
                        clusters += 1
                        in_cl = True
                else:
                    in_cl = False
            night_cnt = sum(1 for a, _, _ in evs if a.hour >= 22 or a.hour < 6)
            deep_night_cnt = sum(1 for a, _, _ in evs if 0 <= a.hour < 5)
            rest_int_cnt = _count_rest_interrupted(evs, b.get("active_ends") or [])
            rate = ev_cnt / max(wear_h, 1.0) if wear_h > 0 else 0.0
            rows_out.append({
                "date": dstr,
                "dog_name": dname,
                "imu": "+".join(sorted(b["imus"])),
                "ai_mode": behavior_spec,
                "wear_hours": round(wear_h, 2),
                "event_count": ev_cnt,
                "duration_min": round(dur_min, 2),
                "max_dur_sec": round(max_dur, 2),
                "cluster_count": clusters,
                "night_event_count": night_cnt,
                "zn": night_cnt,
                "deep_night_event_count": deep_night_cnt,
                "rest_interrupted_count": rest_int_cnt,
                "proxy_tier": _proxy_tier_from_rate(rate, dur_min, ev_cnt),
            })

        _ensure_dir()
        (SNAP_DIR / f"{snap_id}.json").write_text(json.dumps(rows_out, ensure_ascii=False), encoding="utf-8")
        _update_snap(snap_id, {
            "status": "done",
            "done_samples": total,
            "ok_samples": ok_cnt,
            "n_rows": len(rows_out),
            "n_dogs": len(dogs_set),
            "finished_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
            "error": "",
        })
    except asyncio.CancelledError:
        _update_snap(snap_id, {"status": "failed", "error": "已取消"})
    except Exception as e:
        _update_snap(snap_id, {"status": "failed", "error": str(e)})
    finally:
        _RUNNING_TASKS.pop(snap_id, None)


def start_snapshot(name: str, behavior_spec: str, date_from: str, date_to: str, day_start_hour: int = 6) -> dict:
    snap_id = f"snap_{datetime.now(timezone.utc).strftime('%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}"
    meta = {
        "id": snap_id,
        "name": name.strip() or f"{date_from}~{date_to} · {behavior_spec}",
        "behavior_spec": behavior_spec,
        "date_from": date_from,
        "date_to": date_to,
        "day_start_hour": int(day_start_hour),
        "status": "running",
        "total_samples": 0,
        "done_samples": 0,
        "ok_samples": 0,
        "n_rows": 0,
        "n_dogs": 0,
        "error": "",
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
        "finished_at": None,
    }
    snaps = _read_snaps()
    snaps.insert(0, meta)
    _write_snaps(snaps)
    task = asyncio.create_task(_run_snapshot_job(snap_id, behavior_spec, date_from, date_to, day_start_hour=int(day_start_hour)))
    _RUNNING_TASKS[snap_id] = task
    return meta


async def _run_extend_snapshot_job(
    snap_id: str,
    behavior_spec: str,
    prev_meta: dict,
    ext_from: str,
    ext_to: str,
) -> None:
    """增量续跑：只跑 ext_from~ext_to 的新样本，合并到原快照 JSON 中，失败/取消时完整回滚原快照。"""
    from app.services import edge_client
    from app.services.dog_name_service import imu_dog_map
    from app.services.skin_link_service import imu_of
    from app.services.skin_suite_service import canonical_dog_name

    prev_date_to = str(prev_meta.get("date_to") or "")
    prev_total = int(prev_meta.get("total_samples") or 0)
    prev_ok = int(prev_meta.get("ok_samples") or 0)
    prev_rows = load_snapshot_rows(snap_id)

    def _rollback(err_msg: str) -> None:
        _update_snap(snap_id, {
            "status": "done",
            "extending": False,
            "ext_from": None,
            "ext_to": None,
            "total_samples": prev_total,
            "done_samples": prev_total,
            "ok_samples": prev_ok,
            "error": err_msg,
        })

    try:
        day_start_hour = int(prev_meta.get("day_start_hour") or 0)
        d_lo = date.fromisoformat(prev_date_to) if (day_start_hour > 0 and prev_date_to) else date.fromisoformat(ext_from)
        d_hi = date.fromisoformat(ext_to)
        q_hi = d_hi + timedelta(days=1) if day_start_hour > 0 else d_hi
        lo_str = str(d_lo)
        dog_map = await imu_dog_map()

        async with SessionLocal() as db:
            raw_samples = (
                await db.execute(
                    select(Sample)
                    .where(
                        Sample.session_date >= d_lo,
                        Sample.session_date <= q_hi,
                        Sample.imu_csv_path.isnot(None),
                    )
                    .order_by(Sample.session_date, Sample.id)
                )
            ).scalars().all()
        if day_start_hour > 0:
            samples = [
                s for s in raw_samples
                if lo_str <= _logical_date_str(s.sample_code, s.session_date, day_start_hour) <= ext_to
            ]
        else:
            samples = raw_samples

        total = len(samples)
        _update_snap(snap_id, {
            "status": "running",
            "extending": True,
            "ext_from": ext_from,
            "ext_to": ext_to,
            "total_samples": total,
            "done_samples": 0,
            "ok_samples": 0,
            "error": "",
        })
        if total == 0:
            _rollback(f"{ext_from}~{ext_to} 范围内没有带 IMU CSV 的新样本")
            return

        agg: dict[tuple[str, str], dict] = defaultdict(lambda: {
            "imus": set(),
            "wear_sec": 0.0,
            "events": [], "active_ends": [],
        })

        BATCH = 48
        done = 0
        ok_cnt = 0
        for i in range(0, total, BATCH):
            chunk = samples[i : i + BATCH]
            items = [{"sample_id": s.id, "path": s.imu_csv_path} for s in chunk]
            s_by_id = {s.id: s for s in chunk}
            try:
                res_list = await edge_client.dispatch_batch(items, behavior_spec)
            except Exception as e:
                _update_snap(snap_id, {"error": f"增量批次 {i} 失败: {e}"})
                done += len(chunk)
                _update_snap(snap_id, {"done_samples": done})
                continue

            for r in res_list:
                done += 1
                if not r.get("ok") or not r.get("result"):
                    continue
                ok_cnt += 1
                s = s_by_id.get(r.get("sample_id"))
                if not s:
                    continue
                imu = imu_of(s.sample_code) or "UNKNOWN"
                dname = canonical_dog_name(imu, dog_map)
                dstr = _logical_date_str(s.sample_code, s.session_date, day_start_hour)
                bucket = agg[(dname, dstr)]
                bucket["imus"].add(imu)

                res = r["result"]
                segs_map = res.get("segments") or {}
                wins = res.get("windows") or []
                span_sec = 3600.0
                if len(wins) >= 2:
                    t0 = _parse_ts(wins[0].get("ts"))
                    t1 = _parse_ts(wins[-1].get("ts"))
                    if t0 and t1 and t1 > t0:
                        span_sec = min(3700.0, max(60.0, (t1 - t0).total_seconds()))

                nw_sec = 0.0
                for nw in segs_map.get("未佩戴") or []:
                    a, b = _parse_ts(nw.get("start_ts")), _parse_ts(nw.get("end_ts"))
                    if a and b and b > a:
                        nw_sec += (b - a).total_seconds()
                bucket["wear_sec"] += max(0.0, span_sec - nw_sec)

                for seg in segs_map.get("抓挠") or []:
                    a, b = _parse_ts(seg.get("start_ts")), _parse_ts(seg.get("end_ts"))
                    if a and b and b > a:
                        bucket["events"].append((a, b, (b - a).total_seconds()))
                bucket["active_ends"].extend(_extract_active_points(segs_map))

            _update_snap(snap_id, {"done_samples": done, "ok_samples": ok_cnt})

        # Build new daily rows
        new_rows_map: dict[tuple[str, str], dict] = {}
        for r in prev_rows:
            k = (str(r.get("dog_name") or ""), str(r.get("date") or ""))
            if k[0] and k[1]:
                new_rows_map[k] = r

        for (dname, dstr), b in sorted(agg.items()):
            wear_h = min(24.0, b["wear_sec"] / 3600.0)
            evs = sorted(b["events"], key=lambda x: x[0])
            ev_cnt = len(evs)
            dur_sec = sum(x[2] for x in evs)
            dur_min = dur_sec / 60.0
            max_dur = max((x[2] for x in evs), default=0.0)
            clusters = 0
            in_cl = False
            for idx in range(1, len(evs)):
                gap = (evs[idx][0] - evs[idx - 1][1]).total_seconds()
                if gap <= 300.0:
                    if not in_cl:
                        clusters += 1
                        in_cl = True
                else:
                    in_cl = False
            night_cnt = sum(1 for a, _, _ in evs if a.hour >= 22 or a.hour < 6)
            deep_night_cnt = sum(1 for a, _, _ in evs if 0 <= a.hour < 5)
            rest_int_cnt = _count_rest_interrupted(evs, b.get("active_ends") or [])
            rate = ev_cnt / max(wear_h, 1.0) if wear_h > 0 else 0.0
            new_rows_map[(dname, dstr)] = {
                "date": dstr,
                "dog_name": dname,
                "imu": "+".join(sorted(b["imus"])),
                "ai_mode": behavior_spec,
                "wear_hours": round(wear_h, 2),
                "event_count": ev_cnt,
                "duration_min": round(dur_min, 2),
                "max_dur_sec": round(max_dur, 2),
                "cluster_count": clusters,
                "night_event_count": night_cnt,
                "zn": night_cnt,
                "deep_night_event_count": deep_night_cnt,
                "rest_interrupted_count": rest_int_cnt,
                "proxy_tier": _proxy_tier_from_rate(rate, dur_min, ev_cnt),
            }

        merged_rows = [v for _, v in sorted(new_rows_map.items(), key=lambda kv: (kv[0][0], kv[0][1]))]
        dogs_set = {r["dog_name"] for r in merged_rows if r.get("dog_name")}
        new_name = _replace_date_in_name(str(prev_meta.get("name") or ""), prev_date_to, ext_to)

        _ensure_dir()
        (SNAP_DIR / f"{snap_id}.json").write_text(json.dumps(merged_rows, ensure_ascii=False), encoding="utf-8")
        _update_snap(snap_id, {
            "name": new_name,
            "date_to": ext_to,
            "status": "done",
            "extending": False,
            "ext_from": None,
            "ext_to": None,
            "total_samples": prev_total + total,
            "done_samples": prev_total + total,
            "ok_samples": prev_ok + ok_cnt,
            "n_rows": len(merged_rows),
            "n_dogs": len(dogs_set),
            "finished_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
            "error": "",
        })
    except asyncio.CancelledError:
        _rollback("增量续跑已取消")
    except Exception as e:
        _rollback(f"增量续跑失败: {e}")
    finally:
        _RUNNING_TASKS.pop(snap_id, None)


async def extend_snapshot(snap_id: str, date_to: str | None = None) -> dict:
    """触发已有快照的增量续跑，只补跑 date_to+1 到最新日期的新样本。"""
    snaps = _read_snaps()
    target = next((s for s in snaps if s.get("id") == snap_id), None)
    if not target:
        raise ValueError("快照不存在")
    if target.get("status") == "running" or snap_id in _RUNNING_TASKS:
        raise ValueError("该快照正在运行中，请稍候")

    cur_to_str = str(target.get("date_to") or "")
    if not cur_to_str:
        raise ValueError("快照缺少截止日期 date_to")
    cur_to = date.fromisoformat(cur_to_str)
    ext_from_dt = cur_to + timedelta(days=1)

    if date_to:
        ext_to_dt = date.fromisoformat(date_to)
    else:
        async with SessionLocal() as db:
            latest = (
                await db.execute(
                    select(func.max(Sample.session_date)).where(Sample.imu_csv_path.isnot(None))
                )
            ).scalar()
        if not latest:
            raise ValueError("库内暂无可用 IMU 样本")
        ext_to_dt = latest

    if ext_to_dt < ext_from_dt:
        raise ValueError(f"当前快照已到最新（{cur_to_str}），暂无新日期需要续上")

    ext_from = ext_from_dt.isoformat()
    ext_to = ext_to_dt.isoformat()
    prev_meta = dict(target)

    _update_snap(snap_id, {
        "status": "running",
        "extending": True,
        "ext_from": ext_from,
        "ext_to": ext_to,
        "done_samples": 0,
        "ok_samples": 0,
        "error": "",
    })
    task = asyncio.create_task(
        _run_extend_snapshot_job(snap_id, str(target["behavior_spec"]), prev_meta, ext_from, ext_to)
    )
    _RUNNING_TASKS[snap_id] = task
    updated = next((s for s in _read_snaps() if s.get("id") == snap_id), target)
    return updated

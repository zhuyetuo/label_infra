"""App 真实行为事件交付 API（面向 App 后端联调与每日真实数据推送）。"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
from pathlib import Path
import re
import time
from urllib.parse import urlencode
from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import get_current_user, require_role
from app.models.user import UserRole
from app.db.session import get_db
from app.schemas.envelope import ok
from app.services import app_delivery_service as svc
from app.services.media_resolver import PathTraversalError, resolve_nas_path
from app.services.range_stream import stream_file

open_router = APIRouter(prefix="/app-delivery", tags=["app-delivery"])
_VID_TS_RE = re.compile(r"(?:multicam|multi)_(\d{8})_(\d{6})(\d{3})?_.*?(cam\d+)?(?:_?imu(\d+))?_(?:raw|resampled16hz)\.mp4$", re.IGNORECASE)
_TZ_CN = timezone(timedelta(hours=8))


def _sign_video(rel: str, exp: int) -> str:
    key = (settings.jwt_secret or "smart-label").encode("utf-8")
    msg = f"{rel}|{exp}".encode("utf-8")
    return hmac.new(key, msg, hashlib.sha256).hexdigest()[:32]


router = APIRouter(
    prefix="/app-delivery",
    tags=["app-delivery"],
    dependencies=[Depends(get_current_user)],
)


class GenerateIn(BaseModel):
    date: str
    site: str
    model: str = "train82"
    gap_mode: str = Field("bridge_short", pattern="^(strict|bridge_short|smooth_demo)$")
    dog_names: list[str] | None = None
    slice_checkpoints: bool = True
    force: bool = False


@router.get("/days")
async def list_days(limit: int = Query(365, ge=1, le=500), model: str = Query("v11_micro_kd61_b045"), db: AsyncSession = Depends(get_db)):
    return ok(await svc.list_available_days(db, limit=limit, model=model))


class ImuBindingUpdateIn(BaseModel):
    date: str
    site: str
    imu: str
    dog_id: int | None = None
    reset_default: bool = False
    regenerate: bool = True
    model: str = "srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict"
    gap_mode: str = Field("bridge_short", pattern="^(strict|bridge_short|smooth_demo)$")
    slice_checkpoints: bool = True


@router.get("/imu-bindings")
async def get_imu_bindings(
    date: str = Query(...),
    site: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    if not re.match(r"^\d{4}-\d{2}-\d{2}$", date or ""):
        raise HTTPException(status_code=400, detail="非法日期格式")
    return ok(await svc.get_day_imu_bindings_detail(db, date, site))


@router.post("/imu-bindings")
async def update_imu_binding(
    body: ImuBindingUpdateIn,
    db: AsyncSession = Depends(get_db),
    user=Depends(require_role(UserRole.admin, UserRole.super_admin)),
):
    import asyncio
    from datetime import date as _date_cls
    from sqlalchemy import or_, select, update
    from app.models.dog import Dog
    from app.models.sample import Sample

    if not re.match(r"^\d{4}-\d{2}-\d{2}$", body.date or ""):
        raise HTTPException(status_code=400, detail="非法日期格式")
    imu_u = (body.imu or "").strip().upper()
    if not re.match(r"^IMU\d+$", imu_u):
        raise HTTPException(status_code=400, detail=f"非法项圈编号: {body.imu}")

    dog_obj = None
    if not body.reset_default and body.dog_id is not None:
        dog_obj = await db.get(Dog, body.dog_id)
        if dog_obj is None:
            raise HTTPException(status_code=400, detail="指定的狗狗不存在")

    actor = getattr(user, "username", None) or getattr(user, "name", None) or "admin"
    target_unbound = (not body.reset_default) and (body.dog_id is None)
    target_dog_name = (dog_obj.name or "").strip() if dog_obj else None

    await asyncio.to_thread(
        svc.save_imu_override_sync,
        body.date,
        body.site,
        imu_u,
        dog_id=dog_obj.id if dog_obj else None,
        dog_name=target_dog_name,
        unbound=target_unbound,
        reset_default=body.reset_default,
        updated_by=str(actor),
    )

    # 同步更新 samples 表中该日该场地该项圈的所有样本，保持与「样本」列表页 100% 一致
    dt_obj = _date_cls.fromisoformat(body.date)
    dpaths = svc._day_dirs_for(body.date, body.site)
    conds = [Sample.session_date == dt_obj]
    for dp in dpaths:
        pref = f"data_raw/{dp.name}/%"
        conds.append(Sample.imu_csv_path.like(pref))
        conds.append(Sample.video_cam1_path.like(pref))
    cand_rows = (await db.execute(
        select(Sample.id, Sample.sample_code, Sample.session_date, Sample.video_cam1_path, Sample.imu_csv_path)
        .where(or_(*conds))
    )).all()
    matched_sample_ids = [
        sid
        for sid, scode, sdate, cam1, csvp in cand_rows
        if svc.extract_sample_date_site_imu(scode, sdate, cam1, csvp) == (body.date, body.site, imu_u)
    ]
    sample_dog_val = dog_obj.id if dog_obj else None
    if matched_sample_ids:
        await db.execute(
            update(Sample).where(Sample.id.in_(matched_sample_ids)).values(dog_id=sample_dog_val)
        )
        await db.commit()

    # 若当日已有人工复核条目且 source_imu == imu_u，同步迁移复核记录归属的 dog_name，不丢复核工作
    await asyncio.to_thread(svc.invalidate_day_delivery_caches, body.date, body.site)
    _ITCH_ANALYTICS_CACHE.clear()

    detail = await svc.get_day_imu_bindings_detail(db, body.date, body.site)
    resolved_item = next((it for it in detail["items"] if it["imu"] == imu_u), None)
    new_display_dog = (resolved_item or {}).get("display_name") or (target_dog_name or f"未关联·{imu_u}")

    def _migrate_reviews_for_imu() -> int:
        fp = REVIEWS_DIR / f"{body.date}.json"
        if not fp.is_file():
            return 0
        moved = 0

        def _mut(cur: dict):
            nonlocal moved
            items: dict = cur.get("items") or {}
            to_add: dict[str, dict] = {}
            to_del: list[str] = []
            for k, v in list(items.items()):
                if not isinstance(v, dict):
                    continue
                if v.get("site") == body.site and str(v.get("source_imu") or "").upper() == imu_u and v.get("dog_name") != new_display_dog:
                    nv = dict(v)
                    ts_i = int(round(float(nv.get("start_ts") or 0)))
                    cls_i = int(nv.get("pred_class_id") if nv.get("pred_class_id") is not None else 3)
                    nk = f"{body.site}::{new_display_dog}::{cls_i}::{ts_i}"
                    nv["dog_name"] = new_display_dog
                    nv["key"] = nk
                    to_del.append(k)
                    to_add[nk] = nv
                    moved += 1
            for k in to_del:
                items.pop(k, None)
            items.update(to_add)

        _mutate_date_reviews_sync(body.date, _mut)
        return moved

    migrated_reviews = await asyncio.to_thread(_migrate_reviews_for_imu)

    delivery = None
    if body.regenerate:
        try:
            delivery = await svc.generate_delivery(
                db=db,
                date_str=body.date,
                site=body.site,
                model=body.model,
                gap_mode=body.gap_mode,
                slice_checkpoints=body.slice_checkpoints,
                force=True,
            )
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"关联已保存，但重算当日交付数据失败：{e}")

    return ok({
        "bindings": detail,
        "updated_samples": len(matched_sample_ids),
        "migrated_reviews": migrated_reviews,
        "resolved_dog_name": new_display_dog,
        "delivery": delivery,
    })


@router.post("/generate")
async def generate(body: GenerateIn, db: AsyncSession = Depends(get_db)):
    try:
        res = await svc.generate_delivery(
            db=db,
            date_str=body.date,
            site=body.site,
            model=body.model,
            gap_mode=body.gap_mode,
            dog_names=body.dog_names,
            slice_checkpoints=body.slice_checkpoints,
            force=body.force,
        )
        return ok(res)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"生成失败：{type(e).__name__}: {e}")


@router.get("/export")
async def export_file(
    date: str,
    site: str,
    fmt: str = Query("json", pattern="^(json|csv)$"),
    model: str = "train82",
    gap_mode: str = Query("bridge_short", pattern="^(strict|bridge_short|smooth_demo)$"),
    slice_checkpoints: bool = True,
    dog_name: str | None = None,
    db: AsyncSession = Depends(get_db),
):
    try:
        payload = await svc.generate_delivery(
            db=db, date_str=date, site=site, model=model,
            gap_mode=gap_mode, slice_checkpoints=slice_checkpoints, force=False,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    suffix = f"_{dog_name}" if dog_name else "_all"
    if fmt == "csv":
        content = svc.delivery_to_csv(payload, dog_name=dog_name)
        return Response(
            content=content.encode("utf-8-sig"),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="app_events_{date}_{site}{suffix}.csv"'},
        )
    import json
    if dog_name:
        payload = {**payload, "dogs": [d for d in payload.get("dogs") or [] if d.get("dog_name") == dog_name]}
    # 单项圈视图（per_imu）只是页面上查问题用的，交付出去的是融合后的虚拟项圈
    payload = {**payload, "dogs": [{k: v for k, v in d.items() if k != "per_imu"} for d in payload.get("dogs") or []]}
    return Response(
        content=json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8"),
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="app_events_{date}_{site}{suffix}.json"'},
    )


@router.get("/video-locate")
async def locate_video(
    date: str,
    site: str,
    start_ts: float,
    duration_s: float = 5.0,
    imu: str = "",
    fallback_imus: str = "",
    pre_pad_s: float = Query(0.0, ge=0.0, le=300.0),
    post_pad_s: float = Query(0.0, ge=0.0, le=300.0),
    db: AsyncSession = Depends(get_db),
    user=Depends(get_current_user),
):
    """定位某条 0x09 事件对应的原始小时 MP4 视频和精确播放偏移秒数（提前 3 秒起播）。

    有单间的场地按「这只狗住几号间 + 机位核对页存下的纠正」找画面，**不按文件名里的 camN / imuN**：
    采集机摄像头重插后文件名的 cam 号会错位（博朗旺 12-01 文件名 cam2 实际拍的是 3 号间），
    按文件名找，小七的事件会配上隔壁平安的画面。"""
    import asyncio as _aio_hc
    _hidden_hit = await _aio_hc.to_thread(_find_hidden_overlap, date, site, start_ts, duration_s)
    if _hidden_hit and getattr(user, "role", None) != UserRole.super_admin:
        raise HTTPException(403, f"该片段已被超级管理员屏蔽（{_hidden_hit.get('reason') or '敏感画面'}），不可播放")
    dpath = svc._day_dir_for(date, site)
    if not dpath:
        raise HTTPException(404, f"找不到目录：{date} / {site}")
    from app.models.session_cam_map import SessionCamMap
    from app.services import site_layout
    from sqlalchemy import select as _select
    lay = site_layout.LAYOUT.get(site) or {}

    cand_imus: list[str] = []
    if imu and imu.upper().startswith("IMU"):
        cand_imus.append(imu.upper())
    for x in (fallback_imus or "").split(","):
        u = x.strip().upper()
        if u.startswith("IMU") and u not in cand_imus:
            cand_imus.append(u)

    # 这只狗住几号间（布局表按 IMU 定）
    room = None
    for ci in cand_imus:
        try:
            room = (lay.get("imu", {}).get(int(ci[3:])) or (None, None))[0]
        except ValueError:
            room = None
        if room is not None:
            break

    _eff_pre_s = max(CLIP_PRE_S, float(pre_pad_s) + 8.0)
    _eff_post_s = max(CLIP_POST_S, float(post_pad_s) + 8.0)
    _win_t0 = float(start_ts) - _eff_pre_s
    _win_t1 = float(start_ts) + min(float(duration_s), max(60.0, CLIP_MAX_S - _eff_pre_s - _eff_post_s)) + _eff_post_s

    # 扫描目录（含跨零点时的相邻日期目录）中覆盖 [_win_t0, _win_t1] 的全部小时录像文件，支持跨整点无缝续接
    found: list[tuple[float, float, Path, str, str, str]] = []
    import os as _os
    _scan_dirs: list[Path] = list(svc._day_dirs_for(date, site))
    for _edge_ts in (_win_t0 - 15.0, _win_t1 + 15.0):
        _edge_dt = datetime.fromtimestamp(_edge_ts, _TZ_CN).strftime("%Y-%m-%d")
        if _edge_dt != date:
            for _edp in svc._day_dirs_for(_edge_dt, site):
                if _edp not in _scan_dirs:
                    _scan_dirs.append(_edp)
    entries: list[Path] = []
    for _sdp in _scan_dirs:
        try:
            with _os.scandir(_sdp) as it:
                entries.extend(Path(e.path) for e in it if e.name.lower().endswith(".mp4") and e.is_file())
        except Exception:
            pass
    for f in entries:
        m = _VID_TS_RE.search(f.name)
        if not m or not (m.group(4) or m.group(5)):
            continue
        dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
        _ms3 = m.group(3) or ""
        v_start = dt.timestamp() + int(_ms3 or 0) / 1000.0
        diff = start_ts - v_start
        # 既包含覆盖 start_ts 的本小时文件，也包含跨整点前后相邻小时的续接文件
        if (-5.0 <= diff <= 3700.0) or (v_start <= _win_t1 + 5.0 and v_start + 3700.0 >= _win_t0 - 5.0):
            skey = f"multicam_{m.group(1)}_{m.group(2)}{_ms3}"
            imu_str = f"IMU{m.group(5)}" if m.group(5) else ""
            # 同场次同 cam 优先保留带 _imu 的配对文件，其次才用未配对的 _camN_raw.mp4
            found.append((diff, v_start, f, (m.group(4) or "cam").lower(), imu_str, skey))

    # 机位纠正（session → {文件名 cam 号: 实际几号间}）；未单独纠正且日期 >= 默认生效日时自动继承默认机位
    maps: dict[str, dict] = {}
    def_map: dict = {}
    if found:
        from app.services import cam_map_service as _cms
        rows = (await db.execute(_select(SessionCamMap.session_key, SessionCamMap.mapping)
                                 .where(SessionCamMap.session_key.in_({x[5] for x in found})))).all()
        maps = {k: (v or {}) for k, v in rows}
        if site == "bolangwang":
            dcfg = await _cms.get_default_mapping(db, site="bolangwang")
            eff = dcfg.get("effective_from")
            if eff and date >= eff:
                def_map = dcfg.get("mapping") or {}

    def _merged_cam_map(skey: str) -> dict[str, int]:
        import json as _j
        def _to_d(raw) -> dict[str, int]:
            if isinstance(raw, str):
                try:
                    raw = _j.loads(raw)
                except Exception:
                    raw = {}
            if not isinstance(raw, dict):
                return {}
            out: dict[str, int] = {}
            for k, v in raw.items():
                ks = str(k).replace("cam", "").strip()
                if ks.isdigit() and str(v).isdigit():
                    out[ks] = int(v)
            return out
        d_base = _to_d(def_map)
        d_sess = _to_d(maps.get(skey))
        # 先继承场地默认双向对换表，再叠加当前小时单场覆盖；若单场只识别出半边(如 {"1":2} 缺 "2":1)，按同采集机(1~3 / 4~6)自动双向补全避免两路撞同一房间号导致本间画面丢失串笼
        merged = {**d_base, **d_sess}
        for grp in (("1", "2", "3"), ("4", "5", "6")):
            explicit_srcs = {k for k in grp if k in d_sess}
            if explicit_srcs and len(explicit_srcs) < len(grp):
                used_rooms = {d_sess[k] for k in explicit_srcs if str(d_sess[k]) in grp}
                free_rooms = [int(r) for r in grp if int(r) not in used_rooms]
                conflict_srcs = [k for k in grp if k not in explicit_srcs and merged.get(k, int(k)) in used_rooms]
                for k, r in zip(conflict_srcs, free_rooms):
                    merged[k] = r
        return merged

    _skey_map_cache: dict[str, dict[str, int]] = {}

    def _real(cam: str, skey: str) -> str:
        num = cam[3:]
        if not num.isdigit():
            return cam
        if skey not in _skey_map_cache:
            _skey_map_cache[skey] = _merged_cam_map(skey)
        mp = _skey_map_cache[skey]
        return f"cam{mp.get(num, int(num))}"

    by_cam: dict[str, tuple[float, float, Path, str, str]] = {}
    by_imu: dict[str, tuple[float, float, Path, str, str]] = {}
    # 按实际房间机位收集所有重叠小时的分段文件，用于跨整点（如 08:56 -> 09:09）无缝拼接
    _cam_buckets: dict[str, dict[int, tuple[float, float, Path, str, str]]] = {}
    for diff, v_start, f, cam, imu_tag, skey in found:
        real = _real(cam, skey)  # 下面统一按「实际拍的房间」当机位
        entry = (diff, v_start, f, real, imu_tag)
        bkey = int(round(v_start / 10.0))
        prev_b = _cam_buckets.setdefault(real, {}).get(bkey)
        if prev_b is None or (not prev_b[4] and imu_tag):
            _cam_buckets[real][bkey] = entry
        if -5.0 <= diff <= 3700.0:
            if real not in by_cam or diff < by_cam[real][0] or (not by_cam[real][4] and imu_tag):
                by_cam[real] = entry
            if imu_tag and (imu_tag not in by_imu or diff < by_imu[imu_tag][0]):
                by_imu[imu_tag] = entry

    timeline_by_cam: dict[str, list[tuple[float, float, Path, str, str]]] = {
        rc: sorted(bmap.values(), key=lambda x: x[1]) for rc, bmap in _cam_buckets.items()
    }

    if not by_cam:
        raise HTTPException(404, "该时刻未找到对应的原始录像文件（可能未录视频或已清理）")

    hit = by_cam.get(f"cam{room}") if room is not None else None
    if not hit and room is None:
        # 没有单间的场地（影棚等）：还按文件名里配对的项圈找
        for ci in cand_imus:
            if ci in by_imu:
                hit = by_imu[ci]
                break
    if not hit and site == "bolangwang" and room is not None:
        same_grp = ("cam4", "cam5", "cam6") if room in (4, 5, 6) else ("cam1", "cam2", "cam3")
        for gc in (*same_grp, "cam7"):
            if gc in by_cam:
                hit = by_cam[gc]
                break
        if not hit:
            raise HTTPException(404, f"该时刻 {room} 号笼所在采集机无对应录像（其它采集机有录像，但不跨机器串笼显示）")
    if not hit:
        hit = sorted(by_cam.values(), key=lambda x: x[3])[0]

    exp = int(time.time()) + 1800

    # 若事件紧贴整点开头（例如 09:00:08 起，前序参考需回看 08:59:43），尝试将起点前移至上一小时文件尾部并跨整点续接
    import asyncio as _aio
    for _rc_key in list(by_cam.keys()):
        _cur_it = by_cam[_rc_key]
        if _win_t0 < _cur_it[1] - 0.5:
            _tline = timeline_by_cam.get(_rc_key) or []
            _prev_cands = [x for x in _tline if 0.0 < (_cur_it[1] - x[1]) <= 3720.0]
            if _prev_cands:
                _prv = _prev_cands[-1]
                _want_off = max(0.0, _win_t0 - _prv[1])
                _pkf = await _keyframe_before(_prv[2], _want_off)
                if _pkf is not None and _pkf >= _want_off - 35.0:
                    by_cam[_rc_key] = _prv
                    if hit[2] == _cur_it[2]:
                        hit = _prv

    # 要用到的机位，先并发查好各自片段起点（事件前 _eff_pre_s 秒往前最近的关键帧）
    use_items: list[tuple[float, float, Path, str, str]] = []
    for it in [hit] + list(by_cam.values()):
        if all(it[2] != u[2] for u in use_items):
            use_items.append(it)
    if site == "bolangwang":  # 博朗旺只用本间 + 户外 cam7
        keep = {hit[3], "cam7"}
        use_items = [u for u in use_items if u is hit or u[3] in keep]
    kf = await _aio.gather(*[
        _keyframe_before(it[2], max(0.0, it[0] - _eff_pre_s)) for it in use_items
    ])
    kf_by_path = {it[2]: k for it, k in zip(use_items, kf)}

    # 查 video_checks 获取每个小时 MP4 的黑屏/损坏检测状态
    _health_by_rel: dict[str, dict] = {}
    if use_items:
        _rels = [f"data_raw/{it[2].parent.name}/{it[2].name}" for it in use_items]
        try:
            from sqlalchemy import text as _text
            _ph = ",".join(f":r{i}" for i in range(len(_rels)))
            _hrows = (await db.execute(
                _text(f"SELECT path, verdict, dark_frames, sampled, error FROM video_checks WHERE path IN ({_ph})"),
                {f"r{i}": r for i, r in enumerate(_rels)},
            )).all()
            for _hr in _hrows:
                _hm = _hr._mapping
                _health_by_rel[_hm["path"]] = {
                    "verdict": _hm["verdict"],
                    "dark_frames": _hm["dark_frames"],
                    "sampled": _hm["sampled"],
                    "error": _hm["error"],
                }
        except Exception:
            pass

    def _pack(item: tuple[float, float, Path, str, str]) -> dict:
        diff, _vs, fpath, cam, matched_imu = item
        rel = f"data_raw/{fpath.parent.name}/{fpath.name}"
        base = kf_by_path.get(fpath)
        stitched_cnt = 1
        clip_len_val: float | None = None
        if base is not None:
            clip_start_ts = _vs + base
            length = round(min(CLIP_MAX_S, max(diff - base, 0.0) + duration_s + _eff_post_s), 1)
            clip_len_val = length
            want_end_ts = clip_start_ts + length
            ss = round(base, 3)

            # 检查是否跨过整点需要续接下一小时（或下两小时）的同房间录像文件
            next_rels: list[str] = []
            prev_vs = _vs
            for seg in (timeline_by_cam.get(cam) or []):
                seg_vs = seg[1]
                if seg_vs <= prev_vs + 10.0:
                    continue
                if seg_vs >= want_end_ts - 0.5 or (seg_vs - prev_vs) > 3720.0:
                    break
                next_rels.append(f"data_raw/{seg[2].parent.name}/{seg[2].name}")
                prev_vs = seg_vs
                if len(next_rels) >= 2:
                    break

            if next_rels:
                stitched_cnt = 1 + len(next_rels)
                nr_str = "|".join(next_rels)
                sig = _sign_video(f"{rel}#{ss}#{length}#{nr_str}", exp)
                qs = urlencode({"rel": rel, "ss": ss, "t": length, "next_rels": nr_str, "exp": exp, "sig": sig})
            else:
                sig = _sign_video(f"{rel}#{ss}#{length}", exp)
                qs = urlencode({"rel": rel, "ss": ss, "t": length, "exp": exp, "sig": sig})
            url = f"/api/v1/app-delivery/video-clip?{qs}"
        else:
            base = 0.0
            sig = _sign_video(rel, exp)
            qs = urlencode({"rel": rel, "exp": exp, "sig": sig})
            url = f"/api/v1/app-delivery/video-stream?{qs}"
        d = diff - base  # 下面的偏移都是相对片段开头
        offset_s = round(max(0.0, d - 3.0), 1)
        end_offset_s = round(max(offset_s + 2.0, d + duration_s + 3.0), 1)
        _fm = _VID_TS_RE.search(fpath.name)
        _skey = f"multicam_{_fm.group(1)}_{_fm.group(2)}{_fm.group(3) or ''}" if _fm else ""
        _raw_cam = (_fm.group(4) or "").lower() if _fm else ""
        _cmap = _skey_map_cache.get(_skey) if _skey else None
        return {
            "video_url": url,
            "filename": fpath.name,
            "camera": cam,  # 实际拍的房间（已按机位纠正换算），不是文件名里的 cam 号
            "raw_cam": _raw_cam,
            "session_key": _skey,
            "cam_map": {str(k): int(v) for k, v in _cmap.items()} if isinstance(_cmap, dict) else {},
            "imu": matched_imu,
            "offset_s": offset_s,
            "event_offset_s": round(max(0.0, d), 1),
            "end_offset_s": end_offset_s,
            "clip_base_s": round(base, 2),  # 片段开头在原始小时文件里的秒数（显示用）
            "clip_len_s": clip_len_val,
            "stitched_files": stitched_cnt,
            "health": _health_by_rel.get(rel) or ({"verdict": "broken", "error": "缺少 moov 索引或无法解析（可能因中断未正常封尾）"} if base == 0.0 and kf_by_path.get(fpath) is None else None),
        }

    def _cam_sort_key(c: str):
        mm = re.search(r"(\d+)", c)
        return (int(mm.group(1)) if mm else 999, c)

    primary = _pack(hit)
    if site == "bolangwang":
        # 佛山博朗旺每只狗只保留 2 个固定视角：该狗自己的笼内摄像头 + 户外共享 cam7
        # 若该时刻狗在户外（cam7 的 IMU CSV 有非零信号，而笼内 CSV 全 0），自动把 cam7 (户外) 切为默认主视角
        p_cam = primary["camera"]
        prefer_outdoor = False
        if "cam7" in by_cam and p_cam != "cam7":
            try:
                m_imu_num = re.search(r"(\d+)", primary.get("imu") or imu or "")
                if m_imu_num:
                    imu_num = m_imu_num.group(1)
                    fmt_ts = lambda ts: datetime.fromtimestamp(ts, _TZ_CN).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
                    chk_t0, chk_t1 = start_ts, start_ts + max(2.0, min(duration_s, 6.0))
                    s0, s1 = fmt_ts(chk_t0), fmt_ts(chk_t1)
                    in_nz = out_nz = 0
                    for f in dpath.iterdir():
                        mc = _CSV_TS_RE.search(f.name)
                        if not mc or mc.group(4) != imu_num:
                            continue
                        vs = datetime.strptime(mc.group(1) + mc.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN).timestamp() + int(mc.group(3) or 0) / 1000.0
                        if not (vs - 5 <= chk_t1 and chk_t0 <= vs + 3700):
                            continue
                        _, nz = await _aio.to_thread(_read_single_imu_file, f, chk_t0, chk_t1, s0, s1)
                        if "_cam7_" in f.name.lower():
                            out_nz = max(out_nz, nz)
                        else:
                            in_nz = max(in_nz, nz)
                    if out_nz > 0 and in_nz == 0:
                        prefer_outdoor = True
            except Exception:
                prefer_outdoor = False
        keep_cams = []
        if p_cam in by_cam:
            item = _pack(by_cam[p_cam])
            item["label"] = "cam7 (户外)" if p_cam == "cam7" else f"{p_cam[3:]}号单间 (笼内)"
            keep_cams.append(item)
        if "cam7" in by_cam and p_cam != "cam7":
            item = _pack(by_cam["cam7"])
            item["label"] = "cam7 (户外)"
            if prefer_outdoor:
                keep_cams.insert(0, item)
                primary = dict(item)
            else:
                keep_cams.append(item)
        cameras = keep_cams or [primary]
    else:
        cameras = []
        for c in sorted(by_cam.keys(), key=_cam_sort_key):
            item = _pack(by_cam[c])
            item["label"] = f"{c} (主)" if c == primary["camera"] else c
            cameras.append(item)
    primary["cameras"] = cameras
    return ok(primary)


_CSV_TS_RE = re.compile(r"(?:multicam|multi)_(\d{8})_(\d{6})(\d{3})?_.*?imu(\d+)_(?:raw|resampled16hz)\.csv$", re.IGNORECASE)

# ---------------------------------------------------------------- 复核视频：按事件截小片段
CLIP_PRE_S = 30.0     # 事件前留多少秒（-5s 往回看、拖进度条用）
CLIP_POST_S = 30.0    # 事件后留多少秒
CLIP_MAX_S = 1860.0   # 长片段（静止/休息/睡眠）最多连续截取/跨整点拼接 31 分钟
CLIP_DIR = Path("/tmp/delivery_clips")
CLIP_KEEP = 3000      # 缓存最多留多少个片段（每个约 1MB），超了删最旧的
_clip_locks: dict[str, "asyncio.Lock"] = {}


async def _keyframe_before(path: Path, t: float) -> float | None:
    """原始视频里 t 秒（含）之前最近的关键帧时间；查不到返回 None（退回整文件播放）。
    只读 moov 索引和这附近几秒的数据，冷读 NAS 约 0.2 秒。"""
    import asyncio
    lo = max(0.0, t - 30.0)
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error", "-select_streams", "v:0",
            "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0",
            "-read_intervals", f"{lo:.3f}%{t + 0.5:.3f}", str(path),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=8)
    except Exception:
        return None
    best = None
    for line in out.decode(errors="ignore").splitlines():
        p = line.split(",")
        if len(p) >= 2 and "K" in p[1]:
            try:
                v = float(p[0])
            except ValueError:
                continue
            if v <= t + 1e-3 and (best is None or v > best):
                best = v
    if best is None and t <= 0.5:
        return 0.0
    return best


def _parse_mp4_start_ts(path: Path) -> float | None:
    m = _VID_TS_RE.search(path.name)
    if not m:
        return None
    try:
        dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
        return dt.timestamp() + int(m.group(3) or 0) / 1000.0
    except Exception:
        return None


async def _probe_clip_duration(path: Path) -> float:
    import asyncio
    try:
        proc = await asyncio.create_subprocess_exec(
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", str(path),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=8)
        return float(out.decode(errors="ignore").strip())
    except Exception:
        return 0.0


async def _run_ffmpeg_slice(src: Path, ss: float, length: float, dst: Path, faststart: bool = True) -> bool:
    import asyncio
    cmd = ["ffmpeg", "-v", "error", "-y"]
    if ss > 0.005:
        cmd += ["-ss", f"{ss:.3f}"]
    cmd += ["-i", str(src), "-t", f"{length:.3f}", "-c", "copy"]
    if faststart:
        cmd += ["-movflags", "+faststart"]
    cmd += ["-avoid_negative_ts", "make_zero", str(dst)]
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        rc = await asyncio.wait_for(proc.wait(), timeout=60)
    except asyncio.TimeoutError:
        proc.kill()
        rc = -1
    if rc != 0 or not dst.exists() or dst.stat().st_size == 0:
        dst.unlink(missing_ok=True)
        return False
    return True


async def _ensure_clip(src: Path, ss: float, length: float, next_paths: list[Path] | None = None) -> Path | None:
    import asyncio
    CLIP_DIR.mkdir(parents=True, exist_ok=True)
    extra_sig = ("|" + "|".join(str(p) for p in next_paths)) if next_paths else ""
    key = hashlib.sha1(f"{src}|{ss}|{length}{extra_sig}".encode()).hexdigest()[:24]
    out = CLIP_DIR / f"{key}.mp4"
    if out.exists() and out.stat().st_size > 0:
        return out
    lock = _clip_locks.setdefault(key, asyncio.Lock())
    async with lock:
        if out.exists() and out.stat().st_size > 0:
            return out
        if not next_paths:
            tmp = CLIP_DIR / f"{key}.part.mp4"
            if not await _run_ffmpeg_slice(src, ss, length, tmp, faststart=True):
                return None
            tmp.replace(out)
        else:
            temp_files: list[Path] = []
            try:
                seg0 = CLIP_DIR / f"{key}.seg0.mp4"
                temp_files.append(seg0)
                if not await _run_ffmpeg_slice(src, ss, length, seg0, faststart=True):
                    return None
                d0 = await _probe_clip_duration(seg0)
                if d0 >= length - 0.8 or d0 <= 0.1:
                    seg0.replace(out)
                else:
                    vs0 = _parse_mp4_start_ts(src)
                    cur_end_ts = (vs0 + ss + d0) if vs0 is not None else None
                    rem = length - d0
                    valid_parts: list[Path] = [seg0]
                    for idx, npath in enumerate(next_paths, start=1):
                        if rem <= 0.5:
                            break
                        n_vs = _parse_mp4_start_ts(npath)
                        gap = 0.0
                        n_ss = 0.0
                        if cur_end_ts is not None and n_vs is not None:
                            gap = n_vs - cur_end_ts
                            # 若两段录像中间真断录超过 20s，则不跨空洞硬拼，防止后续视频时间轴与波形错位
                            if gap > 20.0:
                                break
                            if gap < -0.15:
                                n_ss = -gap
                        take_t = max(0.5, rem - max(0.0, gap))
                        seg_k = CLIP_DIR / f"{key}.seg{idx}.mp4"
                        temp_files.append(seg_k)
                        if not await _run_ffmpeg_slice(npath, n_ss, take_t, seg_k, faststart=False):
                            break
                        dk = await _probe_clip_duration(seg_k)
                        if dk <= 0.1:
                            break
                        valid_parts.append(seg_k)
                        rem -= dk + max(0.0, gap)
                        if n_vs is not None:
                            cur_end_ts = n_vs + n_ss + dk

                    if len(valid_parts) == 1:
                        seg0.replace(out)
                    else:
                        lst_file = CLIP_DIR / f"{key}.concat.txt"
                        tmp_merged = CLIP_DIR / f"{key}.merged.mp4"
                        temp_files.extend([lst_file, tmp_merged])
                        lst_lines = []
                        for vp in valid_parts:
                            safe_p = str(vp).replace("'", "'\\''")
                            lst_lines.append(f"file '{safe_p}'")
                        lst_file.write_text("\n".join(lst_lines) + "\n", encoding="utf-8")
                        proc = await asyncio.create_subprocess_exec(
                            "ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0",
                            "-i", str(lst_file), "-c", "copy", "-movflags", "+faststart", str(tmp_merged),
                            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                        )
                        try:
                            rc = await asyncio.wait_for(proc.wait(), timeout=60)
                        except asyncio.TimeoutError:
                            proc.kill()
                            rc = -1
                        if rc == 0 and tmp_merged.exists() and tmp_merged.stat().st_size > 0:
                            tmp_merged.replace(out)
                        else:
                            seg0.replace(out)
            finally:
                for tf in temp_files:
                    if tf != out:
                        tf.unlink(missing_ok=True)
    _clip_locks.pop(key, None)
    try:  # 缓存太多就删最旧的
        clips = sorted(CLIP_DIR.glob("*.mp4"), key=lambda p: p.stat().st_mtime)
        for p in clips[: max(0, len(clips) - CLIP_KEEP)]:
            p.unlink(missing_ok=True)
    except Exception:
        pass
    return out


def _csv_ts_at(fd: int, pos: int, size: int, last: bool = False) -> tuple[int, float] | None:
    """从字节 pos 起读一块，返回块里第一（或最后）个完整行的 (行首偏移, unix 秒)。"""
    import os
    blk = 32 * 1024
    start = max(0, pos)
    data = os.pread(fd, min(blk, size - start), start)
    lines = data.split(b"\n")
    cand = list(range(1, len(lines) - 1))  # 去掉首尾可能不完整的行
    if last:
        cand.reverse()
    off = start + len(lines[0]) + 1
    offs = [off]
    for ln in lines[1:-1]:
        off += len(ln) + 1
        offs.append(off)
    for i in cand:
        col0 = lines[i].split(b",", 1)[0].lstrip(b"\xef\xbb\xbf").decode("ascii", "ignore").strip()
        if not col0:
            continue
        try:
            if col0[0].isdigit() and "-" not in col0:
                t = float(col0) / 1000.0
            else:
                t = datetime.strptime(col0[:23], "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=_TZ_CN).timestamp()
        except ValueError:
            continue
        return offs[i - 1], t
    return None


def _csv_offset_for(path: Path, t0: float) -> int:
    """CSV 按时间排好序：插值查找第一个时间 >= t0 附近的行首偏移（直接 pread，2~4 次就够）。
    以前从文件头逐行扫，14MB 的小时文件在 NAS 上冷读要好几秒。"""
    import os
    fd = os.open(path, os.O_RDONLY)
    try:
        size = os.fstat(fd).st_size
        a = _csv_ts_at(fd, 0, size)
        b = _csv_ts_at(fd, max(0, size - 32 * 1024), size, last=True)
        if not a or not b or t0 <= a[1]:
            return 0
        if t0 > b[1]:
            return b[0]
        (lo, tlo), (hi, thi) = a, b
        for _ in range(10):
            if hi - lo <= 256 * 1024 or thi <= tlo:
                break
            frac = min(0.98, max(0.02, (t0 - tlo) / (thi - tlo)))
            probe = int(lo + frac * (hi - lo)) - 16 * 1024
            r = _csv_ts_at(fd, max(lo, probe), size)
            if not r or r[0] <= lo or r[0] >= hi:
                break
            if r[1] < t0:
                lo, tlo = r
            else:
                hi, thi = r
        return lo
    finally:
        os.close(fd)


def _read_single_imu_file(f: Path, t0: float, t1: float, s0: str, s1: str) -> tuple[list[tuple[int, float, float, float, float, float, float]], int]:
    rows: list[tuple[int, float, float, float, float, float, float]] = []
    nonzero = 0
    try:
        off = _csv_offset_for(f, t0 - 1.0)
    except Exception:
        off = 0
    with open(f, "rb", buffering=1 << 20) as fb:
        fb.seek(off)
        fb.readline()  # 表头或半行
        for raw in fb:
            line = raw.decode("utf-8-sig", "ignore")
            p = line.rstrip("\r\n").split(",")
            if len(p) < 7:
                continue
            c0 = p[0].strip()
            if not c0 or not c0[0].isdigit():
                continue
            try:
                if "-" not in c0:
                    ts_sec = float(c0) / 1000.0
                    if ts_sec < t0:
                        continue
                    if ts_sec > t1:
                        break
                else:
                    ts_str = c0[:23]
                    if ts_str < s0:
                        continue
                    if ts_str > s1:
                        break
                    ts_sec = datetime.strptime(ts_str, "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=_TZ_CN).timestamp()
                vals = [float(x) for x in p[1:7]]
            except ValueError:
                continue
            if abs(vals[0]) + abs(vals[1]) + abs(vals[2]) + abs(vals[3]) + abs(vals[4]) + abs(vals[5]) > 1e-6:
                nonzero += 1
            rows.append((round((ts_sec - t0) * 1000), vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]))
    return rows, nonzero


def _read_imu_window(files: list[Path], t0: float, t1: float, max_points: int) -> dict:
    """从原始小时 CSV 里抠出 [t0, t1]（unix 秒）这一段加速度/角速度。
    多机漫游时同一小时可能有室内(全0断联)和户外(cam7真实信号)两份文件，按非零信号自动择优并按时间排序。"""
    fmt = lambda ts: datetime.fromtimestamp(ts, _TZ_CN).strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]
    s0, s1 = fmt(t0), fmt(t1)
    per_file: list[tuple[list[tuple[int, float, float, float, float, float, float]], int]] = []
    for f in files:
        rows, nz = _read_single_imu_file(f, t0, t1, s0, s1)
        if rows:
            per_file.append((rows, nz))
    # 如果有非零信号文件，过滤掉全0断联文件；同一时间段只保留非零行并按时间戳排序去重
    has_nz = any(nz > 0 for _, nz in per_file)
    merged: list[tuple[int, float, float, float, float, float, float]] = []
    if has_nz:
        for rows, nz in per_file:
            if nz <= 0:
                continue
            for r in rows:
                if abs(r[1]) + abs(r[2]) + abs(r[3]) + abs(r[4]) + abs(r[5]) + abs(r[6]) > 1e-6:
                    merged.append(r)
    else:
        for rows, _ in per_file:
            merged.extend(rows)
    merged.sort(key=lambda r: r[0])
    # 同一毫秒去重（防双机位同秒重复）
    dedup: list[tuple[int, float, float, float, float, float, float]] = []
    last_t = None
    for r in merged:
        if r[0] == last_t:
            continue
        last_t = r[0]
        dedup.append(r)
    out = {k: [] for k in ("t", "acc_x", "acc_y", "acc_z", "gyro_x", "gyro_y", "gyro_z")}
    for r in dedup:
        out["t"].append(r[0])
        out["acc_x"].append(r[1])
        out["acc_y"].append(r[2])
        out["acc_z"].append(r[3])
        out["gyro_x"].append(r[4])
        out["gyro_y"].append(r[5])
        out["gyro_z"].append(r[6])
    n = len(out["t"])
    if n > max_points:
        step = n / max_points
        idx = [int(i * step) for i in range(max_points)]
        out = {k: [v[i] for i in idx] for k, v in out.items()}
    return out


@router.get("/imu-window")
async def imu_window(
    date: str,
    site: str,
    imu: str,
    start_ts: float,
    end_ts: float,
    max_points: int = Query(3000, ge=50, le=20000),
):
    """交付视频复核用：某只项圈在 [start_ts, end_ts] 这几秒的原始 IMU 波形（t 为相对 start_ts 的毫秒）。"""
    import asyncio

    if end_ts <= start_ts or end_ts - start_ts > 1860:
        raise HTTPException(400, "时间范围不对（最多 31 分钟）")
    m_imu = re.search(r"(\d+)", imu or "")
    if not m_imu:
        raise HTTPException(400, "imu 参数不对")
    dpath = svc._day_dir_for(date, site)
    if not dpath:
        raise HTTPException(404, f"找不到目录：{date} / {site}")
    _csv_dirs: list[Path] = list(svc._day_dirs_for(date, site))
    for _edge_ts in (start_ts - 15.0, end_ts + 15.0):
        _edt = datetime.fromtimestamp(_edge_ts, _TZ_CN).strftime("%Y-%m-%d")
        if _edt != date:
            for _edp in svc._day_dirs_for(_edt, site):
                if _edp not in _csv_dirs:
                    _csv_dirs.append(_edp)
    # 同一个 IMU 在同一小时可能配了几个机位（cam4_imu15 / cam7_imu15），内容一样，按起始时间去重
    picked: dict[float, Path] = {}
    for _cdp in _csv_dirs:
        for f in _cdp.iterdir():
            m = _CSV_TS_RE.search(f.name)
            if not m or m.group(4) != m_imu.group(1):
                continue
            v_start = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN).timestamp() + int(m.group(3) or 0) / 1000.0
            if v_start - 5 <= end_ts and start_ts <= v_start + 3700:
                picked.setdefault(v_start, f)
    files = [picked[k] for k in sorted(picked)]
    if not files:
        raise HTTPException(404, "这段时间没有这只项圈的原始 IMU 文件")
    series = await asyncio.to_thread(_read_imu_window, files, start_ts, end_ts, max_points)
    return ok(series)


@open_router.get("/video-stream")
async def stream_delivery_video(rel: str, exp: int, sig: str, request: Request):
    if int(time.time()) > exp or not hmac.compare_digest(_sign_video(rel, exp), sig):
        raise HTTPException(403, "视频链接已过期或签名无效")
    if not rel.startswith("data_raw/") or ".." in rel:
        raise HTTPException(403, "非法路径")
    try:
        real_path = resolve_nas_path(rel)
    except PathTraversalError:
        raise HTTPException(403, "非法路径")
    if not Path(real_path).is_file():
        raise HTTPException(404, "视频文件不存在")
    return await stream_file(request, str(real_path), "video/mp4")


@open_router.get("/video-clip")
async def stream_delivery_clip(rel: str, ss: float, t: float, exp: int, sig: str, request: Request, next_rels: str = ""):
    """事件前后的小片段（-c copy 无损截取/跨整点拼接、索引放开头），第一次请求时现截，之后走缓存。"""
    sig_payload = f"{rel}#{ss}#{t}#{next_rels}" if next_rels else f"{rel}#{ss}#{t}"
    if int(time.time()) > exp or not hmac.compare_digest(_sign_video(sig_payload, exp), sig):
        raise HTTPException(403, "视频链接已过期或签名无效")
    if not rel.startswith("data_raw/") or ".." in rel or t <= 0 or t > CLIP_MAX_S + 1 or ss < 0:
        raise HTTPException(403, "非法参数")
    try:
        real_path = resolve_nas_path(rel)
    except PathTraversalError:
        raise HTTPException(403, "非法路径")
    if not Path(real_path).is_file():
        raise HTTPException(404, "视频文件不存在")
    extra_paths: list[Path] = []
    if next_rels:
        for nr in next_rels.split("|")[:2]:
            if not nr.startswith("data_raw/") or ".." in nr:
                raise HTTPException(403, "非法续接路径")
            try:
                np_real = Path(resolve_nas_path(nr))
            except PathTraversalError:
                raise HTTPException(403, "非法续接路径")
            if np_real.is_file():
                extra_paths.append(np_real)
    clip = await _ensure_clip(Path(real_path), ss, t, extra_paths or None)
    if clip is None:
        raise HTTPException(500, "截取视频片段失败")
    return await stream_file(request, str(clip), "video/mp4")


# ---------------------------------------------------------------- 按需视频增强（物理零脑补 / AI 超分 Real-ESRGAN）
ENHANCE_CACHE_DIR = Path("/home/toky/ai_data/_smart_label_meta/video_enhance")
LABEL_SERVICE_URL = "http://192.168.2.140:8383"


class VideoEnhanceIn(BaseModel):
    rel: str
    ss: float
    t: float
    mode: str = Field(..., pattern="^(phys|sr)$")
    roi: dict | None = None


@router.post("/video-enhance")
async def prepare_video_enhance(body: VideoEnhanceIn):
    """按需对当前事件短片（8~40s）执行物理低光增强或 GPU AI 超分（支持局部放大 ROI），结果缓存在共享目录。"""
    import httpx
    if not body.rel.startswith("data_raw/") or ".." in body.rel:
        raise HTTPException(403, "非法路径")
    ss = max(0.0, round(float(body.ss), 2))
    length = min(40.0, max(2.0, round(float(body.t), 2)))
    try:
        async with httpx.AsyncClient(timeout=180.0) as client:
            resp = await client.post(
                f"{LABEL_SERVICE_URL}/api/v1/video/enhance",
                json={"src_rel": body.rel, "ss": ss, "length": length, "mode": body.mode, "roi": body.roi},
            )
    except Exception as e:
        raise HTTPException(502, f"增强服务连接失败：{e}")
    if resp.status_code != 200:
        detail = ""
        try:
            detail = resp.json().get("detail", "")
        except Exception:
            detail = resp.text[:200]
        raise HTTPException(resp.status_code, detail or "视频增强失败")
    res = resp.json()
    fname = str(res.get("filename") or "")
    if not fname or "/" in fname or ".." in fname:
        raise HTTPException(500, "增强返回文件名异常")
    exp = int(time.time()) + 3600 * 6
    sig = _sign_video(f"enh:{fname}", exp)
    qs = urlencode({"name": fname, "exp": exp, "sig": sig})
    return ok({
        "video_url": f"/api/v1/app-delivery/video-enhance-file?{qs}",
        "mode": body.mode,
        "roi": bool(res.get("roi")),
        "cached": bool(res.get("cached")),
        "elapsed_s": res.get("elapsed_s", 0.0),
        "width": res.get("width"),
        "height": res.get("height"),
        "size_kb": res.get("size_kb"),
        "stats": res.get("stats"),
    })


@open_router.get("/video-enhance-file")
async def stream_video_enhance_file(name: str, exp: int, sig: str, request: Request):
    if int(time.time()) > exp or not hmac.compare_digest(_sign_video(f"enh:{name}", exp), sig):
        raise HTTPException(403, "增强视频链接已过期或签名无效")
    if not name or "/" in name or "\\" in name or ".." in name or not name.endswith(".mp4"):
        raise HTTPException(403, "非法文件名")
    fpath = ENHANCE_CACHE_DIR / name
    if not fpath.is_file():
        raise HTTPException(404, "增强视频缓存不存在")
    return await stream_file(request, str(fpath), "video/mp4")


class BatchGenerateIn(BaseModel):
    start_date: str
    end_date: str
    dates: list[str] | None = None
    site: str = "__all"
    model: str = "train82"
    gap_mode: str = Field("bridge_short", pattern="^(strict|bridge_short|smooth_demo)$")
    dog_names: list[str] | None = None
    slice_checkpoints: bool = True
    force: bool = False


@router.get("/batch-status")
async def batch_status():
    return ok(svc.get_batch_status())


@router.post("/batch-generate")
async def batch_generate(body: BatchGenerateIn):
    import asyncio
    st = svc.get_batch_status()
    if st.get("running"):
        return ok(st)
    asyncio.create_task(
        svc.run_batch_generate_bg(
            start_date=body.start_date,
            end_date=body.end_date,
            dates=body.dates,
            site=body.site,
            model=body.model,
            gap_mode=body.gap_mode,
            dog_names=body.dog_names,
            slice_checkpoints=body.slice_checkpoints,
            force=body.force,
        )
    )
    return ok({"running": True, "status": "running", "current": "已启动批量推理任务..."})


@router.post("/batch-export")
async def batch_export(body: BatchGenerateIn, fmt: str = Query("json", pattern="^(json|csv)$"), db: AsyncSession = Depends(get_db)):
    try:
        payload = await svc.collect_batch_export(
            db=db,
            start_date=body.start_date,
            end_date=body.end_date,
            site=body.site,
            model=body.model,
            gap_mode=body.gap_mode,
            dog_names=body.dog_names,
            slice_checkpoints=body.slice_checkpoints,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    if fmt == "csv":
        return ok({"filename": f"app_events_{body.start_date}_to_{body.end_date}_{body.site}.csv", "content": svc.batch_delivery_to_csv(payload), "missing_days": payload.get("missing_days", []), "included_days": payload.get("included_days", 0)})
    return ok({"filename": f"app_events_{body.start_date}_to_{body.end_date}_{body.site}.json", "payload": payload, "missing_days": payload.get("missing_days", []), "included_days": payload.get("included_days", 0)})


# ---------------------------------------------------------------- 人工复核确认（抓挠 / 非抓挠 + 标签 + 解释说明 + 全犬/全日完全确认）
REVIEWS_DIR = svc.CACHE_DIR / "reviews"
_DATE_STR_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _review_file_for(date_str: str) -> Path:
    if not _DATE_STR_RE.match(date_str or ""):
        raise HTTPException(status_code=400, detail="非法日期格式")
    REVIEWS_DIR.mkdir(parents=True, exist_ok=True)
    return REVIEWS_DIR / f"{date_str}.json"


def _load_date_reviews_sync(date_str: str) -> dict:
    import json
    fp = _review_file_for(date_str)
    if not fp.is_file():
        return {"date": date_str, "updated_at": "", "items": {}, "dogs_done": {}}
    try:
        data = json.loads(fp.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {"date": date_str, "updated_at": "", "items": {}, "dogs_done": {}}
        data.setdefault("date", date_str)
        data.setdefault("items", {})
        data.setdefault("dogs_done", {})
        return data
    except Exception:
        return {"date": date_str, "updated_at": "", "items": {}, "dogs_done": {}}


def _mutate_date_reviews_sync(date_str: str, mutator) -> dict:
    import fcntl
    import json
    import os
    fp = _review_file_for(date_str)
    lock_fp = REVIEWS_DIR / f".{date_str}.lock"
    with open(lock_fp, "w", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            cur = _load_date_reviews_sync(date_str)
            mutator(cur)
            cur["updated_at"] = datetime.now(_TZ_CN).strftime("%Y-%m-%d %H:%M:%S")
            tmp_fp = REVIEWS_DIR / f".{date_str}.{os.getpid()}.{int(time.time()*1000)}.tmp"
            tmp_fp.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_fp.replace(fp)
            _REVIEWS_SUMMARY_CACHE.clear()
            return cur
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def _match_event_review(ev: dict, dog_items: list[dict]) -> dict | None:
    """将某条交付事件与该狗当日已保存的人工复核记录匹配（跨模型重算只要时间戳重合即可自动继承复核结论）。"""
    if not dog_items:
        return None
    ev_s = float(ev.get("start_ts") or 0)
    ev_d = max(1.0, float(ev.get("duration_s") or 1.0))
    ev_e = ev_s + ev_d
    ev_cls = int(ev.get("class_id") if ev.get("class_id") is not None else 3)

    # 1) 同类且起始秒完全一致
    for it in dog_items:
        it_cls = int(it.get("pred_class_id") if it.get("pred_class_id") is not None else 3)
        if it_cls == ev_cls and abs(float(it.get("start_ts") or 0) - ev_s) <= 0.6:
            return it

    # 2) 抓挠事件（class_id=3）：按时间重叠 >= 0.8s 或起点差 <= 1.5s 匹配，重训/换模型后无需重复确认同一段
    if ev_cls == 3:
        best_it = None
        best_ov = 0.0
        for it in dog_items:
            it_cls = int(it.get("pred_class_id") if it.get("pred_class_id") is not None else 3)
            if it_cls != 3:
                continue
            rs = float(it.get("start_ts") or 0)
            rd = max(1.0, float(it.get("duration_s") or 1.0))
            re_ = rs + rd
            ov = min(ev_e, re_) - max(ev_s, rs)
            if ov >= 0.8 or abs(rs - ev_s) <= 1.5:
                score = ov - 0.1 * abs(rs - ev_s)
                if best_it is None or score > best_ov:
                    best_ov = score
                    best_it = it
        return best_it

    # 3) 非抓挠事件（活动/静止等）：严格匹配起点与时长，避免误挂到隔壁抓挠记录
    for it in dog_items:
        it_cls = int(it.get("pred_class_id") if it.get("pred_class_id") is not None else 3)
        if it_cls != ev_cls:
            continue
        rs = float(it.get("start_ts") or 0)
        rd = max(1.0, float(it.get("duration_s") or 1.0))
        if abs(rs - ev_s) <= 1.0 and abs(rd - ev_d) <= max(2.0, 0.25 * ev_d):
            return it
    return None


class ReviewUpsertIn(BaseModel):
    date: str
    site: str
    dog_name: str
    start_ts: float
    start_time: str = ""
    duration_s: float = 2.0
    source_imu: str = ""
    pred_class_id: int = 3
    pred_class_name: str = "抓挠"
    pred_confidence: float = 0.0
    seq: int = 0
    model: str = ""
    verdict: str = Field("", pattern="^(scratch|not_scratch|rest|sleep|active|not_active|unworn|worn|unsure|)$")  # 空字符串表示撤销确认
    tags: list[str] = []
    note: str = ""


class DogDoneIn(BaseModel):
    date: str
    site: str
    dog_name: str
    model: str = ""
    done: bool = True
    note: str = ""


@router.get("/reviews")
async def get_date_reviews(date: str = Query(...)):
    import asyncio
    return ok(await asyncio.to_thread(_load_date_reviews_sync, date))


@router.post("/reviews")
async def upsert_event_review(body: ReviewUpsertIn, user=Depends(get_current_user)):
    import asyncio
    reviewer = getattr(user, "username", None) or getattr(user, "name", None) or "user"
    ts_int = int(round(body.start_ts))
    exact_key = f"{body.site}::{body.dog_name}::{body.pred_class_id}::{ts_int}"
    legacy_key = f"{body.site}::{body.dog_name}::{ts_int}"

    def _mut(cur: dict):
        items: dict = cur.setdefault("items", {})
        # 查找同一狗是否已有重叠复核记录（更新或删除时覆盖旧 key，不留幽灵重复项）
        dog_existing = [
            (k, v) for k, v in list(items.items())
            if isinstance(v, dict) and v.get("site") == body.site and v.get("dog_name") == body.dog_name
        ]
        matched = _match_event_review(
            {"start_ts": body.start_ts, "duration_s": body.duration_s, "class_id": body.pred_class_id},
            [v for _, v in dog_existing],
        )
        if not body.verdict:
            for k in (exact_key, legacy_key):
                items.pop(k, None)
            if matched and matched.get("key"):
                items.pop(matched["key"], None)
            return
        use_key = matched.get("key") if (matched and matched.get("key") in items) else exact_key
        now_s = datetime.now(_TZ_CN).strftime("%Y-%m-%d %H:%M:%S")
        items[use_key] = {
            "key": use_key,
            "date": body.date,
            "site": body.site,
            "dog_name": body.dog_name,
            "start_ts": ts_int,
            "start_time": body.start_time or datetime.fromtimestamp(ts_int, _TZ_CN).strftime("%Y-%m-%d %H:%M:%S"),
            "duration_s": round(float(body.duration_s), 1),
            "source_imu": body.source_imu,
            "pred_class_id": int(body.pred_class_id),
            "pred_class_name": body.pred_class_name,
            "pred_confidence": round(float(body.pred_confidence), 1),
            "seq": int(body.seq),
            "model": body.model,
            "verdict": body.verdict,
            "tags": [str(t).strip() for t in (body.tags or []) if str(t).strip()],
            "note": (body.note or "").strip(),
            "reviewer": str(reviewer),
            "updated_at": now_s,
        }

    updated = await asyncio.to_thread(_mutate_date_reviews_sync, body.date, _mut)
    return ok(updated)


@router.post("/reviews/dog-done")
async def set_dog_review_done(body: DogDoneIn, user=Depends(get_current_user)):
    import asyncio
    reviewer = getattr(user, "username", None) or getattr(user, "name", None) or "user"
    dkey = f"{body.site}::{body.dog_name}"

    def _mut(cur: dict):
        dd: dict = cur.setdefault("dogs_done", {})
        if not body.done:
            dd.pop(dkey, None)
            if body.model:
                dd.pop(f"{dkey}::{body.model}", None)
        else:
            dd[dkey] = {
                "site": body.site,
                "dog_name": body.dog_name,
                "model": body.model,
                "done": True,
                "note": (body.note or "").strip(),
                "reviewer": str(reviewer),
                "updated_at": datetime.now(_TZ_CN).strftime("%Y-%m-%d %H:%M:%S"),
            }

    updated = await asyncio.to_thread(_mutate_date_reviews_sync, body.date, _mut)
    return ok(updated)


def _compute_reviews_summary_sync(model: str, gap_mode: str, slice_checkpoints: bool) -> dict:
    """扫描已有人工复核文件的日期，结合当前模型缓存计算每日/每犬复核进度与完全确认标志。"""
    import json
    import os
    if not REVIEWS_DIR.is_dir():
        return {"by_date": {}}

    cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}_{svc.POST_VER}"
    import time as _t_scan
    dog_cache_dir = svc.CACHE_DIR / "dogs"
    _now_s = _t_scan.monotonic()
    if _DOG_DIR_FILES_CACHE[0] > 0 and (_now_s - _DOG_DIR_FILES_CACHE[0]) < 60.0:
        dog_files = _DOG_DIR_FILES_CACHE[1]
    else:
        try:
            dog_files = {e.name for e in os.scandir(dog_cache_dir) if e.is_file()} if dog_cache_dir.is_dir() else set()
        except OSError:
            dog_files = _DOG_DIR_FILES_CACHE[1] or set()
        _DOG_DIR_FILES_CACHE[0] = _now_s
        _DOG_DIR_FILES_CACHE[1] = dog_files

    all_dates: set[str] = set()
    rev_dates: set[str] = set()
    for entry in sorted(REVIEWS_DIR.glob("*.json")):
        ds = entry.stem
        if _DATE_STR_RE.match(ds):
            all_dates.add(ds)
            rev_dates.add(ds)
    # 同时纳入当前模型已推理缓存但尚未开始人工复核的日期（用于日历显示「待核 N 条」）
    _suf = f"_{cfg_suffix}.json"
    try:
        for fn in os.listdir(svc.CACHE_DIR):
            if fn.endswith(_suf):
                ds = fn[:10]
                if _DATE_STR_RE.match(ds):
                    all_dates.add(ds)
    except OSError:
        pass

    by_date: dict[str, dict] = {}
    for date_str in sorted(all_dates):
        if date_str in rev_dates:
            rev = _load_date_reviews_sync(date_str)
            items_dict: dict = rev.get("items") or {}
            dogs_done_dict: dict = rev.get("dogs_done") or {}
        else:
            items_dict = {}
            dogs_done_dict = {}

        # 按 (site, dog_name) 聚合复核条目
        by_dog_items: dict[tuple[str, str], list[dict]] = {}
        for v in items_dict.values():
            if isinstance(v, dict) and v.get("verdict"):
                by_dog_items.setdefault((str(v.get("site") or ""), str(v.get("dog_name") or "")), []).append(v)

        # 读取该日期当前模型下已缓存的每只狗事件流
        dogs_map: dict[str, dict] = {}  # f"{site}::{dog_name}" -> dog payload
        for site in ("bolangwang", "yingpeng"):
            day_fp = svc.CACHE_DIR / f"{date_str}_{site}_{cfg_suffix}.json"
            loaded_site_all = False
            if day_fp.is_file():
                try:
                    dp = svc._load_json_cached(day_fp)
                    for d in dp.get("dogs") or []:
                        dn = str(d.get("dog_name") or "")
                        if dn:
                            dogs_map[f"{site}::{dn}"] = d
                    loaded_site_all = True
                except Exception:
                    pass
            if not loaded_site_all:
                prefix = f"{date_str}_{site}_"
                suffix = f"_{cfg_suffix}.json"
                for fname in dog_files:
                    if fname.startswith(prefix) and fname.endswith(suffix):
                        dn = fname[len(prefix):-len(suffix)]
                        try:
                            d = svc._load_json_cached(dog_cache_dir / fname)
                            dogs_map[f"{site}::{dn}"] = d
                        except Exception:
                            pass

        per_dog_stat: dict[str, dict] = {}
        for dkey, d_payload in dogs_map.items():
            site, dn = dkey.split("::", 1)
            d_revs = by_dog_items.get((site, dn), [])
            revs_by_cls: dict[int, list[dict]] = {0: [], 1: [], 2: [], 3: []}
            for it in d_revs:
                ic = int(it.get("pred_class_id") if it.get("pred_class_id") is not None else 3)
                revs_by_cls.setdefault(ic, []).append(it)
            tot_c = {0: 0, 1: 0, 2: 0, 3: 0}
            rev_c = {0: 0, 1: 0, 2: 0, 3: 0}
            tot_sleep = 0
            rev_sleep = 0
            tot_all = 0
            rev_all = 0
            true_sc = 0
            false_sc = 0
            unsure_sc = 0
            for e in (d_payload.get("events") or []):
                ec_raw = e.get("class_id")
                if ec_raw is None:
                    continue
                ec = int(ec_raw)
                if ec not in (0, 1, 2, 3):
                    continue
                is_slp = bool(e.get("sleep"))
                tot_all += 1
                tot_c[ec] += 1
                if is_slp:
                    tot_sleep += 1
                cand = revs_by_cls.get(ec)
                if cand:
                    m = _match_event_review(e, cand)
                    if m and m.get("verdict"):
                        rev_all += 1
                        rev_c[ec] += 1
                        if is_slp:
                            rev_sleep += 1
                        if ec == 3:
                            if m["verdict"] == "scratch":
                                true_sc += 1
                            elif m["verdict"] == "not_scratch":
                                false_sc += 1
                            elif m["verdict"] == "unsure":
                                unsure_sc += 1
            tot_sc = tot_c[3]
            rev_sc = rev_c[3]
            explicit_done = bool(dogs_done_dict.get(dkey) or dogs_done_dict.get(f"{dkey}::{model}"))
            is_done = (rev_sc >= tot_sc and tot_sc > 0) or explicit_done
            per_dog_stat[dkey] = {
                "site": site,
                "dog_name": dn,
                "total_scratches": tot_sc,
                "reviewed_scratches": rev_sc,
                "true_scratches": true_sc,
                "false_scratches": false_sc,
                "unsure_scratches": unsure_sc,
                "explicit_done": explicit_done,
                "done": is_done,
                "by_cls": {
                    "all": [tot_all, rev_all],
                    "0": [tot_c[0], rev_c[0]],
                    "1": [tot_c[1], rev_c[1]],
                    "2": [tot_c[2], rev_c[2]],
                    "3": [tot_sc, rev_sc],
                    "sleep": [tot_sleep, rev_sleep],
                },
            }

        # 即便某只狗在当前模型尚未缓存，只要有复核记录或手动完成记录也一并带上计数
        for (site, dn), d_revs in by_dog_items.items():
            dkey = f"{site}::{dn}"
            if dkey not in per_dog_stat:
                sc_revs = [x for x in d_revs if int(x.get("pred_class_id") if x.get("pred_class_id") is not None else 3) == 3]
                t_c = sum(1 for x in sc_revs if x.get("verdict") == "scratch")
                f_c = sum(1 for x in sc_revs if x.get("verdict") == "not_scratch")
                u_c = sum(1 for x in sc_revs if x.get("verdict") == "unsure")
                ed = bool(dogs_done_dict.get(dkey) or dogs_done_dict.get(f"{dkey}::{model}"))
                c0 = sum(1 for x in d_revs if int(x.get("pred_class_id") if x.get("pred_class_id") is not None else 3) == 0)
                c1 = sum(1 for x in d_revs if int(x.get("pred_class_id") if x.get("pred_class_id") is not None else 3) == 1)
                c2 = sum(1 for x in d_revs if int(x.get("pred_class_id") if x.get("pred_class_id") is not None else 3) == 2)
                cslp = sum(1 for x in d_revs if x.get("verdict") == "sleep")
                per_dog_stat[dkey] = {
                    "site": site,
                    "dog_name": dn,
                    "total_scratches": len(sc_revs),
                    "reviewed_scratches": len(sc_revs),
                    "true_scratches": t_c,
                    "false_scratches": f_c,
                    "unsure_scratches": u_c,
                    "explicit_done": ed,
                    "done": ed,
                    "by_cls": {
                        "all": [len(d_revs), len(d_revs)],
                        "0": [c0, c0],
                        "1": [c1, c1],
                        "2": [c2, c2],
                        "3": [len(sc_revs), len(sc_revs)],
                        "sleep": [cslp, cslp],
                    },
                }

        by_date[date_str] = {
            "date": date_str,
            "total_items_saved": len(items_dict),
            "dogs": per_dog_stat,
        }
    return {"by_date": by_date}


_DOG_DIR_FILES_CACHE: list = [0.0, set()]
_REVIEWS_SUMMARY_CACHE: dict[tuple[str, str, bool], tuple[float, dict]] = {}
_REVIEWS_SUMMARY_TTL_S = 120.0
_REVIEWS_SUMMARY_STALE_TTL_S = 600.0
_REVIEWS_SUMMARY_LOCKS: dict[tuple[str, str, bool], object] = {}
_REVIEWS_SUMMARY_REFRESHING: set[tuple[str, str, bool]] = set()


async def _refresh_reviews_summary(ck: tuple[str, str, bool]) -> dict:
    import asyncio, time as _t
    from sqlalchemy import text as _text
    from app.db.session import SessionLocal
    model, gap_mode, slice_checkpoints = ck
    res = await asyncio.to_thread(_compute_reviews_summary_sync, model, gap_mode, slice_checkpoints)
    dog_sizes: dict[str, str] = {}
    try:
        async with SessionLocal() as _db:
            rows = (await _db.execute(_text("SELECT name, size FROM dogs WHERE name IS NOT NULL AND size IS NOT NULL"))).all()
        for nm, sz in rows:
            if nm and sz:
                dog_sizes[str(nm).strip()] = str(sz).strip()
    except Exception:
        pass
    out = {**res, "dog_sizes": dog_sizes}
    if len(_REVIEWS_SUMMARY_CACHE) > 64:
        _REVIEWS_SUMMARY_CACHE.clear()
    _REVIEWS_SUMMARY_CACHE[ck] = (_t.monotonic(), out)
    return out


async def _refresh_reviews_summary_bg(ck: tuple[str, str, bool]) -> None:
    try:
        await _refresh_reviews_summary(ck)
    except Exception:
        pass
    finally:
        _REVIEWS_SUMMARY_REFRESHING.discard(ck)


@router.get("/reviews/summary")
async def get_reviews_summary(
    model: str = Query("v11_micro_kd61_b045"),
    gap_mode: str = Query("bridge_short"),
    slice_checkpoints: bool = Query(True),
):
    import asyncio, time as _t
    ck = (model, gap_mode, bool(slice_checkpoints))
    now_m = _t.monotonic()
    hit = _REVIEWS_SUMMARY_CACHE.get(ck)
    if hit:
        age = now_m - hit[0]
        if age < _REVIEWS_SUMMARY_TTL_S:
            return ok(hit[1])
        # stale-while-revalidate：有旧缓存直接秒回，后台单飞刷新
        if age < _REVIEWS_SUMMARY_STALE_TTL_S:
            if ck not in _REVIEWS_SUMMARY_REFRESHING:
                _REVIEWS_SUMMARY_REFRESHING.add(ck)
                asyncio.create_task(_refresh_reviews_summary_bg(ck))
            return ok(hit[1])
    # 无缓存（或过于陈旧）：按 key 加单飞锁，杜绝并发重复扫 NAS
    lock = _REVIEWS_SUMMARY_LOCKS.get(ck)
    if lock is None:
        lock = asyncio.Lock()
        _REVIEWS_SUMMARY_LOCKS[ck] = lock
    async with lock:
        hit2 = _REVIEWS_SUMMARY_CACHE.get(ck)
        if hit2 and (_t.monotonic() - hit2[0]) < _REVIEWS_SUMMARY_TTL_S:
            return ok(hit2[1])
        out = await _refresh_reviews_summary(ck)
        return ok(out)




_MODEL_SHORT_LABEL = {
    "v11_micro_kd61_b045": "正式v11",
    "srv:edge_m2m_16s_3ax_mlgate_d48@viterbi_strict": "MLG-d48",
    "srv:edge_m2m_16s_3ax_mlgate_d32@viterbi_strict": "MLG-d32",
    "srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict": "SSL-d48",
    "srv:edge_m2m_16s_3ax_ssl_d32@viterbi_strict": "SSL-d32",
    "srv:srv_m2m_16s_6ax_mstcnpp@viterbi_strict": "6ax-MS",
    "srv:srv_m2m_16s_6ax_ens@viterbi_strict": "6ax-ENS",
}
_PENDING_BY_MODEL_CACHE: list = [0.0, None]
_PENDING_BY_MODEL_REFRESHING: list = [False]


def _compute_pending_by_model_sync(gap_mode: str = "bridge_short", slice_checkpoints: bool = True) -> dict:
    by_date: dict[str, list[dict]] = {}
    for m in svc.ALL_AUTO_DAILY_MODELS:
        res = _compute_reviews_summary_sync(m, gap_mode, slice_checkpoints)
        lbl = _MODEL_SHORT_LABEL.get(m, m.replace("srv:", "").split("@")[0])
        for ds, dobj in (res.get("by_date") or {}).items():
            dogs = (dobj or {}).get("dogs") or {}
            tot = sum(int(v.get("total_scratches") or 0) for v in dogs.values())
            rev = sum(int(v.get("reviewed_scratches") or 0) for v in dogs.values())
            pend = max(0, tot - rev)
            if tot > 0 and pend > 0:
                by_date.setdefault(ds, []).append({
                    "model": m,
                    "label": lbl,
                    "pending": pend,
                    "total": tot,
                })
    for ds in by_date:
        by_date[ds].sort(key=lambda x: x["pending"], reverse=True)
    return {"by_date": by_date}


async def _refresh_pending_by_model_bg() -> None:
    import asyncio, time as _t
    try:
        out = await asyncio.to_thread(_compute_pending_by_model_sync)
        _PENDING_BY_MODEL_CACHE[0] = _t.monotonic()
        _PENDING_BY_MODEL_CACHE[1] = out
    except Exception:
        pass
    finally:
        _PENDING_BY_MODEL_REFRESHING[0] = False


@router.get("/reviews/pending-by-model")
async def get_pending_by_model():
    import asyncio, time as _t
    now_m = _t.monotonic()
    if _PENDING_BY_MODEL_CACHE[1] is not None:
        age = now_m - _PENDING_BY_MODEL_CACHE[0]
        if age < 180.0:
            return ok(_PENDING_BY_MODEL_CACHE[1])
        if age < 900.0:
            if not _PENDING_BY_MODEL_REFRESHING[0]:
                _PENDING_BY_MODEL_REFRESHING[0] = True
                asyncio.create_task(_refresh_pending_by_model_bg())
            return ok(_PENDING_BY_MODEL_CACHE[1])
    out = await asyncio.to_thread(_compute_pending_by_model_sync)
    _PENDING_BY_MODEL_CACHE[0] = _t.monotonic()
    _PENDING_BY_MODEL_CACHE[1] = out
    return ok(out)


# 自定义快捷标签（持久化到 NAS 共享目录，跨浏览器/刷新永久保留）
_CUSTOM_TAGS_FILE = REVIEWS_DIR / "_custom_tags.json"


_ALL_VERDICT_KEYS = ("scratch", "not_scratch", "rest", "sleep", "active", "not_active", "unworn", "worn", "unsure")


def _load_custom_tags_sync() -> dict:
    import json
    REVIEWS_DIR.mkdir(parents=True, exist_ok=True)
    base = {k: [] for k in _ALL_VERDICT_KEYS}
    if not _CUSTOM_TAGS_FILE.is_file():
        return base
    try:
        d = json.loads(_CUSTOM_TAGS_FILE.read_text(encoding="utf-8"))
        if isinstance(d, dict):
            for k in _ALL_VERDICT_KEYS:
                arr = d.get(k)
                if isinstance(arr, list):
                    base[k] = [str(x).strip() for x in arr if str(x).strip()]
    except Exception:
        pass
    return base


def _mutate_custom_tags_sync(verdict: str, tag: str, action: str) -> dict:
    import fcntl
    import json
    import os
    REVIEWS_DIR.mkdir(parents=True, exist_ok=True)
    lock_fp = REVIEWS_DIR / "._custom_tags.lock"
    with open(lock_fp, "w", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            cur = _load_custom_tags_sync()
            lst = cur.setdefault(verdict, [])
            clean = (tag or "").strip()
            if clean:
                if action == "add":
                    if clean not in lst:
                        lst.append(clean)
                elif action == "remove":
                    cur[verdict] = [x for x in lst if x != clean]
            tmp_fp = REVIEWS_DIR / f"._custom_tags.{os.getpid()}.{int(time.time()*1000)}.tmp"
            tmp_fp.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_fp.replace(_CUSTOM_TAGS_FILE)
            return cur
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


class CustomTagIn(BaseModel):
    verdict: str = Field(..., pattern="^(scratch|not_scratch|rest|sleep|active|not_active|unworn|worn|unsure)$")
    tag: str
    action: str = Field("add", pattern="^(add|remove)$")


@router.get("/reviews/custom-tags")
async def get_custom_tags():
    import asyncio
    return ok(await asyncio.to_thread(_load_custom_tags_sync))


@router.post("/reviews/custom-tags")
async def update_custom_tags(body: CustomTagIn):
    import asyncio
    clean = (body.tag or "").strip()
    if not clean:
        raise HTTPException(status_code=400, detail="标签名不能为空")
    if len(clean) > 80:
        raise HTTPException(status_code=400, detail="标签名最多 80 个字")
    return ok(await asyncio.to_thread(_mutate_custom_tags_sync, body.verdict, clean, body.action))


# ── 超级管理员屏蔽片段（跨模型按真实时间段屏蔽，普通账号无法播放/定位） ──────────────────
_HIDDEN_CLIPS_FILE = REVIEWS_DIR / "_hidden_clips.json"


def _load_hidden_clips_sync() -> dict:
    import json
    REVIEWS_DIR.mkdir(parents=True, exist_ok=True)
    if not _HIDDEN_CLIPS_FILE.is_file():
        return {}
    try:
        d = json.loads(_HIDDEN_CLIPS_FILE.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _find_hidden_overlap(date_str: str, site: str, start_ts: float, duration_s: float = 0.0) -> dict | None:
    clips = _load_hidden_clips_sync()
    s0 = float(start_ts)
    e0 = s0 + max(0.0, float(duration_s))
    for item in clips.values():
        if not isinstance(item, dict):
            continue
        if item.get("date") != date_str or item.get("site") != site:
            continue
        hs = float(item.get("start_ts") or 0)
        he = hs + max(0.0, float(item.get("duration_s") or 0))
        if abs(s0 - hs) <= 3.0 or (s0 < he and hs < e0):
            return item
    return None


def _mutate_hidden_clip_sync(payload: dict, action: str) -> dict:
    import fcntl, json, os, time
    REVIEWS_DIR.mkdir(parents=True, exist_ok=True)
    lock_fp = REVIEWS_DIR / "._hidden_clips.lock"
    with open(lock_fp, "w", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            cur = _load_hidden_clips_sync()
            key = payload["key"]
            if action == "hide":
                cur[key] = payload
            else:
                cur.pop(key, None)
            tmp_fp = REVIEWS_DIR / f"._hidden_clips.{os.getpid()}.{int(time.time()*1000)}.tmp"
            tmp_fp.write_text(json.dumps(cur, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp_fp.replace(_HIDDEN_CLIPS_FILE)
            return {"items": list(cur.values())}
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


class HiddenClipIn(BaseModel):
    date: str
    site: str
    dog_name: str = ""
    start_ts: float
    duration_s: float = 0.0
    reason: str = "敏感画面"
    action: str = Field("hide", pattern="^(hide|unhide)$")


@router.get("/hidden-clips")
async def get_hidden_clips():
    import asyncio
    clips = await asyncio.to_thread(_load_hidden_clips_sync)
    return ok({"items": list(clips.values())})


@router.post("/hidden-clips", dependencies=[Depends(require_role(UserRole.super_admin))])
async def mutate_hidden_clip(body: HiddenClipIn, user=Depends(get_current_user)):
    import asyncio
    from datetime import datetime as _dt_hc
    ts_int = int(round(body.start_ts))
    key = f"{body.date}::{body.site}::{body.dog_name}::{ts_int}"
    payload = {
        "key": key,
        "date": body.date,
        "site": body.site,
        "dog_name": body.dog_name,
        "start_ts": ts_int,
        "duration_s": round(float(body.duration_s), 2),
        "reason": (body.reason or "敏感画面").strip()[:200],
        "hidden_by": getattr(user, "username", None) or "super_admin",
        "hidden_at": _dt_hc.now().isoformat(timespec="seconds"),
    }
    res = await asyncio.to_thread(_mutate_hidden_clip_sync, payload, body.action)
    return ok(res)


@router.get("/day-video-health")
async def day_video_health(
    date: str = Query(...),
    site: str = Query(...),
    db: AsyncSession = Depends(get_db),
):
    """查询某天某场地录像健康状态与时间覆盖区间（机位映射规则与 /video-locate 完全一致）。"""
    import json as _j
    import os as _os
    from sqlalchemy import text as _text, select as _select
    from app.models.session_cam_map import SessionCamMap
    from app.services import cam_map_service as _cms

    sites = [s for s in ("bolangwang", "yingpeng") if site == "__all" or site == s]
    if not sites:
        sites = [site]
    items: list[dict] = []
    coverage: list[dict] = []
    counts: dict[str, int] = {"blank": 0, "partial": 0, "broken": 0, "ok": 0}

    def _to_int_map(raw) -> dict[str, int]:
        if isinstance(raw, str):
            try:
                raw = _j.loads(raw)
            except Exception:
                raw = {}
        if not isinstance(raw, dict):
            return {}
        out: dict[str, int] = {}
        for k, v in raw.items():
            ks = str(k).replace("cam", "").strip()
            if ks.isdigit() and str(v).isdigit():
                out[ks] = int(v)
        return out

    def _build_merged_map(def_map_raw, sess_map_raw) -> dict[str, int]:
        d_base = _to_int_map(def_map_raw)
        d_sess = _to_int_map(sess_map_raw)
        merged = {**d_base, **d_sess}
        for grp in (("1", "2", "3"), ("4", "5", "6")):
            explicit_srcs = {k for k in grp if k in d_sess}
            if explicit_srcs and len(explicit_srcs) < len(grp):
                used_rooms = {d_sess[k] for k in explicit_srcs if str(d_sess[k]) in grp}
                free_rooms = [int(r) for r in grp if int(r) not in used_rooms]
                conflict_srcs = [k for k in grp if k not in explicit_srcs and merged.get(k, int(k)) in used_rooms]
                for k, r in zip(conflict_srcs, free_rooms):
                    merged[k] = r
        return merged

    for st in sites:
        dpath = svc._day_dir_for(date, st)
        if not dpath:
            continue

        def_map: dict = {}
        if st == "bolangwang":
            try:
                dcfg = await _cms.get_default_mapping(db, site="bolangwang")
                eff = dcfg.get("effective_from")
                if eff and date >= eff:
                    def_map = dcfg.get("mapping") or {}
            except Exception:
                def_map = {}

        # 1) 扫描磁盘上真实存在的所有匹配 _VID_TS_RE 的 .mp4 文件（与 locate_video 完全同源）
        disk_files: dict[str, tuple[str, float, str, str]] = {}
        try:
            with _os.scandir(dpath) as it:
                for entry in it:
                    if not entry.name.lower().endswith(".mp4") or not entry.is_file():
                        continue
                    mv = _VID_TS_RE.search(entry.name)
                    if not mv or not (mv.group(4) or mv.group(5)):
                        continue
                    _ms3 = mv.group(3) or ""
                    skey = f"multicam_{mv.group(1)}_{mv.group(2)}{_ms3}"
                    dt = datetime.strptime(mv.group(1) + mv.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
                    vs = dt.timestamp() + int(_ms3 or 0) / 1000.0
                    raw_cam = (mv.group(4) or "cam").lower()
                    imu_tag = f"IMU{mv.group(5)}" if mv.group(5) else ""
                    disk_files[entry.name] = (skey, vs, raw_cam, imu_tag)
        except OSError:
            pass

        # 2) 读取 video_checks 已扫描记录
        pat = f"data_raw/{dpath.name}/%"
        rows = (await db.execute(
            _text("SELECT path, verdict, dark_frames, sampled, duration_sec, error FROM video_checks WHERE path LIKE :p ORDER BY path"),
            {"p": pat},
        )).all()

        skeys = {v[0] for v in disk_files.values()}
        parsed = []
        for r in rows:
            m = r._mapping
            fname = m["path"].rsplit("/", 1)[-1]
            # 若磁盘文件已被清理则忽略陈旧记录；若存在则优先用解析时间戳
            if disk_files and fname not in disk_files:
                continue
            mv = _VID_TS_RE.search(fname)
            if not mv or not (mv.group(4) or mv.group(5)):
                continue
            _ms3 = mv.group(3) or ""
            skey = f"multicam_{mv.group(1)}_{mv.group(2)}{_ms3}"
            skeys.add(skey)
            dt = datetime.strptime(mv.group(1) + mv.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
            v_start = dt.timestamp() + int(_ms3 or 0) / 1000.0
            dur = float(m["duration_sec"] or 3600.0)
            if dur <= 0:
                dur = 3600.0
            raw_cam = (mv.group(4) or "cam").lower()
            imu_tag = f"IMU{mv.group(5)}" if mv.group(5) else ""
            parsed.append((m, fname, skey, v_start, v_start + dur, raw_cam, imu_tag))

        cam_maps: dict[str, dict] = {}
        if skeys:
            mrows = (await db.execute(
                _select(SessionCamMap.session_key, SessionCamMap.mapping)
                .where(SessionCamMap.session_key.in_(skeys))
            )).all()
            for sk, mp in mrows:
                cam_maps[sk] = _to_int_map(mp)

        merged_cache: dict[str, dict[str, int]] = {}

        def _real_cam_for(raw_cam_s: str, skey_s: str) -> str:
            num = raw_cam_s[3:] if raw_cam_s.startswith("cam") else ""
            if not num.isdigit():
                return raw_cam_s
            if skey_s not in merged_cache:
                merged_cache[skey_s] = _build_merged_map(def_map, cam_maps.get(skey_s))
            mp = merged_cache[skey_s]
            return f"cam{mp.get(num, int(num))}"

        seen_fnames: set[str] = set()
        for m, fname, skey, vs, ve, raw_cam, imu_tag in parsed:
            seen_fnames.add(fname)
            v = str(m["verdict"] or "")
            if v in counts:
                counts[v] += 1
            real_cam = _real_cam_for(raw_cam, skey)
            coverage.append({
                "site": st,
                "real_cam": real_cam,
                "imu": imu_tag,
                "start_ts": round(vs, 1),
                "end_ts": round(ve, 1),
                "verdict": v or "unknown",
            })
            if v and v != "ok":
                items.append({
                    "site": st,
                    "filename": fname,
                    "verdict": v,
                    "dark_frames": m["dark_frames"],
                    "sampled": m["sampled"],
                    "duration_sec": m["duration_sec"],
                    "error": m["error"],
                    "start_ts": round(vs, 1),
                    "end_ts": round(ve, 1),
                    "raw_cam": raw_cam,
                    "real_cam": real_cam,
                    "imu": imu_tag,
                })

        # 3) 补充磁盘上存在但尚未入库 video_checks 的全部 .mp4，按相同机位映射计入覆盖
        for fname, (skey, vs, raw_cam, imu_tag) in sorted(disk_files.items()):
            if fname in seen_fnames:
                continue
            real_cam = _real_cam_for(raw_cam, skey)
            coverage.append({
                "site": st,
                "real_cam": real_cam,
                "imu": imu_tag,
                "start_ts": round(vs, 1),
                "end_ts": round(vs + 3610.0, 1),
                "verdict": "unscanned",
            })

    return ok({"date": date, "site": site, "counts": counts, "issues": items, "coverage": coverage})


@router.get("/session-cam-previews")
async def session_cam_previews(
    date: str = Query(...),
    site: str = Query(...),
    session_key: str = Query(...),
    start_ts: float = Query(...),
    duration_s: float = Query(5.0),
    group_cams: str = Query(""),
    db: AsyncSession = Depends(get_db),
):
    """返回指定 session_key 内同采集机各路原始 camN 在当前时刻的短片段播放地址（用于机位核对校准弹窗并排看画面）。"""
    import os as _os, asyncio as _aio
    dpath = svc._day_dir_for(date, site)
    if not dpath:
        raise HTTPException(404, f"找不到目录：{date} / {site}")
    want_cams = {f"cam{x.strip()}" for x in group_cams.split(",") if x.strip().isdigit()}
    prefix = f"{session_key}_"
    by_raw: dict[str, tuple[float, Path]] = {}
    with _os.scandir(dpath) as it:
        entries = [Path(e.path) for e in it if e.name.startswith(prefix) and e.name.lower().endswith(".mp4") and e.is_file()]
    for f in entries:
        m = _VID_TS_RE.search(f.name)
        if not m or not (m.group(4) or m.group(5)):
            continue
        raw_cam = (m.group(4) or "").lower()
        if want_cams and raw_cam not in want_cams:
            continue
        dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
        v_start = dt.timestamp() + int(m.group(3) or 0) / 1000.0
        diff = start_ts - v_start
        if -5.0 <= diff <= 3700.0 and raw_cam not in by_raw:
            by_raw[raw_cam] = (diff, f)

    items_raw = sorted(by_raw.items(), key=lambda kv: int(kv[0][3:]) if kv[0][3:].isdigit() else 999)
    kf = await _aio.gather(*[
        _keyframe_before(fp, max(0.0, df - CLIP_PRE_S)) for _, (df, fp) in items_raw
    ])
    health_map: dict[str, dict] = {}
    if items_raw:
        try:
            from sqlalchemy import text as _text
            rels = [f"data_raw/{dpath.name}/{fp.name}" for _, (_, fp) in items_raw]
            ph = ",".join(f":r{i}" for i in range(len(rels)))
            hrows = (await db.execute(
                _text(f"SELECT path, verdict, dark_frames, sampled, error FROM video_checks WHERE path IN ({ph})"),
                {f"r{i}": r for i, r in enumerate(rels)},
            )).all()
            for hr in hrows:
                hm = hr._mapping
                health_map[hm["path"]] = {
                    "verdict": hm["verdict"],
                    "dark_frames": hm["dark_frames"],
                    "sampled": hm["sampled"],
                    "error": hm["error"],
                }
        except Exception:
            pass

    exp = int(time.time()) + 1800
    out_cams: list[dict] = []
    for (raw_cam, (diff, fpath)), base in zip(items_raw, kf):
        rel = f"data_raw/{dpath.name}/{fpath.name}"
        _had_kf = base is not None
        if _had_kf:
            length = round(min(CLIP_MAX_S, max(diff - base, 0.0) + duration_s + CLIP_POST_S), 1)
            ss = round(base, 3)
            sig = _sign_video(f"{rel}#{ss}#{length}", exp)
            qs = urlencode({"rel": rel, "ss": ss, "t": length, "exp": exp, "sig": sig})
            url = f"/api/v1/app-delivery/video-clip?{qs}"
        else:
            base = 0.0
            sig = _sign_video(rel, exp)
            qs = urlencode({"rel": rel, "exp": exp, "sig": sig})
            url = f"/api/v1/app-delivery/video-stream?{qs}"
        d = diff - base
        out_cams.append({
            "raw_cam": raw_cam,
            "filename": fpath.name,
            "video_url": url,
            "offset_s": round(max(0.0, d - 3.0), 1),
            "event_offset_s": round(max(0.0, d), 1),
            "end_offset_s": round(max(max(0.0, d - 3.0) + 2.0, d + duration_s + 3.0), 1),
            "health": health_map.get(rel) or ({"verdict": "broken", "error": "缺少 moov 索引或无法解析（可能因中断未正常封尾）"} if not _had_kf else None),
        })
    return ok({"session_key": session_key, "cameras": out_cams})


# ---------------------------------------------------------------- 每日自动跑全部模型（默认前一天最新数据）
class AutoDailyConfigIn(BaseModel):
    enabled: bool | None = None
    run_hour: int | None = Field(None, ge=0, le=23)
    run_minute: int | None = Field(None, ge=0, le=59)


class AutoDailyRunIn(BaseModel):
    target_date: str | None = None
    dates: list[str] | None = None


def _auto_daily_payload() -> dict:
    cfg = svc.get_auto_daily_config()
    cfg["models"] = svc.ALL_AUTO_DAILY_MODELS
    cfg["default_target_date"] = svc.yesterday_cn()
    return cfg


@router.get("/auto-daily")
async def get_auto_daily():
    return ok(_auto_daily_payload())


@router.post("/auto-daily")
async def update_auto_daily(body: AutoDailyConfigIn):
    patch = {}
    if body.enabled is not None:
        patch["enabled"] = bool(body.enabled)
    if body.run_hour is not None:
        patch["run_hour"] = int(body.run_hour)
    if body.run_minute is not None:
        patch["run_minute"] = int(body.run_minute)
    if patch:
        svc.save_auto_daily_config(patch)
    return ok(_auto_daily_payload())


@router.post("/auto-daily/run-now")
async def run_auto_daily_now(body: AutoDailyRunIn | None = None):
    import asyncio
    cur = svc.get_auto_daily_config()
    if cur.get("running"):
        return ok(_auto_daily_payload())
    t_date = (body.target_date if body else None) or None
    t_dates = (body.dates if body else None) or None
    if t_date and not _DATE_STR_RE.match(t_date):
        raise HTTPException(status_code=400, detail="非法日期格式")
    if t_dates:
        for d in t_dates:
            if not _DATE_STR_RE.match(str(d)):
                raise HTTPException(status_code=400, detail=f"非法日期格式: {d}")
    asyncio.create_task(svc.run_auto_daily_all_models(target_date=t_date, dates=t_dates, trigger="manual"))
    await asyncio.sleep(0.05)
    return ok(_auto_daily_payload())


# ---------------------------------------------------------------- 瘙痒数据分析（逐日动态个体基线 + Whistle 4档 / C0·C1·C2 映射 + 24h节律）
_ITCH_ANALYTICS_CACHE: dict[tuple[str, str, bool], tuple[float, dict]] = {}
_ITCH_ANALYTICS_REFRESHING: set[tuple[str, str, bool]] = set()
_POP_HEALTHY_RATE_PER_H = 0.65  # Whistle 健康两档上界 (<=113s/24h ≈ 0.65次/h ≈ 15.6次/24h)

# Whistle 百万犬统计 4 档与我方 C0 / C1 / C2 跨单位映射表
_WHISTLE_C_REFERENCE = {
    "pop_healthy_rate_per_h": 0.65,
    "pop_healthy_count_24h": 15.6,
    "pop_healthy_sec_24h": 113.0,
    "tiers": [
        {"whistle": "① 极少 Infrequent", "c_level": "C0", "label": "C0 正常(极少)", "sec_range": [0, 52], "rate_range": [0.0, 0.30], "count_24h_range": [0, 7]},
        {"whistle": "② 偶尔 Occasional", "c_level": "C0", "label": "C0 正常(偶尔)", "sec_range": [52, 113], "rate_range": [0.30, 0.65], "count_24h_range": [7, 16]},
        {"whistle": "③ 偏高 Elevated", "c_level": "C1", "label": "C1 轻度异常", "sec_range": [114, 315], "rate_range": [0.65, 1.80], "count_24h_range": [16, 43]},
        {"whistle": "④ 重度 Severe", "c_level": "C2", "label": "C2 明显异常", "sec_range": [315, 9999], "rate_range": [1.80, 99.0], "count_24h_range": [43, 999]},
    ],
    "thresholds": {
        "rate_per_hour": {"pop": 0.65, "c1": 1.0, "c2": 1.8},
        "scratch_count": {"pop": 15.6, "c1": 24.0, "c2": 43.2},
        "scratch_duration_s": {"w1": 52.0, "pop": 113.0, "c1": 114.0, "c2": 315.0},
        "max_scratch_duration_s": {"c1": 18.0, "c2": 60.0},
    },
}


def _quantile(vals: list[float], q: float) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    pos = (len(s) - 1) * q
    lo = int(pos)
    hi = min(lo + 1, len(s) - 1)
    frac = pos - lo
    return round(s[lo] * (1.0 - frac) + s[hi] * frac, 3)


def _median_f(vals: list[float]) -> float:
    if not vals:
        return 0.0
    s = sorted(vals)
    n = len(s)
    mid = n // 2
    return float(s[mid]) if n % 2 == 1 else 0.5 * (s[mid - 1] + s[mid])


# 佩戴三档门控：<4h 未佩戴（不评级）/ 4~12h 佩戴不足（不给正式等级，仅提示疑似偏高）/ ≥12h 正常佩戴正式评级
_WEAR_UNWORN_H = 4.0
_WEAR_FULL_H = 12.0
# 桌面静置假佩戴：项圈放桌上/充电时阈值略高于未佩戴门限，会被判成「静止/睡眠」
_DESK_FULLDAY_ACT_S = 600.0      # 全天活动 <10min
_DESK_FULLDAY_ACT_RATIO = 0.012  # 且活动占比 <1.2%，且 0 抓挠 → 整天视为未佩戴
_DESK_BLOCK_S = 11.5 * 3600.0    # 连续 ≥11.5h 无任何 ≥6s 活动、无抓挠 → 该段静止视为桌面静置


def _desk_idle_intervals(all_evs: list[dict], summ: dict, cov: dict) -> tuple[float, float, list[tuple[float, float]], str]:
    """返回 (有效佩戴秒, 桌面静置秒, 桌面静置区间列表, 标记)。标记: '' / 'full_day_desk' / 'long_block'。"""
    notworn_s = float(summ.get("notworn_s") or summ.get("unworn_s") or 0.0)
    covered_s = float(cov.get("raw_covered_s") or 0.0)
    if covered_s <= 0:
        covered_s = sum(float(e.get("duration_s") or 0.0) for e in all_evs)
    raw_wear_s = max(0.0, covered_s - notworn_s)
    act_s = float(summ.get("active_s") or 0.0)
    sc_cnt = sum(1 for e in all_evs if int(e.get("class_id", -1)) == 3)

    def _still_iv() -> list[tuple[float, float]]:
        return [
            (float(e.get("start_ts") or 0.0), float(e.get("start_ts") or 0.0) + float(e.get("duration_s") or 0.0))
            for e in all_evs if int(e.get("class_id", -1)) == 1
        ]

    if raw_wear_s > 0 and sc_cnt == 0 and act_s < _DESK_FULLDAY_ACT_S and act_s / raw_wear_s < _DESK_FULLDAY_ACT_RATIO:
        return 0.0, raw_wear_s, _still_iv(), "full_day_desk"

    desk_iv: list[tuple[float, float]] = []
    run_iv: list[tuple[float, float]] = []
    run_span = 0.0
    for e in all_evs:
        cid = int(e.get("class_id", -1))
        dur = float(e.get("duration_s") or 0.0)
        st = float(e.get("start_ts") or 0.0)
        if cid == 3 or (cid == 2 and dur >= 6.0):
            if run_span >= _DESK_BLOCK_S:
                desk_iv.extend(run_iv)
            run_iv, run_span = [], 0.0
        else:
            run_span += dur
            if cid == 1:
                run_iv.append((st, st + dur))
    if run_span >= _DESK_BLOCK_S:
        desk_iv.extend(run_iv)
    desk_s = sum(b - a for a, b in desk_iv)
    eff = max(0.0, raw_wear_s - desk_s)
    if desk_s > 0 and sc_cnt == 0 and act_s < _DESK_FULLDAY_ACT_S and act_s / max(eff, 1.0) < _DESK_FULLDAY_ACT_RATIO:
        return 0.0, raw_wear_s, _still_iv(), "full_day_desk"
    return eff, desk_s, desk_iv, ("long_block" if desk_s > 0 else "")


def _wear_status(wear_h: float) -> str:
    if wear_h < _WEAR_UNWORN_H:
        return "unworn"
    if wear_h < _WEAR_FULL_H:
        return "short"
    return "ok"


def _classify_whistle_c(rate_h: float | None, dur_s: float, wear_h: float, max_dur_s: float, rel_self: float | None) -> tuple[str, str]:
    """返回 (whistle_tier_short, c_ref_level: C0/C1/C2)，综合 Whistle 折算 24h 秒数、频次与个体基线偏离。
    仅对 ≥4h 计算参考档位；调用方再按佩戴三档决定是否作为正式等级输出。"""
    if wear_h < _WEAR_UNWORN_H or rate_h is None:
        return ("未佩戴(<4h)", "—")
    norm_sec = dur_s * (24.0 / max(wear_h, 4.0))
    if norm_sec < 52.0:
        w_short = "Whistle①极少"
    elif norm_sec <= 113.0:
        w_short = "Whistle②偶尔"
    elif norm_sec <= 315.0:
        w_short = "Whistle③偏高"
    else:
        w_short = "Whistle④重度"

    # 参考 C 档位（与 algo_service 群体+个体双尺子护栏一致）
    rs = rel_self or 1.0
    if max_dur_s >= 60.0 or rate_h >= 1.80 or norm_sec > 315.0 or (rate_h >= 1.2 and rs >= 3.0):
        c_lvl = "C2"
    elif rate_h >= 1.00 or norm_sec >= 114.0 or (rate_h >= 0.65 and rs >= 1.45):
        c_lvl = "C1"
    else:
        c_lvl = "C0"
    return (w_short, c_lvl)


def _compute_itch_analytics_sync(model: str, gap_mode: str = "bridge_short", slice_checkpoints: bool = True) -> dict:
    import os
    from datetime import date as _date_cls, datetime as _dt
    cfg_suffix = f"{model}_{gap_mode}_{'ckpt' if slice_checkpoints else 'raw'}_{svc.POST_VER}"
    suf = f"_{cfg_suffix}.json"
    raw_rows: list[dict] = []
    try:
        fnames = sorted(fn for fn in os.listdir(svc.CACHE_DIR) if fn.endswith(suf))
    except OSError:
        fnames = []

    for fn in fnames:
        ds = fn[:10]
        if not _DATE_STR_RE.match(ds):
            continue
        site = fn[11:-len(suf)]
        fp = svc.CACHE_DIR / fn
        try:
            dp = svc._load_json_cached(fp)
        except Exception:
            continue
        try:
            day_start_ts = _dt.fromisoformat(f"{ds}T00:00:00+08:00").timestamp()
        except Exception:
            day_start_ts = 0.0
        for dog in (dp.get("dogs") or []):
            dn = str(dog.get("dog_name") or "").strip()
            if not dn or svc.is_unbound_dog_name(dn):
                continue
            d_site = str(dog.get("site") or site)
            summ = dog.get("summary") or {}
            cov = dog.get("coverage") or {}
            all_evs = sorted(
                (dog.get("events") or []),
                key=lambda x: float(x.get("start_ts") or 0.0),
            )
            eff_wear_s, desk_s, desk_iv, desk_tag = _desk_idle_intervals(all_evs, summ, cov)
            sc_events = [e for e in all_evs if int(e.get("class_id", -1)) == 3]
            sc_cnt = len(sc_events)
            durs = [float(e.get("duration_s") or 0.0) for e in sc_events]
            sc_dur = round(sum(durs), 1)
            max_dur = round(max(durs, default=0.0), 1)
            b_short = sum(1 for d in durs if d < 5.0)
            b_mid = sum(1 for d in durs if 5.0 <= d < 15.0)
            b_long = sum(1 for d in durs if d >= 15.0)

            # 构建连续睡眠区间（连续睡眠 ≥5min 后紧邻唤醒过渡 ≤45s 且唤醒活动 ≤35s 内发生抓挠，才记为真实睡眠痒醒；
            # 若两段睡眠中间无抓挠且翻身间隔 ≤60s 则合并为同一段睡眠，若有抓挠则保留断点以精确标出睡中痒醒位置）
            sleep_segs: list[list[float]] = []
            saw_sc_since_sleep = False
            for ev_any in all_evs:
                cid = int(ev_any.get("class_id", -1))
                if cid == 3:
                    saw_sc_since_sleep = True
                if ev_any.get("sleep"):
                    es = float(ev_any.get("start_ts") or 0.0)
                    ee = es + float(ev_any.get("duration_s") or 0.0)
                    if sleep_segs and not saw_sc_since_sleep and (es - sleep_segs[-1][1]) <= 60.0:
                        sleep_segs[-1][1] = max(sleep_segs[-1][1], ee)
                    else:
                        sleep_segs.append([es, ee])
                    saw_sc_since_sleep = False
            valid_sleep = [sg for sg in sleep_segs if (sg[1] - sg[0]) >= 300.0]
            if desk_iv:
                # 桌面静置时段里的「睡眠」是假的（项圈没戴），过半落在静置区间内的睡眠段直接剔除
                def _desk_ov(a: float, b: float) -> float:
                    return sum(max(0.0, min(b, d1) - max(a, d0)) for d0, d1 in desk_iv)
                valid_sleep = [sg for sg in valid_sleep if _desk_ov(sg[0], sg[1]) < 0.5 * (sg[1] - sg[0])]
            sleep_spans: list[list[float]] = []
            if day_start_ts > 0:
                for sl_s, sl_e in valid_sleep:
                    m0 = round(max(0.0, min(1440.0, (sl_s - day_start_ts) / 60.0)), 1)
                    m1 = round(max(0.0, min(1440.0, (sl_e - day_start_ts) / 60.0)), 1)
                    if m1 > m0:
                        sleep_spans.append([m0, m1])

            hourly = [0] * 24
            hourly_sleep_intr = [0] * 24
            night_cnt = 0
            cluster_cnt = 0
            sleep_intr_cnt = 0          # 真实睡眠被痒醒次数（同一段睡眠醒来连挠多段记为 1 次痒醒，与图上红针 1:1 对应）
            sleep_intr_bouts = 0        # 痒醒后紧邻爆发的抓挠总段数（例如富贵 12-08 痒醒 6 次、连挠 26 段）
            deep_night_intr_cnt = 0
            sleep_intr_seqs: list[int] = []   # 每次痒醒的首段代表 seq（供弹窗按次上一条/下一条切换）
            sleep_intr_marks: list[list[float | int]] = []  # [m_at, tot_dur_s, first_seq, pre_min, resumed_sl, bout_cnt, last_seq]
            prev_end: float | None = None
            # 按同一次睡眠打断聚合簇：记录 (hit_sl, first_ts, last_end_ts, tot_dur, first_seq, last_seq, bout_cnt, hr)
            intr_clusters: list[dict] = []
            for e in sc_events:
                ts = e.get("start_ts")
                dur_e = float(e.get("duration_s") or 0.0)
                seq_i = int(e.get("seq") or 0)
                if ts is not None:
                    ts_f = float(ts)
                    if prev_end is not None and (ts_f - prev_end) <= 600.0:
                        cluster_cnt += 1
                    prev_end = ts_f + dur_e
                    hr = -1
                    try:
                        hr = _dt.fromtimestamp(ts_f, _TZ_CN).hour
                        hourly[hr] += 1
                        if hr >= 22 or hr < 6:
                            night_cnt += 1
                    except Exception:
                        pass
                    hit_sl: tuple[float, float] | None = None
                    for sl_s, sl_e in valid_sleep:
                        if sl_s > ts_f:
                            break
                        if sl_e <= ts_f and (ts_f - sl_e) <= 45.0:
                            # 核查 [sl_e, ts_f] 过渡期：若狗狗早已起床连续活动 >35s 或摘除项圈，则非睡中痒醒
                            act_gap_s = 0.0
                            unworn_gap_s = 0.0
                            for pe in all_evs:
                                ps = float(pe.get("start_ts") or 0.0)
                                pd = float(pe.get("duration_s") or 0.0)
                                pe_end = ps + pd
                                if pe_end <= sl_e:
                                    continue
                                if ps >= ts_f:
                                    break
                                ov = max(0.0, min(pe_end, ts_f) - max(ps, sl_e))
                                pcid = int(pe.get("class_id", -1))
                                if pcid == 2:
                                    act_gap_s += ov
                                elif pcid == 0:
                                    unworn_gap_s += ov
                            if act_gap_s <= 35.0 and unworn_gap_s <= 2.0:
                                hit_sl = (sl_s, sl_e)
                        elif sl_s <= ts_f <= sl_e and (ts_f - sl_s) >= 300.0:
                            hit_sl = (sl_s, sl_e)
                            break
                    # 若前一个真实痒醒簇刚发生且间隔 ≤60s（中间未重新入睡且未走开持续活动 >45s），将紧邻连挠并入同一次痒醒事件
                    if intr_clusters and (ts_f - intr_clusters[-1]["last_end_ts"]) <= 60.0:
                        prev_ce = intr_clusters[-1]["last_end_ts"]
                        has_sleep_between = False
                        between_act_s = 0.0
                        for ev_b in all_evs:
                            bs = float(ev_b.get("start_ts") or 0.0)
                            bd = float(ev_b.get("duration_s") or 0.0)
                            be_end = bs + bd
                            if be_end <= prev_ce:
                                continue
                            if bs >= ts_f:
                                break
                            if ev_b.get("sleep") and bd >= 20.0 and bs >= prev_ce:
                                has_sleep_between = True
                                break
                            if int(ev_b.get("class_id", -1)) == 2:
                                between_act_s += max(0.0, min(be_end, ts_f) - max(bs, prev_ce))
                        if not has_sleep_between and between_act_s <= 45.0:
                            c_last = intr_clusters[-1]
                            c_last["last_end_ts"] = ts_f + dur_e
                            c_last["tot_dur"] += dur_e
                            c_last["bout_cnt"] += 1
                            c_last["last_seq"] = seq_i
                            sleep_intr_bouts += 1
                            continue
                    if hit_sl is not None:
                        if intr_clusters and intr_clusters[-1]["hit_sl"] == hit_sl:
                            c_last = intr_clusters[-1]
                            c_last["last_end_ts"] = ts_f + dur_e
                            c_last["tot_dur"] += dur_e
                            c_last["bout_cnt"] += 1
                            c_last["last_seq"] = seq_i
                            sleep_intr_bouts += 1
                        else:
                            intr_clusters.append({
                                "hit_sl": hit_sl,
                                "first_ts": ts_f,
                                "last_end_ts": ts_f + dur_e,
                                "tot_dur": dur_e,
                                "first_seq": seq_i,
                                "last_seq": seq_i,
                                "bout_cnt": 1,
                                "hr": hr,
                            })
                            sleep_intr_bouts += 1

            for ic in intr_clusters:
                sleep_intr_cnt += 1
                sleep_intr_seqs.append(ic["first_seq"])
                hr_c = ic["hr"]
                if 0 <= hr_c < 24:
                    hourly_sleep_intr[hr_c] += 1
                    if 0 <= hr_c < 5:
                        deep_night_intr_cnt += 1
                sc_end_ts = ic["last_end_ts"]
                resumed_sl = 0
                post_act_before_sl = 0.0
                for af_ev in all_evs:
                    af_s = float(af_ev.get("start_ts") or 0.0)
                    af_d = float(af_ev.get("duration_s") or 0.0)
                    af_e = af_s + af_d
                    if af_e <= sc_end_ts:
                        continue
                    if af_s - sc_end_ts > 60.0:
                        break
                    if af_ev.get("sleep") and af_d >= 30.0 and post_act_before_sl <= 30.0:
                        resumed_sl = 1
                        break
                    if int(af_ev.get("class_id", -1)) == 2:
                        post_act_before_sl += max(0.0, min(af_e, sc_end_ts + 60.0) - max(af_s, sc_end_ts))
                if day_start_ts > 0:
                    sl_s0, sl_e0 = ic["hit_sl"]
                    m_at = round(max(0.0, min(1440.0, (ic["first_ts"] - day_start_ts) / 60.0)), 1)
                    pre_min = round(max(5.0, (min(ic["first_ts"], sl_e0) - sl_s0) / 60.0), 1)
                    sleep_intr_marks.append([
                        m_at,
                        round(ic["tot_dur"], 1),
                        ic["first_seq"],
                        pre_min,
                        resumed_sl,
                        ic["bout_cnt"],
                        ic["last_seq"],
                    ])

            sleep_s_val = float(summ.get("sleep_s") or 0.0)
            if desk_iv or (sleep_s_val <= 0 and valid_sleep):
                sleep_s_val = sum((sg[1] - sg[0]) for sg in valid_sleep)
            sleep_h = round(min(24.0, sleep_s_val / 3600.0), 2)
            raw_wear_h = round(min(24.0, (eff_wear_s + desk_s) / 3600.0), 2)
            wear_h = round(min(24.0, eff_wear_s / 3600.0), 2)
            wear_status = _wear_status(wear_h)
            if wear_status == "unworn":
                sleep_h = 0.0
            rate_h = round(sc_cnt / wear_h, 3) if wear_status != "unworn" else None
            raw_rows.append({
                "date": ds,
                "site": d_site,
                "dog_name": dn,
                "dog_key": f"{d_site}::{dn}",
                "scratch_count": sc_cnt,
                "scratch_duration_s": sc_dur,
                "max_scratch_duration_s": max_dur,
                "night_count": night_cnt,
                "cluster_count": cluster_cnt,
                "sleep_hours": sleep_h,
                "sleep_interrupt_count": sleep_intr_cnt,
                "sleep_interrupt_bouts": sleep_intr_bouts,
                "deep_night_interrupt_count": deep_night_intr_cnt,
                "hourly_sleep_interrupt_counts": hourly_sleep_intr,
                "sleep_spans": sleep_spans,
                "sleep_interrupt_marks": sleep_intr_marks,
                "sleep_interrupt_seqs": sleep_intr_seqs,
                "hourly_counts": hourly,
                "dur_buckets": [b_short, b_mid, b_long],
                "wear_hours": wear_h,
                "raw_wear_hours": raw_wear_h,
                "desk_idle_hours": round(desk_s / 3600.0, 2),
                "desk_idle_tag": desk_tag,
                "wear_status": wear_status,
                "rate_per_hour": rate_h,
            })

    # 按狗按时间顺序逐日实时演进动态个体基线（严格对齐 algo_service compute_personal_baseline_rate）
    by_dog: dict[str, list[dict]] = {}
    for r in raw_rows:
        by_dog.setdefault(r["dog_key"], []).append(r)

    rows: list[dict] = []
    dog_baselines: list[dict] = []
    phase_names = {
        0: "学习期(<3绿灯天)",
        1: "初评期(3~6绿灯天)",
        2: "进阶期(7~29绿灯天)",
        3: "稳态期(>=30绿灯天)",
    }

    for dkey, dlist in sorted(by_dog.items()):
        dlist.sort(key=lambda x: x["date"])
        green_hist: list[tuple[int, float]] = []  # (ordinal_day, rate_per_h)
        green_dur_per_h_hist: list[tuple[int, float]] = []
        prev_ema: float | None = None
        agg_hourly = [0] * 24
        agg_hourly_intr = [0] * 24
        agg_buckets = [0, 0, 0]
        tot_clusters = 0
        tot_sc = 0
        tot_night = 0
        tot_sleep_intr = 0
        tot_sleep_bouts = 0
        tot_deep_intr = 0

        for r in dlist:
            for h_i in range(24):
                agg_hourly[h_i] += r["hourly_counts"][h_i]
                agg_hourly_intr[h_i] += r["hourly_sleep_interrupt_counts"][h_i]
            for b_i in range(3):
                agg_buckets[b_i] += r["dur_buckets"][b_i]
            tot_clusters += r["cluster_count"]
            tot_sc += r["scratch_count"]
            tot_night += r["night_count"]
            tot_sleep_intr += r["sleep_interrupt_count"]
            tot_sleep_bouts += r["sleep_interrupt_bouts"]
            tot_deep_intr += r["deep_night_interrupt_count"]

            ord_day = _date_cls.fromisoformat(r["date"]).toordinal()
            wh = r["wear_hours"]
            rate = r["rate_per_hour"] if r["rate_per_hour"] is not None else 0.0
            dur_rate = (r["scratch_duration_s"] / wh) if wh >= 1.0 else 4.7

            is_green = wh >= _WEAR_FULL_H
            if is_green:
                green_hist.append((ord_day, rate))
                green_dur_per_h_hist.append((ord_day, dur_rate))

            total_green = len(green_hist)
            rates_30d = [rv for od, rv in green_hist if (ord_day - od) <= 30]
            durs_30d = [dv for od, dv in green_dur_per_h_hist if (ord_day - od) <= 30]

            # 新戴前 2 天异物适应期高值自动去噪（满 5 个绿灯天后启用）
            if len(rates_30d) >= 5:
                later_med = _median_f(rates_30d[2:])
                keep_idx = [i for i, rv in enumerate(rates_30d) if not (i < 2 and rv > max(later_med * 1.5, 0.8))]
                if keep_idx:
                    rates_30d = [rates_30d[i] for i in keep_idx]
                    durs_30d = [durs_30d[i] for i in keep_idx]

            n_g30 = len(rates_30d)
            if n_g30 == 0:
                base_rate = _POP_HEALTHY_RATE_PER_H
                base_dur_h = 113.0 / 24.0
            elif n_g30 < 7:
                med_self = _median_f(rates_30d)
                med_dur = _median_f(durs_30d)
                base_rate = (n_g30 * med_self + 2.0 * _POP_HEALTHY_RATE_PER_H) / (n_g30 + 2.0)
                base_dur_h = (n_g30 * med_dur + 2.0 * (113.0 / 24.0)) / (n_g30 + 2.0)
            else:
                base_rate = _median_f(rates_30d)
                base_dur_h = _median_f(durs_30d)

            base_rate = round(max(base_rate, 0.08), 3)
            base_dur_h = max(base_dur_h, 0.5)
            phase = 0 if total_green < 3 else (1 if total_green < 7 else (2 if total_green < 30 else 3))

            # 3 日平滑只吃正常佩戴日，未佩戴/佩戴不足日沿用前值，不把趋势线拽到 0
            if prev_ema is None:
                ema3 = rate if is_green else base_rate
            else:
                ema3 = prev_ema if not is_green else (0.5 * rate + 0.5 * prev_ema)
            prev_ema = ema3
            ema3_r = round(ema3, 3)

            eff_wh = wh if wh >= 4.0 else 24.0
            dyn_base_count = round(base_rate * eff_wh, 1)
            dyn_base_dur_s = round(base_dur_h * eff_wh, 1)
            rel_self = round((rate + 0.15) / (base_rate + 0.15), 2) if wh >= 4.0 else None
            rel_pop = round(rate / _POP_HEALTHY_RATE_PER_H, 2) if wh >= 4.0 else None
            norm_24h_sec = round(r["scratch_duration_s"] * (24.0 / max(wh, 4.0)), 1) if wh >= 4.0 else 0.0
            w_tier, c_lvl = _classify_whistle_c(r["rate_per_hour"], r["scratch_duration_s"], wh, r["max_scratch_duration_s"], rel_self)
            ws = r["wear_status"]
            suspect_lvl = ""
            if ws == "unworn":
                w_tier = "桌面静置·未佩戴" if r.get("desk_idle_tag") == "full_day_desk" else f"未佩戴({wh:.1f}h)"
                c_lvl = "—"
            elif ws == "short":
                # 佩戴不足不出正式等级；仅当已折算达到 C1/C2 时提示「疑似偏高」
                suspect_lvl = c_lvl if c_lvl in ("C1", "C2") else ""
                w_tier = f"佩戴不足({wh:.1f}h)" + (f"·疑似{suspect_lvl}" if suspect_lvl else "")
                c_lvl = "—"
            r["suspect_level"] = suspect_lvl

            r["dynamic_baseline_rate"] = base_rate
            r["dynamic_baseline_count"] = dyn_base_count
            r["dynamic_baseline_duration_s"] = dyn_base_dur_s
            r["ema3_rate_per_hour"] = ema3_r
            r["green_days_30d"] = n_g30
            r["total_green_days"] = total_green
            r["baseline_phase"] = phase
            r["baseline_phase_label"] = phase_names[phase]
            r["quality_tier"] = "green" if ws == "ok" else ("yellow" if ws == "short" else "red")
            r["ratio_vs_self"] = rel_self
            r["ratio_vs_group"] = rel_pop
            r["norm_24h_duration_s"] = norm_24h_sec
            r["whistle_tier"] = w_tier
            r["c_ref_level"] = c_lvl
            rows.append(r)

        valid_days = [x for x in dlist if x["wear_status"] == "ok"] or [x for x in dlist if x["wear_status"] == "short"] or dlist
        first_valid = valid_days[0]
        latest = valid_days[-1]
        last_any = dlist[-1]
        lat_rate = latest["rate_per_hour"] if latest["rate_per_hour"] is not None else 0.0
        cur_base = latest["dynamic_baseline_rate"]
        avg_cnt = round(sum(x["scratch_count"] for x in valid_days) / len(valid_days), 1)
        avg_dur = round(sum(x["scratch_duration_s"] for x in valid_days) / len(valid_days), 1)
        max_single = round(max((x["max_scratch_duration_s"] for x in dlist), default=0.0), 1)
        dog_baselines.append({
            "dog_key": dkey,
            "site": dlist[0]["site"],
            "dog_name": dlist[0]["dog_name"],
            "days": len(dlist),
            "valid_days": len(valid_days),
            "green_days": latest["total_green_days"],
            "baseline_phase": latest["baseline_phase"],
            "baseline_phase_label": latest["baseline_phase_label"],
            "initial_baseline_rate": first_valid["dynamic_baseline_rate"],
            "median_rate_per_hour": cur_base,  # 当前最新动态个体基线 (次/h)
            "current_baseline_count_24h": round(cur_base * 24.0, 1),
            "mean_rate_per_hour": round(sum((x["rate_per_hour"] or 0.0) for x in valid_days) / len(valid_days), 3),
            "avg_daily_count": avg_cnt,
            "avg_daily_duration_s": avg_dur,
            "max_single_duration_s": max_single,
            "latest_date": latest["date"],
            "latest_count": latest["scratch_count"],
            "latest_duration_s": latest["scratch_duration_s"],
            "latest_norm_24h_duration_s": latest["norm_24h_duration_s"],
            "latest_rate_per_hour": lat_rate,
            "latest_whistle_tier": latest["whistle_tier"],
            "latest_c_level": latest["c_ref_level"],
            "ratio_vs_self": latest["ratio_vs_self"],
            "ratio_vs_group": latest["ratio_vs_group"] if latest["ratio_vs_group"] is not None else 0.0,
            "hourly_counts": agg_hourly,
            "hourly_sleep_interrupt_counts": agg_hourly_intr,
            "dur_buckets": agg_buckets,
            "burst_pct": round((tot_clusters / tot_sc) * 100.0, 1) if tot_sc > 0 else 0.0,
            "night_pct": round((tot_night / tot_sc) * 100.0, 1) if tot_sc > 0 else 0.0,
            "total_sleep_interrupts": tot_sleep_intr,
            "total_sleep_interrupt_bouts": tot_sleep_bouts,
            "deep_night_interrupts": tot_deep_intr,
            "avg_daily_sleep_interrupts": round(tot_sleep_intr / len(valid_days), 2),
            "avg_daily_sleep_hours": round(sum(x["sleep_hours"] for x in valid_days) / len(valid_days), 1),
            "sleep_interrupt_pct": round((tot_sleep_bouts / tot_sc) * 100.0, 1) if tot_sc > 0 else 0.0,
            "latest_sleep_interrupt_count": latest["sleep_interrupt_count"],
            "latest_sleep_hours": latest["sleep_hours"],
            "last_day_date": last_any["date"],
            "last_day_wear_status": last_any["wear_status"],
            "last_day_wear_hours": last_any["wear_hours"],
            "ok_days": sum(1 for x in dlist if x["wear_status"] == "ok"),
            "short_days": sum(1 for x in dlist if x["wear_status"] == "short"),
            "unworn_days": sum(1 for x in dlist if x["wear_status"] == "unworn"),
        })

    valid_rates = [r["rate_per_hour"] for r in rows if r["rate_per_hour"] is not None and r["wear_status"] == "ok"]
    group_baseline = {
        "healthy_ref_rate_per_hour": _POP_HEALTHY_RATE_PER_H,
        "healthy_ref_count_24h": 15.6,
        "healthy_ref_duration_s_24h": 113.0,
        "cohort_median_rate_per_hour": _quantile(valid_rates, 0.5),
        "cohort_mean_rate_per_hour": round(sum(valid_rates) / len(valid_rates), 3) if valid_rates else 0.0,
        "cohort_p75_rate_per_hour": _quantile(valid_rates, 0.75),
        "valid_dog_days": len(valid_rates),
        "whistle_c_reference": _WHISTLE_C_REFERENCE,
    }
    dog_baselines.sort(key=lambda x: (x["latest_rate_per_hour"], x["median_rate_per_hour"]), reverse=True)
    return {
        "model": model,
        "group_baseline": group_baseline,
        "dog_baselines": dog_baselines,
        "daily_rows": rows,
    }


async def _refresh_itch_analytics_bg(ck: tuple[str, str, bool]) -> None:
    import asyncio, time as _t
    try:
        out = await asyncio.to_thread(_compute_itch_analytics_sync, ck[0], ck[1], ck[2])
        _ITCH_ANALYTICS_CACHE[ck] = (_t.monotonic(), out)
    except Exception:
        pass
    finally:
        _ITCH_ANALYTICS_REFRESHING.discard(ck)


_ITCH_ANALYTICS_EPOCH: int = -1


@router.get("/itch-analytics")
async def get_itch_analytics(
    model: str = Query("srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict"),
    gap_mode: str = Query("bridge_short"),
    slice_checkpoints: bool = Query(True),
):
    global _ITCH_ANALYTICS_EPOCH
    import asyncio, time as _t
    cur_ep = svc.get_binding_epoch()
    if cur_ep != _ITCH_ANALYTICS_EPOCH:
        _ITCH_ANALYTICS_EPOCH = cur_ep
        _ITCH_ANALYTICS_CACHE.clear()
    ck = (model, gap_mode, bool(slice_checkpoints))
    now_m = _t.monotonic()
    hit = _ITCH_ANALYTICS_CACHE.get(ck)
    if hit:
        age = now_m - hit[0]
        if age < 180.0:
            return ok(hit[1])
        if age < 900.0:
            if ck not in _ITCH_ANALYTICS_REFRESHING:
                _ITCH_ANALYTICS_REFRESHING.add(ck)
                asyncio.create_task(_refresh_itch_analytics_bg(ck))
            return ok(hit[1])
    out = await asyncio.to_thread(_compute_itch_analytics_sync, model, gap_mode, bool(slice_checkpoints))
    if len(_ITCH_ANALYTICS_CACHE) > 24:
        _ITCH_ANALYTICS_CACHE.clear()
    _ITCH_ANALYTICS_CACHE[ck] = (_t.monotonic(), out)
    return ok(out)


class CareReviewIn(BaseModel):
    episode_id: str
    verdict: str  # confirm | relabel | reject | clear
    actual_category: str | None = None
    note: str | None = None


class CareSequenceGuessIn(BaseModel):
    hour: float = 15.0
    core_dur_min: float = 35.0
    pre_active_min: float = 12.0
    pre_walk_streak_min: float = 0.0
    pre_sleep_ratio: float = 0.0
    core_unworn_ratio: float = 0.95
    core_rest_ratio: float = 0.05
    core_active_ratio: float = 0.0
    switch_rate_per_min: float = 0.0
    short_bursts: int = 0
    post_active_min: float = 6.5
    post_scratch_cnt: int = 3
    paired_takeover: bool = False
    charging: bool | None = False
    dog_itch_rate_h: float = 0.6


@router.get("/care-analytics")
async def get_care_analytics(
    model: str = Query("srv:edge_m2m_16s_3ax_ssl_best@viterbi_strict"),
    gap_mode: str = Query("bridge_short"),
    slice_checkpoints: bool = Query(True),
    force: bool = Query(False),
):
    from app.services.care_sequence_service import compute_care_analytics
    out = await compute_care_analytics(
        model=model,
        gap_mode=gap_mode,
        slice_checkpoints=bool(slice_checkpoints),
        force=bool(force),
    )
    return ok(out)


@router.post("/care-reviews")
async def save_care_episode_review(body: CareReviewIn, user=Depends(get_current_user)):
    import asyncio
    from app.services.care_sequence_service import invalidate_care_cache, save_care_review_sync
    reviewer = getattr(user, "display_name", None) or getattr(user, "username", None) or "user"
    saved = await asyncio.to_thread(
        save_care_review_sync,
        body.episode_id,
        body.verdict,
        body.actual_category,
        body.note,
        str(reviewer),
    )
    invalidate_care_cache()
    return ok({"episode_id": body.episode_id, "review": saved})


@router.post("/care-sequence-guess")
async def guess_care_sequence(body: CareSequenceGuessIn):
    from app.services.care_sequence_service import CARE_BY_KEY, score_sequence_features
    feat = body.model_dump()
    scored = score_sequence_features(feat)
    fcat = scored["fused"]["category"]
    meta = CARE_BY_KEY.get(fcat)
    # 生成通俗易懂的自然语言深度推理摘要
    nar_parts = []
    if feat["core_unworn_ratio"] >= 0.5:
        nar_parts.append(
            f"核心段检测到项圈被摘下约 {feat['core_dur_min']:.1f} 分钟"
            + ("，但配对备用圈同步接管佩戴" if feat["paired_takeover"] else "")
            + ("，且摘下期间电池存在充电升压" if feat["charging"] is True else ("，且电池电压无充电爬升（非充电临时摘除）" if feat["charging"] is False else ""))
        )
        nar_parts.append(
            f"重戴后 20 分钟内活跃 {feat['post_active_min']:.1f} 分钟、伴随高频抖挠 {feat['post_scratch_cnt']} 次"
        )
    else:
        if feat["pre_walk_streak_min"] >= 10:
            nar_parts.append(f"前序存在连续 {feat['pre_walk_streak_min']:.1f} 分钟的外出持续行走")
        nar_parts.append(
            f"核心段持续 {feat['core_dur_min']:.1f} 分钟（静止占比 {int(feat['core_rest_ratio']*100)}%，动静切换 {feat['switch_rate_per_min']:.1f} 次/分，短微振/微挣扎 {feat['short_bursts']} 次）"
        )
        if feat["post_scratch_cnt"] > 0:
            nar_parts.append(f"紧接爆发 {feat['post_scratch_cnt']} 次短促甩头/抓挠脉冲（该犬日常瘙痒基线 {feat['dog_itch_rate_h']:.2f} 次/h）")
    conclusion = (
        f"综合前后序列，最可能正在进行「{meta['icon']} {meta['name']}」（置信度 {scored['fused']['confidence']}%）。建议系统动作：{scored['fused']['reminder_action']}"
        if meta
        else f"综合上下文特征，更倾向于非洗护日常或自发瘙痒行为（置信度 {scored['fused']['confidence']}%），不触发洗护周期重置。"
    )
    scored["narrative"] = "；".join(nar_parts) + "。 " + conclusion
    return ok(scored)


@router.post("/care-profiles/import")
async def import_care_profiles(file: UploadFile = File(...)):
    import asyncio
    from app.services.care_profile_service import import_profiles_xlsx
    from app.services.care_sequence_service import invalidate_care_cache

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="上传文件为空")
    saved = await asyncio.to_thread(import_profiles_xlsx, raw, file.filename or "宠物健康管理表.xlsx")
    invalidate_care_cache()
    profs = saved.get("profiles") or []
    return ok({
        "imported_at": saved.get("imported_at"),
        "source": saved.get("source"),
        "count": len(profs),
        "dogs": sum(1 for x in profs if x.get("species") == "dog"),
        "cats": sum(1 for x in profs if x.get("species") == "cat"),
        "profiles": profs,
    })

"""App 真实行为事件交付 API（面向 App 后端联调与每日真实数据推送）。"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
from pathlib import Path
import re
import time
from urllib.parse import urlencode
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import get_current_user
from app.db.session import get_db
from app.schemas.envelope import ok
from app.services import app_delivery_service as svc
from app.services.media_resolver import PathTraversalError, resolve_nas_path
from app.services.range_stream import stream_file

open_router = APIRouter(prefix="/app-delivery", tags=["app-delivery"])
_VID_TS_RE = re.compile(r"multicam_(\d{8})_(\d{6})(\d{3})_.*?(cam\d+)?_?imu(\d+)_raw\.mp4$", re.IGNORECASE)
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
async def list_days(limit: int = Query(30, ge=1, le=90), model: str = Query("v11_micro_kd61_b045"), db: AsyncSession = Depends(get_db)):
    return ok(await svc.list_available_days(db, limit=limit, model=model))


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
):
    """定位某条 0x09 事件对应的原始小时 MP4 视频和精确播放偏移秒数（提前 3 秒起播）。"""
    dpath = svc._day_dir_for(date, site)
    if not dpath:
        raise HTTPException(404, f"找不到目录：{date} / {site}")

    cand_imus: list[str] = []
    if imu and imu.upper().startswith("IMU"):
        cand_imus.append(imu.upper())
    for x in (fallback_imus or "").split(","):
        u = x.strip().upper()
        if u.startswith("IMU") and u not in cand_imus:
            cand_imus.append(u)

    # 扫描目录中覆盖该时刻的所有相机视角（每台相机取最贴合的 1 个小时文件）
    by_cam: dict[str, tuple[float, float, Path, str, str]] = {}
    by_imu: dict[str, tuple[float, float, Path, str, str]] = {}
    for f in dpath.iterdir():
        if not f.is_file() or not f.name.lower().endswith(".mp4"):
            continue
        m = _VID_TS_RE.search(f.name)
        if not m:
            continue
        cam = (m.group(4) or "cam").lower()
        imu_num = m.group(5)
        imu_tag = f"IMU{imu_num}"
        dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
        v_start = dt.timestamp() + int(m.group(3)) / 1000.0
        diff = start_ts - v_start
        if -5.0 <= diff <= 3700.0:
            entry = (diff, v_start, f, cam, imu_tag)
            if cam not in by_cam or diff < by_cam[cam][0]:
                by_cam[cam] = entry
            if imu_tag not in by_imu or diff < by_imu[imu_tag][0]:
                by_imu[imu_tag] = entry

    if not by_cam:
        raise HTTPException(404, "该时刻未找到对应的原始录像文件（可能未录视频或已清理）")

    hit = None
    for ci in cand_imus:
        if ci in by_imu:
            hit = by_imu[ci]
            break
    if not hit:
        hit = sorted(by_cam.values(), key=lambda x: x[3])[0]

    exp = int(time.time()) + 1800

    def _pack(item: tuple[float, float, Path, str, str]) -> dict:
        diff, _vs, fpath, cam, matched_imu = item
        rel = f"data_raw/{dpath.name}/{fpath.name}"
        sig = _sign_video(rel, exp)
        qs = urlencode({"rel": rel, "exp": exp, "sig": sig})
        offset_s = round(max(0.0, diff - 3.0), 1)
        end_offset_s = round(max(offset_s + 2.0, diff + duration_s + 3.0), 1)
        return {
            "video_url": f"/api/v1/app-delivery/video-stream?{qs}",
            "filename": fpath.name,
            "camera": cam,
            "imu": matched_imu,
            "offset_s": offset_s,
            "event_offset_s": round(max(0.0, diff), 1),
            "end_offset_s": end_offset_s,
        }

    def _cam_sort_key(c: str):
        mm = re.search(r"(\d+)", c)
        return (int(mm.group(1)) if mm else 999, c)

    primary = _pack(hit)
    if site == "bolangwang":
        # 佛山博朗旺每只狗只保留 2 个固定视角：该狗自己的笼内摄像头 + 户外共享 cam7
        keep_cams = []
        p_cam = primary["camera"]
        if p_cam in by_cam:
            item = _pack(by_cam[p_cam])
            item["label"] = f"{p_cam} (户外)" if p_cam == "cam7" else f"{p_cam} (笼内)"
            keep_cams.append(item)
        if "cam7" in by_cam and p_cam != "cam7":
            item = _pack(by_cam["cam7"])
            item["label"] = "cam7 (户外)"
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


class BatchGenerateIn(BaseModel):
    start_date: str
    end_date: str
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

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
    db: AsyncSession = Depends(get_db),
):
    """定位某条 0x09 事件对应的原始小时 MP4 视频和精确播放偏移秒数（提前 3 秒起播）。

    有单间的场地按「这只狗住几号间 + 机位核对页存下的纠正」找画面，**不按文件名里的 camN / imuN**：
    采集机摄像头重插后文件名的 cam 号会错位（博朗旺 12-01 文件名 cam2 实际拍的是 3 号间），
    按文件名找，小七的事件会配上隔壁平安的画面。"""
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

    # 扫描目录中覆盖该时刻的所有相机视角（每台相机取最贴合的 1 个小时文件）
    found: list[tuple[float, float, Path, str, str, str]] = []
    import os as _os
    # scandir 直接拿目录项类型，不对 200+ 个文件逐个 stat（NAS 忙时每个 stat 都可能卡）
    with _os.scandir(dpath) as it:
        entries = [Path(e.path) for e in it if e.name.lower().endswith(".mp4") and e.is_file()]
    for f in entries:
        m = _VID_TS_RE.search(f.name)
        if not m:
            continue
        dt = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN)
        v_start = dt.timestamp() + int(m.group(3)) / 1000.0
        diff = start_ts - v_start
        if -5.0 <= diff <= 3700.0:
            skey = f"multicam_{m.group(1)}_{m.group(2)}{m.group(3)}"
            found.append((diff, v_start, f, (m.group(4) or "cam").lower(), f"IMU{m.group(5)}", skey))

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
    for diff, v_start, f, cam, imu_tag, skey in found:
        real = _real(cam, skey)  # 下面统一按「实际拍的房间」当机位
        entry = (diff, v_start, f, real, imu_tag)
        if real not in by_cam or diff < by_cam[real][0]:
            by_cam[real] = entry
        if imu_tag not in by_imu or diff < by_imu[imu_tag][0]:
            by_imu[imu_tag] = entry

    if not by_cam:
        raise HTTPException(404, "该时刻未找到对应的原始录像文件（可能未录视频或已清理）")

    hit = by_cam.get(f"cam{room}") if room is not None else None
    if not hit and room is None:
        # 没有单间的场地（影棚等）：还按文件名里配对的项圈找
        for ci in cand_imus:
            if ci in by_imu:
                hit = by_imu[ci]
                break
    if not hit:
        hit = sorted(by_cam.values(), key=lambda x: x[3])[0]

    exp = int(time.time()) + 1800

    # 要用到的机位，先并发查好各自片段起点（事件前 CLIP_PRE_S 秒往前最近的关键帧）
    use_items: list[tuple[float, float, Path, str, str]] = []
    for it in [hit] + list(by_cam.values()):
        if all(it[2] != u[2] for u in use_items):
            use_items.append(it)
    if site == "bolangwang":  # 博朗旺只用本间 + 户外 cam7
        keep = {hit[3], "cam7"}
        use_items = [u for u in use_items if u is hit or u[3] in keep]
    import asyncio as _aio
    kf = await _aio.gather(*[
        _keyframe_before(it[2], max(0.0, it[0] - CLIP_PRE_S)) for it in use_items
    ])
    kf_by_path = {it[2]: k for it, k in zip(use_items, kf)}

    def _pack(item: tuple[float, float, Path, str, str]) -> dict:
        diff, _vs, fpath, cam, matched_imu = item
        rel = f"data_raw/{dpath.name}/{fpath.name}"
        base = kf_by_path.get(fpath)
        if base is not None:
            # 只发事件前后这一小段（索引放开头），浏览器一次请求 ~1MB 就能播，
            # 不用再为看几秒去拉整小时文件的索引和好几个 4MB 分段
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
        d = diff - base  # 下面的偏移都是相对片段开头
        offset_s = round(max(0.0, d - 3.0), 1)
        end_offset_s = round(max(offset_s + 2.0, d + duration_s + 3.0), 1)
        return {
            "video_url": url,
            "filename": fpath.name,
            "camera": cam,  # 实际拍的房间（已按机位纠正换算），不是文件名里的 cam 号
            "imu": matched_imu,
            "offset_s": offset_s,
            "event_offset_s": round(max(0.0, d), 1),
            "end_offset_s": end_offset_s,
            "clip_base_s": round(base, 2),  # 片段开头在原始小时文件里的秒数（显示用）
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
                        vs = datetime.strptime(mc.group(1) + mc.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN).timestamp() + int(mc.group(3)) / 1000.0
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


_CSV_TS_RE = re.compile(r"multicam_(\d{8})_(\d{6})(\d{3})_.*?imu(\d+)_raw\.csv$", re.IGNORECASE)

# ---------------------------------------------------------------- 复核视频：按事件截小片段
CLIP_PRE_S = 30.0     # 事件前留多少秒（-5s 往回看、拖进度条用）
CLIP_POST_S = 30.0    # 事件后留多少秒
CLIP_MAX_S = 660.0    # 长片段（静止/休息几十分钟）最多截 11 分钟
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


async def _ensure_clip(src: Path, ss: float, length: float) -> Path | None:
    import asyncio
    CLIP_DIR.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha1(f"{src}|{ss}|{length}".encode()).hexdigest()[:24]
    out = CLIP_DIR / f"{key}.mp4"
    if out.exists() and out.stat().st_size > 0:
        return out
    lock = _clip_locks.setdefault(key, asyncio.Lock())
    async with lock:
        if out.exists() and out.stat().st_size > 0:
            return out
        tmp = CLIP_DIR / f"{key}.part.mp4"
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg", "-v", "error", "-y", "-ss", f"{ss:.3f}", "-i", str(src), "-t", f"{length:.3f}",
            "-c", "copy", "-movflags", "+faststart", "-avoid_negative_ts", "make_zero", str(tmp),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            rc = await asyncio.wait_for(proc.wait(), timeout=60)
        except asyncio.TimeoutError:
            proc.kill()
            rc = -1
        if rc != 0 or not tmp.exists() or tmp.stat().st_size == 0:
            tmp.unlink(missing_ok=True)
            return None
        tmp.replace(out)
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
        s = lines[i][:23].decode("ascii", "ignore")
        try:
            t = datetime.strptime(s, "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=_TZ_CN).timestamp()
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
            line = raw.decode("utf-8", "ignore")
            ts = line[:23]
            if ts < s0:
                continue
            if ts > s1:
                break
            p = line.rstrip("\n").split(",")
            if len(p) < 7:
                continue
            try:
                dt = datetime.strptime(p[0][:23], "%Y-%m-%d %H:%M:%S.%f").replace(tzinfo=_TZ_CN)
                vals = [float(x) for x in p[1:7]]
            except ValueError:
                continue
            if abs(vals[0]) + abs(vals[1]) + abs(vals[2]) + abs(vals[3]) + abs(vals[4]) + abs(vals[5]) > 1e-6:
                nonzero += 1
            rows.append((round((dt.timestamp() - t0) * 1000), vals[0], vals[1], vals[2], vals[3], vals[4], vals[5]))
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

    if end_ts <= start_ts or end_ts - start_ts > 900:
        raise HTTPException(400, "时间范围不对（最多 15 分钟）")
    m_imu = re.search(r"(\d+)", imu or "")
    if not m_imu:
        raise HTTPException(400, "imu 参数不对")
    dpath = svc._day_dir_for(date, site)
    if not dpath:
        raise HTTPException(404, f"找不到目录：{date} / {site}")
    # 同一个 IMU 在同一小时可能配了几个机位（cam4_imu15 / cam7_imu15），内容一样，按起始时间去重
    picked: dict[float, Path] = {}
    for f in dpath.iterdir():
        m = _CSV_TS_RE.search(f.name)
        if not m or m.group(4) != m_imu.group(1):
            continue
        v_start = datetime.strptime(m.group(1) + m.group(2), "%Y%m%d%H%M%S").replace(tzinfo=_TZ_CN).timestamp() + int(m.group(3)) / 1000.0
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
async def stream_delivery_clip(rel: str, ss: float, t: float, exp: int, sig: str, request: Request):
    """事件前后的小片段（-c copy 截取、索引放开头，约 1MB），第一次请求时现截（~0.1 秒），之后走缓存。"""
    if int(time.time()) > exp or not hmac.compare_digest(_sign_video(f"{rel}#{ss}#{t}", exp), sig):
        raise HTTPException(403, "视频链接已过期或签名无效")
    if not rel.startswith("data_raw/") or ".." in rel or t <= 0 or t > CLIP_MAX_S + 1 or ss < 0:
        raise HTTPException(403, "非法参数")
    try:
        real_path = resolve_nas_path(rel)
    except PathTraversalError:
        raise HTTPException(403, "非法路径")
    if not Path(real_path).is_file():
        raise HTTPException(404, "视频文件不存在")
    clip = await _ensure_clip(Path(real_path), ss, t)
    if clip is None:
        raise HTTPException(500, "截取视频片段失败")
    return await stream_file(request, str(clip), "video/mp4")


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

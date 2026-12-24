"""采集机实时心跳与多机蓝牙智能漫游 API。"""
from __future__ import annotations

from datetime import date as _date
import asyncio
import os
from pathlib import Path
import re
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user, require_role
from app.db.session import get_db
from app.models.user import User, UserRole
from app.schemas.envelope import ok
from app.services import collector_hub_service as hub

SNAP_DIR = hub.HUB_DIR / "snapshots"
_SAFE_RE = re.compile(r"^[A-Za-z0-9_.\-\u4e00-\u9fff]+$")

# 供采集机通过公司 VPN 无登录态上报心跳与拉取归属指令
open_router = APIRouter(prefix="/collector", tags=["collector-hub"])

# 供 Web 管理台查看状态、人工切换归属与总开关
router = APIRouter(
    prefix="/collector",
    tags=["collector-hub"],
    dependencies=[Depends(get_current_user)],
)


class ImuStatusIn(BaseModel):
    imu: str
    mac: str = ""
    dog_name: str = ""
    connected: bool = False
    hz: float = 0.0
    rssi: float | None = None
    still_sec: float = 0.0
    battery_pct: int | None = None
    battery_volts: float | None = None
    battery_charging: bool = False


class CameraStatusIn(BaseModel):
    label: str
    connected: bool = True
    fps: float = 0.0
    down_sec: float = 0.0


class HeartbeatIn(BaseModel):
    collector_id: str
    hostname: str = ""
    site: str = ""
    role: str | None = None
    cameras: list[CameraStatusIn] = Field(default_factory=list)
    imus: list[ImuStatusIn] = Field(default_factory=list)


class PinIn(BaseModel):
    imu: str
    collector_id: str = "auto"


class ConfigIn(BaseModel):
    roam_enabled: bool | None = None
    outdoor_min_rssi: int | None = None
    auto_sync_nas: bool | None = None



# ---------------------------------------------------------------------------
# 两套实测标定电压 -> 电量百分比曲线（基于 21 台设备 29~44h 连续实测 + 43.8h 放空标定）
#   - 曲线 A（默认 20 台 WT901BLECL5.0 + 桌面机）：拔电满电 4.45V(±0.03V)，插电 4.82~4.87V，3.70V 拐点(15%)，3.30V=0%
#   - 曲线 B（WT901SDCL-BT50，目前仅影棚 imu6）：标准锂电 4.16V=100%，3.78V=50%，3.45V=15%，3.20V=0%
# ---------------------------------------------------------------------------
_SDCL_IMUS = {"imu6"}
_CURVE_BLE5 = [(4.45, 100), (4.26, 75), (4.05, 50), (3.86, 30), (3.70, 15), (3.55, 6), (3.30, 0)]
_CURVE_SDCL = [(4.16, 100), (4.05, 85), (3.92, 68), (3.78, 50), (3.62, 30), (3.45, 15), (3.32, 5), (3.20, 0)]


def volts_to_calibrated_pct(volts: float | None, imu_name: str = "") -> int | None:
    if volts is None:
        return None
    v = float(volts)
    curve = _CURVE_SDCL if (imu_name or "").strip().lower() in _SDCL_IMUS else _CURVE_BLE5
    if v >= curve[0][0]:
        return 100
    if v <= curve[-1][0]:
        return 0
    for i in range(len(curve) - 1):
        v_hi, p_hi = curve[i]
        v_lo, p_lo = curve[i + 1]
        if v >= v_lo:
            ratio = (v - v_lo) / max(v_hi - v_lo, 1e-6)
            return int(round(p_lo + ratio * (p_hi - p_lo)))
    return 0

@open_router.post("/heartbeat")
async def collector_heartbeat(body: HeartbeatIn, request: Request):
    ip = request.client.host if request.client else ""
    for _im in body.imus:
        if _im.battery_volts is not None:
            _im.battery_pct = volts_to_calibrated_pct(_im.battery_volts, _im.imu)
    res = await asyncio.to_thread(hub.process_heartbeat, body.model_dump(), client_ip=ip)
    if body.collector_id in ("yingpeng", "bolangwang1", "bolangwang2", "bolangwang3"):
        _now_yp = _time.time()
        _rows_to_log: list[tuple[Path, list]] = []
        _csv_p = _YP_CURVE_CSV if body.collector_id == "yingpeng" else (hub.HUB_DIR / "bolangwang_battery_curve.csv")
        for _im in body.imus:
            if _im.connected and _im.battery_volts is not None and (_now_yp - _YP_LAST_LOG_TS.get(f"{body.collector_id}:{_im.imu}", 0.0)) >= 290.0:
                _YP_LAST_LOG_TS[f"{body.collector_id}:{_im.imu}"] = _now_yp
                _rows_to_log.append((_csv_p, [
                    int(_now_yp),
                    _dt.fromtimestamp(_now_yp).strftime("%Y-%m-%d %H:%M:%S"),
                    _im.imu,
                    round(float(_im.battery_volts), 3),
                    _im.battery_pct,
                    round(float(_im.hz), 1),
                    1 if _im.connected else 0,
                ]))
        if _rows_to_log:
            def _write_curves(rows: list[tuple[Path, list]]) -> None:
                try:
                    for fp, row in rows:
                        fp.parent.mkdir(parents=True, exist_ok=True)
                        is_new = not fp.exists()
                        with open(fp, "a", newline="", encoding="utf-8") as _f:
                            _w = _csv.writer(_f)
                            if is_new:
                                _w.writerow(["ts", "iso_time", "imu", "volts", "pct", "hz", "connected"])
                            _w.writerow(row)
                except Exception:
                    pass
            await asyncio.to_thread(_write_curves, _rows_to_log)
    return ok(res)


_SNAP_MEM: dict[str, bytes] = {}
_LOCAL_SNAP_DIR = Path("/tmp/collector_snapshots")


@open_router.post("/snapshot/{collector_id}/{cam_label}")
async def upload_camera_snapshot(collector_id: str, cam_label: str, request: Request):
    if not _SAFE_RE.match(collector_id) or not _SAFE_RE.match(cam_label):
        raise HTTPException(status_code=400, detail="invalid id")
    raw = await request.body()
    if not raw or len(raw) > 512 * 1024:
        raise HTTPException(status_code=400, detail="invalid image size")
    key = f"{collector_id}__{cam_label}"
    _SNAP_MEM[key] = raw
    try:
        _LOCAL_SNAP_DIR.mkdir(parents=True, exist_ok=True)
        dst = _LOCAL_SNAP_DIR / f"{key}.jpg"
        tmp = dst.with_suffix(".tmp")
        tmp.write_bytes(raw)
        os.replace(tmp, dst)
    except Exception:
        pass
    return ok({"saved": True, "bytes": len(raw)})


@open_router.get("/snapshot/{collector_id}/{cam_label}")
async def get_camera_snapshot(collector_id: str, cam_label: str):
    if not _SAFE_RE.match(collector_id) or not _SAFE_RE.match(cam_label):
        raise HTTPException(status_code=400, detail="invalid id")
    key = f"{collector_id}__{cam_label}"
    raw = _SNAP_MEM.get(key)
    if raw is None:
        for d in (_LOCAL_SNAP_DIR, SNAP_DIR):
            f = d / f"{key}.jpg"
            try:
                if f.exists():
                    raw = f.read_bytes()
                    if raw:
                        _SNAP_MEM[key] = raw
                        break
            except Exception:
                continue
    if not raw:
        raise HTTPException(status_code=404, detail="no snapshot yet")
    return Response(content=raw, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


@router.get("/status")
async def collector_status(db: AsyncSession = Depends(get_db)):
    data = await asyncio.to_thread(hub.get_hub_status)
    # 自动按平台狗档案实时补全每个 IMU 对应的真实狗名与品种（直读 dogs 表，改名即刻生效）
    try:
        from app.services.dog_name_service import dog_index
        from app.services.skin_suite_service import _load_dog_profiles, canonical_dog_name

        idx = await dog_index(db)
        dog_map = idx.global_map
        profiles = await _load_dog_profiles(db)
        today_str = _date.today().isoformat()
        for c in data.get("collectors") or []:
            for im in c.get("imus") or []:
                imu_upper = str(im.get("imu") or "").strip().upper()
                if not imu_upper:
                    continue
                dname = canonical_dog_name(imu_upper, dog_map, date_str=today_str)
                if dname and dname != imu_upper:
                    im["dog_name"] = dname
                    prof = profiles.get(dname) or {}
                    im["dog_breed"] = prof.get("dog_breed", "")
    except Exception:
        pass
    return ok(data)


class HandoverIn(BaseModel):
    imu: str
    from_collector: str = ""
    to_collector: str = ""
    hold_sec: int = 120


@router.post("/handover")
async def collector_handover(body: HandoverIn):
    try:
        return ok(await asyncio.to_thread(hub.force_handover_imu, body.imu, body.from_collector, body.to_collector, body.hold_sec))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/pin")
async def collector_pin(body: PinIn):
    return ok(await asyncio.to_thread(hub.set_imu_pin, body.imu, body.collector_id))


class RestartIn(BaseModel):
    collector_id: str
    action: str = "restart"


class SyncActionIn(BaseModel):
    action: str
    collector_id: str = ""
    day_dir: str = ""


@router.post("/config")
async def collector_config(body: ConfigIn):
    return ok(await asyncio.to_thread(hub.set_roam_config, roam_enabled=body.roam_enabled, outdoor_min_rssi=body.outdoor_min_rssi, auto_sync_nas=body.auto_sync_nas))


@router.post("/restart", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def collector_restart(body: RestartIn, user: User = Depends(get_current_user)):
    try:
        res = await asyncio.to_thread(hub.request_collector_restart, body.collector_id, requested_by=user.username, action=body.action)
        return ok(res)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.get("/sync-status")
async def collector_sync_status():
    return ok(await asyncio.to_thread(hub.get_sync_status))


@router.post("/sync-action", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def collector_sync_action(body: SyncActionIn, user: User = Depends(get_current_user)):
    try:
        res = await asyncio.to_thread(hub.request_sync_action,
            action=body.action,
            collector_id=body.collector_id,
            day_dir=body.day_dir,
            requested_by=user.username,
        )
        return ok(res)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class ImuDiagnoseIn(BaseModel):
    collector_id: str
    imu_label: str


@router.post("/imu-diagnose")
async def collector_imu_diagnose(body: ImuDiagnoseIn):
    import asyncio, json, time, uuid

    cid = body.collector_id.strip()
    imu = body.imu_label.strip().lower()
    if not _SAFE_RE.match(cid) or not re.match(r"^imu\d+$", imu):
        raise HTTPException(status_code=400, detail="invalid collector_id or imu_label")
    req_id = f"diag_{int(time.time()*1000)}_{uuid.uuid4().hex[:6]}"
    req_dir = hub.HUB_DIR / "diag_req"
    res_dir = hub.HUB_DIR / "diag_res"
    req_dir.mkdir(parents=True, exist_ok=True)
    res_dir.mkdir(parents=True, exist_ok=True)
    req_path = req_dir / f"{req_id}.json"
    res_path = res_dir / f"{req_id}.json"
    req_path.write_text(json.dumps({"req_id": req_id, "collector_id": cid, "imu_label": imu}), encoding="utf-8")

    deadline = time.time() + 26.0
    while time.time() < deadline:
        if res_path.exists():
            try:
                data = json.loads(res_path.read_text(encoding="utf-8"))
                try:
                    res_path.unlink(missing_ok=True)
                except OSError:
                    pass
                return ok(data)
            except Exception:
                pass
        await asyncio.sleep(0.5)
    try:
        req_path.unlink(missing_ok=True)
    except OSError:
        pass
    raise HTTPException(status_code=504, detail="远程蓝牙诊断超时（超过 26 秒），请稍后重试")


# ── WitMotion 桌面实时流（Win 后台推流，刷新/切页不断连 + 1~2天电压衰减曲线记录） ──
import csv as _csv
import time as _time
from datetime import datetime as _dt

_WIT_LIVE_STATE: dict = {
    "device_name": "",
    "mac": "",
    "connected": False,
    "hz": 0.0,
    "battery_pct": None,
    "battery_volts": None,
    "battery_raw": None,
    "battery_ts": 0.0,
    "started_at": 0.0,
    "last_push": 0.0,
    "samples": [],  # recent ~250 samples: [ax, ay, az, gx, gy, gz]
}
_WIT_CURVE_CSV = hub.HUB_DIR / "wit_battery_curve.csv"
_WIT_LAST_LOG_TS = 0.0
_YP_CURVE_CSV = hub.HUB_DIR / "yingpeng_battery_curve.csv"
_YP_LAST_LOG_TS: dict[str, float] = {}


class WitDebugPushIn(BaseModel):
    device_name: str = ""
    mac: str = ""
    connected: bool = False
    hz: float = 0.0
    battery_pct: int | None = None
    battery_volts: float | None = None
    battery_raw: int | None = None
    started_at: float | None = None
    samples: list[list[float]] = Field(default_factory=list)


_WIT_STATE_FILE = Path("/tmp/wit_live_state.json")

def _load_wit_state() -> dict:
    try:
        if _WIT_STATE_FILE.exists():
            import json as _json
            return _json.loads(_WIT_STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        pass
    return dict(_WIT_LIVE_STATE)

def _save_wit_state(st: dict) -> None:
    try:
        import json as _json
        tmp = Path(f"/tmp/wit_live_state.{os.getpid()}.tmp")
        tmp.write_text(_json.dumps(st, ensure_ascii=False), encoding="utf-8")
        tmp.replace(_WIT_STATE_FILE)
    except Exception:
        pass

@open_router.post("/wit-debug/push")
async def wit_debug_push(body: WitDebugPushIn):
    global _WIT_LAST_LOG_TS
    now = _time.time()
    st = _load_wit_state()
    st["device_name"] = body.device_name or st.get("device_name", "")
    st["mac"] = body.mac or st.get("mac", "")
    st["connected"] = body.connected
    st["hz"] = round(float(body.hz), 2)
    st["last_push"] = now
    if body.started_at:
        st["started_at"] = body.started_at
    elif not st.get("started_at"):
        st["started_at"] = now
    if body.samples:
        st["samples"] = (list(st.get("samples") or []) + body.samples)[-300:]
    if body.battery_volts is not None:
        _cal_pct = volts_to_calibrated_pct(body.battery_volts, body.device_name or "")
        st["battery_pct"] = _cal_pct if _cal_pct is not None else body.battery_pct
        st["battery_volts"] = round(float(body.battery_volts), 3)
        st["battery_raw"] = body.battery_raw
        st["battery_ts"] = now
        # 每 60 秒落盘一行电压衰减曲线
        if now - _WIT_LAST_LOG_TS >= 55.0:
            _WIT_LAST_LOG_TS = now
            try:
                _WIT_CURVE_CSV.parent.mkdir(parents=True, exist_ok=True)
                is_new = not _WIT_CURVE_CSV.exists()
                with open(_WIT_CURVE_CSV, "a", newline="", encoding="utf-8") as f:
                    w = _csv.writer(f)
                    if is_new:
                        w.writerow(["ts", "iso_time", "device_name", "raw", "volts", "pct", "hz", "connected"])
                    w.writerow([
                        int(now),
                        _dt.fromtimestamp(now).strftime("%Y-%m-%d %H:%M:%S"),
                        body.device_name,
                        body.battery_raw if body.battery_raw is not None else "",
                        round(float(body.battery_volts), 3),
                        st["battery_pct"] if st["battery_pct"] is not None else "",
                        round(float(body.hz), 1),
                        1 if body.connected else 0,
                    ])
            except Exception:
                pass
    _save_wit_state(st)
    return ok({"server_ts": now, "enabled": bool(st.get("enabled", True))})


@open_router.get("/wit-debug/status")
async def wit_debug_status(since_hours: float = 48.0):
    now = _time.time()
    st = _load_wit_state()
    online = (now - float(st.get("last_push") or 0)) < 10.0
    curve = []
    if _WIT_CURVE_CSV.exists():
        cutoff = now - max(1.0, since_hours) * 3600.0
        try:
            with open(_WIT_CURVE_CSV, "r", encoding="utf-8") as f:
                rows = list(_csv.DictReader(f))
            filt = [r for r in rows if float(r.get("ts") or 0) >= cutoff]
            # 最多返回 360 个点，前端绘图零压力
            step = max(1, len(filt) // 360)
            for r in filt[::step]:
                curve.append({
                    "ts": int(float(r["ts"])),
                    "t": r["iso_time"][5:16],
                    "volts": float(r["volts"]),
                    "pct": int(float(r["pct"])) if r.get("pct") else None,
                    "raw": int(float(r["raw"])) if r.get("raw") else None,
                    "hz": float(r["hz"]) if r.get("hz") else 0.0,
                })
            if filt and (not curve or curve[-1]["ts"] != int(float(filt[-1]["ts"]))):
                r = filt[-1]
                curve.append({
                    "ts": int(float(r["ts"])),
                    "t": r["iso_time"][5:16],
                    "volts": float(r["volts"]),
                    "pct": int(float(r["pct"])) if r.get("pct") else None,
                    "raw": int(float(r["raw"])) if r.get("raw") else None,
                    "hz": float(r["hz"]) if r.get("hz") else 0.0,
                })
        except Exception:
            pass
    return ok({
        "online": online,
        "enabled": bool(st.get("enabled", True)),
        "device_name": st.get("device_name", ""),
        "mac": st.get("mac", ""),
        "connected": bool(online and st.get("connected")),
        "hz": st.get("hz", 0.0) if online else 0.0,
        "battery_pct": st.get("battery_pct"),
        "battery_volts": st.get("battery_volts"),
        "battery_raw": st.get("battery_raw"),
        "battery_ts": st.get("battery_ts", 0.0),
        "uptime_s": max(0, int(now - float(st.get("started_at") or now))) if (online and st.get("started_at")) else 0,
        "samples": (st.get("samples") or []) if online else [],
        "curve": curve,
        "curve_count": len(curve),
    })


class WitDebugCtrlIn(BaseModel):
    enabled: bool


@open_router.post("/wit-debug/control")
async def wit_debug_control(body: WitDebugCtrlIn):
    st = _load_wit_state()
    st["enabled"] = bool(body.enabled)
    if not body.enabled:
        st["connected"] = False
        st["hz"] = 0.0
    _save_wit_state(st)
    return ok({"enabled": bool(st["enabled"])})


@open_router.get("/wit-debug/csv")
async def wit_debug_csv():
    if not _WIT_CURVE_CSV.exists():
        raise HTTPException(status_code=404, detail="暂无电压记录数据")
    return FileResponse(str(_WIT_CURVE_CSV), filename="wit_battery_curve.csv", media_type="text/csv")


@router.get("/battery-history")
async def get_battery_history(hours: float = 24.0):
    """返回所有采集机 IMU 最近 N 小时的电量/电压曲线（供监控看板 Tooltip 绘迷你折线图及判断掉线原因）。"""
    now = _time.time()
    cutoff = now - max(1.0, min(168.0, hours)) * 3600.0
    out: dict[str, dict] = {}
    for csv_name in ("yingpeng_battery_curve.csv", "bolangwang_battery_curve.csv"):
        p = hub.HUB_DIR / csv_name
        if not p.exists():
            continue
        by_imu: dict[str, list[dict]] = {}
        try:
            with open(p, "r", encoding="utf-8") as f:
                for r in _csv.DictReader(f):
                    try:
                        if str(r.get("connected", "1")).strip() == "0":
                            continue
                        ts = int(float(r.get("ts") or 0))
                        if ts < cutoff:
                            continue
                        imu = str(r.get("imu") or "").strip()
                        v = float(r["volts"])
                        pct = int(float(r["pct"])) if r.get("pct") not in (None, "") else None
                        if imu:
                            by_imu.setdefault(imu, []).append({
                                "ts": ts,
                                "t": str(r.get("iso_time") or "")[5:16],
                                "v": round(v, 2),
                                "p": pct,
                            })
                    except Exception:
                        continue
        except Exception:
            continue
        for imu, pts in by_imu.items():
            if not pts:
                continue
            pts.sort(key=lambda x: x["ts"])
            # Downsample to <= 48 points for crisp mini sparkline
            step = max(1, len(pts) // 48)
            slim = pts[::step]
            if slim[-1]["ts"] != pts[-1]["ts"]:
                slim.append(pts[-1])
            v0, v1 = pts[0]["v"], pts[-1]["v"]
            dt_h = max(0.05, (pts[-1]["ts"] - pts[0]["ts"]) / 3600.0)
            dv = round(v1 - v0, 2)
            out[imu] = {
                "pts": slim,
                "first_t": pts[0]["t"],
                "last_t": pts[-1]["t"],
                "first_v": v0,
                "last_v": v1,
                "last_p": pts[-1]["p"],
                "min_v": min(x["v"] for x in pts),
                "max_v": max(x["v"] for x in pts),
                "dv": dv,
                "rate_vh": round(dv / dt_h, 3),
                "n": len(pts),
            }
    return ok({"hours": hours, "imus": out})

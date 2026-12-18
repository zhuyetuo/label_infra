"""采集机实时心跳与多机蓝牙智能漫游调度中心（支持 api / api_b 跨容器共享状态）。

核心规则：
1. 屋里保护（防抢充电座）：室内采集机（indoor）连着且帧率健康（>=30Hz）或静止在充电座（still_sec>=120s）时，
   户外采集机（outdoor）绝不抢连接；
2. 弱信号/掉帧主动松手（防隔墙死拽）：当前持有者连续 >=15s 帧率 <30Hz 且另一台在线采集机扫到较强信号
   （RSSI >= -76 dBm）时，调度器下发 release_imus 让弱端松手、强端秒接管；
3. 防乒乓冷却：每次切换后锁定 30 秒，避免狗在门口反复横跳；
4. 断网安全兜底：采集机超过 25s 无心跳自动标为离线并释放归属权；采集端若连不上本服务，自动退回本地独立模式。
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

HUB_DIR = Path(os.environ.get("NAS_ROOT", "/home/toky/ai_data")) / ".collector_hub"
STATE_FILE = HUB_DIR / "state.json"
LOCK_FILE = HUB_DIR / "state.lock"

COLLECTOR_TTL_S = 25.0       # 超过 25s 无心跳视为离线
LOW_HZ_THRESHOLD = 30.0      # 低于 30Hz 视为信号变差/掉帧
LOW_HZ_HOLD_S = 15.0         # 连续掉帧 15s 才触发漫游切换
SWITCH_COOLDOWN_S = 30.0     # 切换后 30s 内不反切（防乒乓）
OUTDOOR_MIN_RSSI = -74       # 户外抢占/接管所需最小 RSSI（防抢屋里充电座）
STRONG_RSSI = -76            # 另一台扫到 >= -76 dBm 认为狗已靠近该区域
MAX_EVENTS = 60


def _default_state() -> dict[str, Any]:
    return {
        "roam_enabled": True,
        "auto_sync_nas": False,
        "outdoor_min_rssi": OUTDOOR_MIN_RSSI,
        "strong_rssi": STRONG_RSSI,
        "low_hz_threshold": LOW_HZ_THRESHOLD,
        "low_hz_hold_s": LOW_HZ_HOLD_S,
        "switch_cooldown_s": SWITCH_COOLDOWN_S,
        "collectors": {},   # collector_id -> {collector_id, hostname, site, role, ip, last_seen, cameras, imus}
        "owners": {},       # imu -> {owner, reason, updated_at, locked_until, pin}
        "low_hz_since": {}, # "collector_id::imu" -> float ts
        "events": [],       # [{ts, imu, from_id, to_id, reason}]
    }


_MEM_LOCK = threading.RLock()
_MEM_STATE: dict[str, Any] | None = None
_FLUSH_PENDING = False
_LAST_FLUSH_TS = 0.0


def _flush_state_worker() -> None:
    global _FLUSH_PENDING, _LAST_FLUSH_TS
    try:
        while True:
            time.sleep(0.5)
            with _MEM_LOCK:
                if not _FLUSH_PENDING or _MEM_STATE is None:
                    return
                if time.time() - _LAST_FLUSH_TS < 2.5:
                    continue
                payload = json.dumps(_MEM_STATE, ensure_ascii=False)
                _FLUSH_PENDING = False
                _LAST_FLUSH_TS = time.time()
            try:
                HUB_DIR.mkdir(parents=True, exist_ok=True)
                tmp = STATE_FILE.with_suffix(".tmp")
                tmp.write_text(payload, encoding="utf-8")
                os.replace(tmp, STATE_FILE)
            except Exception:
                pass
    finally:
        with _MEM_LOCK:
            if not _FLUSH_PENDING:
                pass


_FLUSH_THREAD: threading.Thread | None = None


def _schedule_flush() -> None:
    global _FLUSH_PENDING, _FLUSH_THREAD
    _FLUSH_PENDING = True
    if _FLUSH_THREAD is None or not _FLUSH_THREAD.is_alive():
        _FLUSH_THREAD = threading.Thread(target=_flush_state_worker, daemon=True)
        _FLUSH_THREAD.start()


@contextmanager
def _locked_state():
    global _MEM_STATE
    with _MEM_LOCK:
        if _MEM_STATE is None:
            st = _default_state()
            try:
                if STATE_FILE.exists():
                    raw = json.loads(STATE_FILE.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        st.update(raw)
            except Exception:
                pass
            _MEM_STATE = st
        yield _MEM_STATE
        _schedule_flush()


def _norm_imu(imu: str) -> str:
    s = str(imu or "").strip().lower()
    if s.isdigit():
        return f"imu{s}"
    return s


def _infer_role(collector_id: str, role: str | None) -> str:
    if role in ("indoor", "outdoor"):
        return role
    cid = str(collector_id or "").lower()
    if "3" in cid and ("bolangwang" in cid or "狗场" in cid or "outdoor" in cid):
        return "outdoor"
    if "outdoor" in cid or "户外" in cid:
        return "outdoor"
    return "indoor"


def _arbitrate(state: dict[str, Any], now: float) -> None:
    collectors: dict[str, dict] = state["collectors"]
    owners: dict[str, dict] = state["owners"]
    low_hz_since: dict[str, float] = state["low_hz_since"]
    events: list[dict] = state["events"]
    outdoor_min_rssi = float(state.get("outdoor_min_rssi", OUTDOOR_MIN_RSSI))
    strong_rssi = float(state.get("strong_rssi", STRONG_RSSI))
    low_hz_thr = float(state.get("low_hz_threshold", LOW_HZ_THRESHOLD))
    low_hz_hold = float(state.get("low_hz_hold_s", LOW_HZ_HOLD_S))
    cooldown_s = float(state.get("switch_cooldown_s", SWITCH_COOLDOWN_S))

    # Active collectors within TTL
    online_ids = {
        cid for cid, c in collectors.items()
        if (now - float(c.get("last_seen") or 0.0)) <= COLLECTOR_TTL_S
    }

    # Gather per-IMU reports from online collectors
    imu_reports: dict[str, dict[str, dict]] = {}
    for cid in online_ids:
        c = collectors[cid]
        for item in c.get("imus") or []:
            imu = _norm_imu(item.get("imu", ""))
            if not imu:
                continue
            imu_reports.setdefault(imu, {})[cid] = {
                "collector_id": cid,
                "role": c.get("role", "indoor"),
                "connected": bool(item.get("connected")),
                "hz": float(item.get("hz") or 0.0),
                "rssi": item.get("rssi"),
                "still_sec": float(item.get("still_sec") or 0.0),
                "dog_name": str(item.get("dog_name") or ""),
                "mac": str(item.get("mac") or ""),
            }
            # Track sustained low Hz while connected
            k = f"{cid}::{imu}"
            if item.get("connected") and float(item.get("hz") or 0.0) < LOW_HZ_THRESHOLD:
                low_hz_since.setdefault(k, now)
            else:
                low_hz_since.pop(k, None)

    def _record_switch(imu: str, old_owner: str | None, new_owner: str, reason: str) -> None:
        if old_owner != new_owner:
            events.insert(0, {
                "ts": round(now, 1),
                "imu": imu,
                "from_id": old_owner or "",
                "to_id": new_owner,
                "reason": reason,
            })
            del events[MAX_EVENTS:]

    for imu, reps in imu_reports.items():
        cur = owners.get(imu) or {}
        pin = cur.get("pin") or ""
        cur_owner = cur.get("owner") or ""
        locked_until = float(cur.get("locked_until") or 0.0)

        # 1. Manual pin override (if pinned collector is online)
        if pin and pin in reps:
            if cur_owner != pin:
                _record_switch(imu, cur_owner, pin, "人工指定归属")
            owners[imu] = {
                "owner": pin,
                "reason": "人工指定归属",
                "updated_at": round(now, 1),
                "locked_until": 0.0,
                "pin": pin,
            }
            continue

        # 1b. Manual temporary handover lock (protect target owner even while it is still connecting!)
        manual_until = float(cur.get("manual_until") or 0.0)
        if cur_owner and cur_owner in reps and now < manual_until:
            continue

        # 2. Only 1 online collector manages this IMU
        if len(reps) == 1:
            only_id = next(iter(reps.keys()))
            restarting = state.get("restarting_until") or {}
            if cur_owner and cur_owner != only_id and now < float(restarting.get(cur_owner) or 0.0):
                owners[imu]["reason"] = f"{cur_owner} 重启中，保持归属"
                continue
            if cur_owner != only_id:
                _record_switch(imu, cur_owner, only_id, "唯一在线采集机")
            owners[imu] = {
                "owner": only_id,
                "reason": "唯一在线采集机",
                "updated_at": round(now, 1),
                "locked_until": locked_until,
                "pin": pin,
            }
            continue

        # 3. Multiple online collectors (e.g. indoor bolangwang1 + outdoor bolangwang3)
        # If current owner went offline or no longer reports this IMU, clear it
        if cur_owner and cur_owner not in reps:
            cur_owner = ""

        # Identify indoor & outdoor candidates
        indoor_ids = [cid for cid, r in reps.items() if r["role"] == "indoor"]
        outdoor_ids = [cid for cid, r in reps.items() if r["role"] == "outdoor"]

        # Helper to score candidate when choosing fresh owner
        def _rssi_val(r: dict) -> float:
            v = r.get("rssi")
            return float(v) if isinstance(v, (int, float)) else -120.0

        # If we already have an owner, check if it should KEEP ownership
        if cur_owner:
            own_r = reps[cur_owner]
            # Rule A: Indoor healthy or sitting still (charging) -> ALWAYS protect indoor!
            if own_r["role"] == "indoor" and own_r["connected"] and (
                own_r["hz"] >= LOW_HZ_THRESHOLD or own_r["still_sec"] >= 120.0
            ):
                owners[imu]["reason"] = "屋里信号稳定" if own_r["hz"] >= LOW_HZ_THRESHOLD else "屋里静止/充电中"
                continue

            # Rule B: Cooldown lock active -> don't ping-pong!
            # 刚切给新采集机时，给它至少 20 秒完成 BLE 握手建连，避免两台电脑 0.5 秒一次互相抢走导致永远连不上
            if now < locked_until:
                if own_r["connected"]:
                    continue
                if (now - float(cur.get("updated_at") or 0.0)) < min(20.0, cooldown_s):
                    # 除非另一台已经连上且帧率正常，否则等当前归属方完成建连
                    already_healthy = any(
                        cid != cur_owner and r["connected"] and r["hz"] >= low_hz_thr
                        for cid, r in reps.items()
                    )
                    if not already_healthy:
                        continue

            # Rule C: Current owner connected & healthy (outdoor)
            if own_r["role"] == "outdoor" and own_r["connected"] and own_r["hz"] >= low_hz_thr:
                # 若户外当初只是因为屋里电脑重启/离线临时接管（唯一在线采集机），屋里恢复在线后立刻归还屋里！
                if cur.get("reason") == "唯一在线采集机" and indoor_ids:
                    nxt = indoor_ids[0]
                    _record_switch(imu, cur_owner, nxt, "屋里采集机恢复在线，交回屋里")
                    owners[imu] = {
                        "owner": nxt,
                        "reason": "屋里采集机恢复在线，交回屋里",
                        "updated_at": round(now, 1),
                        "locked_until": now + cooldown_s,
                        "pin": pin,
                    }
                    continue
                # If collar has been completely still on outdoor for >= 5 min and an indoor PC sees it strongly, hand back
                if own_r["still_sec"] >= 300.0:
                    strong_in = [cid for cid in indoor_ids if _rssi_val(reps[cid]) >= strong_rssi]
                    if strong_in:
                        nxt = max(strong_in, key=lambda c: _rssi_val(reps[c]))
                        _record_switch(imu, cur_owner, nxt, "户外持续静止，交回屋里")
                        owners[imu] = {
                            "owner": nxt,
                            "reason": "户外持续静止，交回屋里",
                            "updated_at": round(now, 1),
                            "locked_until": now + cooldown_s,
                            "pin": pin,
                        }
                        continue
                owners[imu]["reason"] = "户外信号稳定"
                continue

            # Rule D: Current owner is degraded (low Hz for >= 15s) or disconnected -> check challengers
            restarting = state.get("restarting_until") or {}
            if now < float(restarting.get(cur_owner) or 0.0):
                owners[imu]["reason"] = f"{cur_owner} 重启恢复中，保持归属"
                continue
            low_dur = (now - low_hz_since[f"{cur_owner}::{imu}"]) if f"{cur_owner}::{imu}" in low_hz_since else 0.0
            is_degraded = (not own_r["connected"]) or (low_dur >= low_hz_hold)
            if is_degraded:
                own_rv = _rssi_val(own_r)
                challengers = []
                for cid, r in reps.items():
                    if cid == cur_owner:
                        continue
                    rv = _rssi_val(r)
                    # 两边都没连上时，挑战者信号必须明显优于当前归属（至少强 6dBm，或者当前归属已扫不到信号）才切，防止弱信号反向抢走
                    if not own_r["connected"] and not r["connected"]:
                        if own_rv > -110.0 and rv < own_rv + 6.0:
                            continue
                    # Outdoor challenger needs strong RSSI (>= outdoor_min_rssi) or already connected cleanly
                    if r["role"] == "outdoor":
                        if (r["connected"] and r["hz"] >= low_hz_thr) or rv >= outdoor_min_rssi:
                            challengers.append((cid, rv + (20.0 if r["connected"] else 0.0)))
                    else:
                        if (r["connected"] and r["hz"] >= low_hz_thr) or rv >= strong_rssi:
                            challengers.append((cid, rv + (20.0 if r["connected"] else 0.0)))
                if challengers:
                    challengers.sort(key=lambda x: x[1], reverse=True)
                    best_cid = challengers[0][0]
                    why = (
                        f"{cur_owner} 断联，切至 {best_cid} (RSSI {int(_rssi_val(reps[best_cid]))}dBm)"
                        if not own_r["connected"]
                        else f"{cur_owner} 持续掉帧 ({own_r['hz']:.0f}Hz)，切至 {best_cid}"
                    )
                    _record_switch(imu, cur_owner, best_cid, why)
                    owners[imu] = {
                        "owner": best_cid,
                        "reason": why,
                        "updated_at": round(now, 1),
                        "locked_until": now + cooldown_s,
                        "pin": pin,
                    }
                    continue
            continue

        # No current owner -> pick initial owner (prefer already connected healthy, then indoor default)
        conn_ok = [cid for cid, r in reps.items() if r["connected"] and r["hz"] >= low_hz_thr]
        if conn_ok:
            # Prefer indoor if both claim connected
            chosen = next((c for c in conn_ok if reps[c]["role"] == "indoor"), conn_ok[0])
            reason = "已稳定连接"
        else:
            # Prefer outdoor only if outdoor has strong RSSI and indoor doesn't see it
            strong_out = [cid for cid in outdoor_ids if _rssi_val(reps[cid]) >= outdoor_min_rssi]
            strong_in = [cid for cid in indoor_ids if _rssi_val(reps[cid]) >= strong_rssi]
            if strong_in:
                chosen = max(strong_in, key=lambda c: _rssi_val(reps[c]))
                reason = "屋里信号强，默认归属屋里"
            elif strong_out and not indoor_ids:
                chosen = max(strong_out, key=lambda c: _rssi_val(reps[c]))
                reason = "户外信号强"
            elif strong_out and all(_rssi_val(reps[c]) < -82 for c in indoor_ids):
                chosen = max(strong_out, key=lambda c: _rssi_val(reps[c]))
                reason = "狗在户外（户外信号强、屋里无信号）"
            elif indoor_ids:
                chosen = indoor_ids[0]
                reason = "默认归属屋里单间"
            else:
                chosen = max(reps.keys(), key=lambda c: _rssi_val(reps[c]))
                reason = "信号最强"

        _record_switch(imu, None, chosen, reason)
        owners[imu] = {
            "owner": chosen,
            "reason": reason,
            "updated_at": round(now, 1),
            "locked_until": now + 10.0,
            "pin": pin,
        }


def process_heartbeat(payload: dict[str, Any], client_ip: str = "") -> dict[str, Any]:
    now = time.time()
    cid = str(payload.get("collector_id") or payload.get("site") or payload.get("hostname") or "unknown").strip()
    role = _infer_role(cid, payload.get("role"))
    imus_in = payload.get("imus") or []
    cameras_in = payload.get("cameras") or []

    with _locked_state() as state:
        state["collectors"][cid] = {
            "collector_id": cid,
            "hostname": str(payload.get("hostname") or ""),
            "site": str(payload.get("site") or cid),
            "role": role,
            "ip": client_ip,
            "last_seen": round(now, 1),
            "cameras": cameras_in,
            "imus": imus_in,
        }
        _arbitrate(state, now)

        roam_enabled = bool(state.get("roam_enabled", True))
        owners = state["owners"]
        allow_imus: list[str] = []
        release_imus: list[str] = []
        my_owners: dict[str, dict] = {}

        for item in imus_in:
            imu = _norm_imu(item.get("imu", ""))
            if not imu:
                continue
            ov = owners.get(imu) or {}
            owner_id = ov.get("owner") or cid
            my_owners[imu] = {"owner": owner_id, "reason": ov.get("reason", "")}
            if (not roam_enabled) or (owner_id == cid):
                allow_imus.append(imu)
            else:
                release_imus.append(imu)

        return {
            "server_ts": round(now, 1),
            "collector_id": cid,
            "role": role,
            "roam_enabled": roam_enabled,
            "allow_imus": allow_imus,
            "release_imus": release_imus,
            "owners": my_owners,
        }


RESTART_REQ_DIR = HUB_DIR / "restart_req"
SYNC_REQ_DIR = HUB_DIR / "sync_req"
SYNC_STATUS_FILE = HUB_DIR / "sync_status.json"
SYNC_JOBS_FILE = HUB_DIR / "sync_jobs.json"
ALLOWED_RESTART_IDS = {"bolangwang1", "bolangwang2", "bolangwang3", "yingpeng"}
ALLOWED_SYNC_ACTIONS = {"scan", "cleanup", "copy", "cleanup_and_copy", "delete_synced", "stop_copy"}


_SYNC_CACHE: dict[str, Any] | None = None
_SYNC_CACHE_TS = 0.0
_SYNC_REFRESHING = False


def _read_sync_files_sync() -> dict[str, Any]:
    status_data: dict[str, Any] = {"scanned_at": 0, "errors": {}, "rows": []}
    jobs_data: dict[str, Any] = {"updated_at": 0, "jobs": []}
    try:
        if SYNC_STATUS_FILE.exists():
            d = json.loads(SYNC_STATUS_FILE.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                status_data = d
    except Exception:
        pass
    try:
        if SYNC_JOBS_FILE.exists():
            d = json.loads(SYNC_JOBS_FILE.read_text(encoding="utf-8"))
            if isinstance(d, dict):
                jobs_data = d
    except Exception:
        pass
    return {
        "scanned_at": status_data.get("scanned_at", 0),
        "errors": status_data.get("errors") or {},
        "disks": status_data.get("disks") or {},
        "hourly_health": status_data.get("hourly_health"),
        "rows": status_data.get("rows") or [],
        "jobs": jobs_data.get("jobs") or [],
    }


def _bg_refresh_sync_cache() -> None:
    global _SYNC_CACHE, _SYNC_CACHE_TS, _SYNC_REFRESHING
    try:
        data = _read_sync_files_sync()
        _SYNC_CACHE = data
        _SYNC_CACHE_TS = time.time()
    finally:
        _SYNC_REFRESHING = False


def get_sync_status() -> dict[str, Any]:
    global _SYNC_CACHE, _SYNC_CACHE_TS, _SYNC_REFRESHING
    now = time.time()
    if _SYNC_CACHE is None:
        # 首次冷启动最多读一次；之后永不阻塞事件循环
        _SYNC_CACHE = _read_sync_files_sync()
        _SYNC_CACHE_TS = now
        return _SYNC_CACHE
    if now - _SYNC_CACHE_TS >= 2.0 and not _SYNC_REFRESHING:
        _SYNC_REFRESHING = True
        threading.Thread(target=_bg_refresh_sync_cache, daemon=True).start()
    return _SYNC_CACHE


def request_sync_action(
    action: str,
    collector_id: str = "",
    day_dir: str = "",
    requested_by: str = "",
) -> dict[str, Any]:
    act = str(action or "").strip().lower()
    if act not in ALLOWED_SYNC_ACTIONS:
        raise ValueError(f"不支持的同步操作: {act}")
    cid = str(collector_id or "").strip()
    dd = str(day_dir or "").strip()
    if act != "scan":
        if cid not in ALLOWED_RESTART_IDS:
            raise ValueError(f"不支持的采集机: {cid}")
        if not dd or "/" in dd or "\\" in dd or ".." in dd:
            raise ValueError(f"非法的日期目录: {dd}")

    now = time.time()
    SYNC_REQ_DIR.mkdir(parents=True, exist_ok=True)
    req_id = f"{int(now * 1000)}_{act}_{cid or 'all'}_{dd or 'all'}.json"
    req_path = SYNC_REQ_DIR / req_id
    payload = {
        "action": act,
        "collector_id": cid,
        "day_dir": dd,
        "requested_at": round(now, 1),
        "requested_by": requested_by,
    }
    tmp = req_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, req_path)
    return payload


RESTART_PICKUP_TIMEOUT_S = 20.0   # 执行器多久没取走指令算异常
RESTART_HB_WAIT_S = 90.0          # 重启执行完后最多等多久心跳
TUNNEL_STATUS_FILE = HUB_DIR / "tunnel_status.json"


def _read_restart_state(cid: str, now: float, last_seen: float = 0.0) -> dict[str, Any] | None:
    """读最近一次启动/关闭指令，并结合心跳推导出用户能看懂的结果。

    status: pending / running / waiting(已执行等心跳) / done / error / no_heartbeat(已执行但没心跳)
    """
    p = RESTART_REQ_DIR / f"{cid}.json"
    if not p.exists():
        return None
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None
    status = str(d.get("status") or "")
    act = str(d.get("action") or "restart")
    msg = str(d.get("message") or "")
    req = float(d.get("requested_at") or 0.0)
    fin = float(d.get("finished_at") or 0.0)
    ts = fin or float(d.get("started_at") or 0.0) or req
    keep_s = 120.0
    if status == "pending" and now - req > RESTART_PICKUP_TIMEOUT_S:
        status = "error"
        msg = "指令 20 秒内没有被执行：服务器上的重启执行器可能没在运行，请联系管理员（不要重复点）"
        keep_s = 600.0
    elif status == "done" and act == "restart" and fin:
        if last_seen > fin:
            msg = "已重新启动，心跳已恢复"
            keep_s = RESTART_HB_WAIT_S + 30.0
        elif now - fin <= RESTART_HB_WAIT_S:
            status = "waiting"
            msg = f"指令已执行，等待电脑上报心跳（最多 {int(RESTART_HB_WAIT_S)} 秒）..."
        else:
            status = "no_heartbeat"
            msg = (
                "指令已执行，但电脑一直没上报心跳：录制程序可能没起来（常见是摄像头/蓝牙/USB 掉了）。"
                "重复点也没用，请到现场看一下那台电脑屏幕，必要时重启电脑"
            )
            keep_s = 900.0
    elif status == "error":
        keep_s = 600.0
    if now - ts > keep_s:
        return None
    return {
        "status": status,
        "action": act,
        "message": msg,
        "requested_at": d.get("requested_at"),
        "finished_at": d.get("finished_at"),
    }


def _read_tunnel_status() -> dict[str, Any]:
    try:
        d = json.loads(TUNNEL_STATUS_FILE.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def request_collector_restart(collector_id: str, requested_by: str = "", action: str = "restart") -> dict[str, Any]:
    cid = str(collector_id or "").strip()
    if cid not in ALLOWED_RESTART_IDS:
        raise ValueError(f"不支持控制的采集机: {cid}")
    act = str(action or "restart").strip().lower()
    if act not in ("restart", "stop"):
        raise ValueError(f"不支持的操作: {act}")
    now = time.time()
    RESTART_REQ_DIR.mkdir(parents=True, exist_ok=True)
    req_path = RESTART_REQ_DIR / f"{cid}.json"
    # 上一个指令还在执行/等心跳时不再重复下发，避免反复点把执行中的指令覆盖掉
    try:
        prev = json.loads(req_path.read_text(encoding="utf-8")) if req_path.exists() else {}
    except Exception:
        prev = {}
    prev_status = str(prev.get("status") or "")
    prev_req = float(prev.get("requested_at") or 0.0)
    prev_fin = float(prev.get("finished_at") or 0.0)
    if prev_status in ("pending", "running") and now - prev_req < 90.0:
        raise ValueError("上一个指令还在执行中，请看卡片上的进度，不用重复点")
    if (
        prev_status == "done" and act == "restart" and prev.get("action", "restart") == "restart"
        and prev_fin and now - prev_fin < RESTART_HB_WAIT_S
    ):
        raise ValueError("刚执行过启动，正在等电脑上报心跳，请稍等 1~2 分钟再看")
    payload = {
        "collector_id": cid,
        "action": act,
        "status": "pending",
        "requested_at": round(now, 1),
        "requested_by": requested_by,
        "message": "已下发关闭指令，等待执行..." if act == "stop" else "已下发重启指令，等待执行...",
    }
    tmp = req_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, req_path)

    # 重启时给屋内采集机 60s 保护期防止户外抢占；关闭时立刻清除保护期
    with _locked_state() as state:
        restarting = state.setdefault("restarting_until", {})
        if act == "restart":
            restarting[cid] = round(now + 60.0, 1)
        else:
            restarting.pop(cid, None)

    return payload


def get_hub_status() -> dict[str, Any]:
    now = time.time()
    with _locked_state() as state:
        _arbitrate(state, now)
        tunnels = _read_tunnel_status()
        collectors_out = []
        for cid, c in sorted(state["collectors"].items()):
            last_seen = float(c.get("last_seen") or 0.0)
            age = round(max(0.0, now - last_seen), 1)
            tn = tunnels.get(cid) if isinstance(tunnels.get(cid), dict) else None
            if tn and now - float(tn.get("checked_at") or 0.0) > 300.0:
                tn = None  # 巡检太久没更新就不显示，避免误导
            collectors_out.append({
                **c,
                "online": age <= COLLECTOR_TTL_S,
                "age_sec": age,
                "restart_state": _read_restart_state(cid, now, last_seen),
                "tunnel": tn,
            })
        return {
            "server_ts": round(now, 1),
            "roam_enabled": bool(state.get("roam_enabled", True)),
            "auto_sync_nas": bool(state.get("auto_sync_nas", False)),
            "thresholds": {
                "outdoor_min_rssi": int(state.get("outdoor_min_rssi", OUTDOOR_MIN_RSSI)),
                "strong_rssi": int(state.get("strong_rssi", STRONG_RSSI)),
                "low_hz_threshold": float(state.get("low_hz_threshold", LOW_HZ_THRESHOLD)),
                "low_hz_hold_s": float(state.get("low_hz_hold_s", LOW_HZ_HOLD_S)),
                "switch_cooldown_s": float(state.get("switch_cooldown_s", SWITCH_COOLDOWN_S)),
            },
            "collectors": collectors_out,
            "owners": state["owners"],
            "events": state["events"][:40],
        }


def force_handover_imu(imu: str, from_collector: str = "", to_collector: str = "", hold_sec: int = 120) -> dict[str, Any]:
    """手动强制让某台电脑立即断开该项圈，并切给目标电脑（保留自动漫游，仅给 hold_sec 秒防抢回冷却）。"""
    now = time.time()
    key = _norm_imu(imu)
    with _locked_state() as state:
        collectors = state.get("collectors") or {}
        # 如果未指定目标电脑，自动选该项圈所属的室内机（imu9-14 -> bolangwang1, imu15-20 -> bolangwang2）
        target = str(to_collector or "").strip()
        if not target:
            m = re.match(r"^imu(\d+)$", key)
            num = int(m.group(1)) if m else 0
            if 9 <= num <= 14 and "bolangwang1" in collectors:
                target = "bolangwang1"
            elif 15 <= num <= 20 and "bolangwang2" in collectors:
                target = "bolangwang2"
            else:
                for cid, c in collectors.items():
                    if cid != from_collector and _infer_role(cid, c.get("role")) == "indoor":
                        target = cid
                        break
        if not target:
            raise ValueError("未找到可切换的目标采集电脑")

        prev_owner = str((state["owners"].get(key) or {}).get("owner") or from_collector)
        state["owners"][key] = {
            "owner": target,
            "reason": f"手动断开 {prev_owner or '原机'} 并切回 {target}（{hold_sec}s 保护期内防抢回）",
            "updated_at": round(now, 1),
            "locked_until": round(now + max(30, hold_sec), 1),
            "manual_until": round(now + max(30, hold_sec), 1),
            "pin": "",
        }
        state["events"].append({
            "ts": round(now, 1),
            "imu": key,
            "from_id": prev_owner,
            "to_id": target,
            "reason": f"人工手动断开并切换（{hold_sec}s 保护）",
        })
        if len(state["events"]) > MAX_EVENTS:
            state["events"] = state["events"][-MAX_EVENTS:]
        return {"imu": key, "from_id": prev_owner, "to_id": target, "hold_sec": hold_sec}


def set_imu_pin(imu: str, collector_id: str | None) -> dict[str, Any]:
    now = time.time()
    key = _norm_imu(imu)
    pin = "" if (not collector_id or collector_id == "auto") else str(collector_id).strip()
    with _locked_state() as state:
        cur = state["owners"].get(key) or {"owner": "", "reason": "", "updated_at": round(now, 1), "locked_until": 0.0}
        cur["pin"] = pin
        if not pin:
            cur["locked_until"] = 0.0
        state["owners"][key] = cur
        _arbitrate(state, now)
        return {"imu": key, "pin": pin, "owner": state["owners"].get(key)}


def set_roam_config(
    roam_enabled: bool | None = None,
    outdoor_min_rssi: int | None = None,
    auto_sync_nas: bool | None = None,
) -> dict[str, Any]:
    with _locked_state() as state:
        if roam_enabled is not None:
            state["roam_enabled"] = bool(roam_enabled)
        if outdoor_min_rssi is not None:
            state["outdoor_min_rssi"] = max(-95, min(-45, int(outdoor_min_rssi)))
        if auto_sync_nas is not None:
            state["auto_sync_nas"] = bool(auto_sync_nas)
        return {
            "roam_enabled": bool(state.get("roam_enabled", True)),
            "auto_sync_nas": bool(state.get("auto_sync_nas", False)),
            "outdoor_min_rssi": int(state.get("outdoor_min_rssi", OUTDOOR_MIN_RSSI)),
        }

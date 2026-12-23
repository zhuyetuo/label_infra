"""系统监控：网页上看服务器资源、数据库、依赖服务和日志，出问题（比如页面一片 timeout）
不用 ssh 上去 tail。只给管理员。

资源读的是 /proc：容器里 /proc/loadavg、/proc/stat、/proc/meminfo 反映的就是宿主机
（docker 不隔离这几个），磁盘按挂进来的目录（NAS 数据根、日志目录）各算一份。
"""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import time
from collections import deque

import httpx
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.deps import require_role
from app.db.session import get_db
from app.models.user import UserRole
from app.schemas.envelope import ok

router = APIRouter(
    prefix="/system", tags=["system"],
    dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))],
)




def _admin_by_token(credentials: HTTPAuthorizationCredentials | None = Depends(HTTPBearer(auto_error=False))) -> None:
    """系统状态这一个接口只看 token 里的角色，不查数据库。

    平时所有接口都要先按 token 去库里取当前用户。数据库卡死 / 连接池被占满时，这一步就卡住——
    连「系统监控」页都打不开，偏偏那时候最需要看。token 是签过名的，里面的角色改不了；
    代价只是：刚被降级的人在 token 过期前（几十分钟）还能看这一页的数字，不能改任何东西"""
    from app.core.security import decode_token
    try:
        payload = decode_token(credentials.credentials) if credentials else None
    except Exception:  # noqa: BLE001
        payload = None
    if not payload or payload.get("type") != "access":
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "未登录")
    if payload.get("role") not in ("admin", "super_admin", "viewer"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "权限不足")


# 单独一个 router：不挂上面那个要查库的角色校验
status_router = APIRouter(prefix="/system", tags=["system"], dependencies=[Depends(_admin_by_token)])

LOG_FILES = ("api.log", "access.log", "scheduler.log")
_svc_cache: tuple[float, list[dict]] | None = None


def _read(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


def _cpu_times() -> tuple[int, int, int] | None:
    """(总 jiffies, 空闲 jiffies, iowait jiffies)"""
    line = _read("/proc/stat").split("\n", 1)[0]
    parts = line.split()
    if not parts or parts[0] != "cpu":
        return None
    vals = [int(x) for x in parts[1:]]
    iowait = vals[4] if len(vals) > 4 else 0
    idle = vals[3] + iowait
    return sum(vals), idle, iowait


def _procs_blocked() -> int | None:
    """/proc/stat 里的 procs_blocked：当前卡在等磁盘/NAS I/O 的进程数（D 状态）"""
    for line in _read("/proc/stat").splitlines():
        if line.startswith("procs_blocked "):
            try:
                return int(line.split()[1])
            except (IndexError, ValueError):
                return None
    return None


def _nas_probe_sync(path: str) -> tuple[bool, int | None, str | None]:
    """测一下 NAS 根目录 stat 响应耗时（放在线程池执行，绝不堵事件循环）"""
    if not path:
        return False, None, "未配置"
    t0 = time.perf_counter()
    try:
        os.stat(path)
        return True, round((time.perf_counter() - t0) * 1000), None
    except OSError as e:
        return False, None, str(e)[:120]


def _meminfo() -> dict[str, int]:
    out: dict[str, int] = {}
    for line in _read("/proc/meminfo").splitlines():
        m = re.match(r"(\w+):\s+(\d+)", line)
        if m:
            out[m.group(1)] = int(m.group(2)) * 1024
    return out


def _disk(path: str) -> dict | None:
    try:
        u = shutil.disk_usage(path)
    except OSError:
        return None
    return {"path": path, "total": u.total, "used": u.used, "free": u.free}


async def _probe(url: str) -> dict:
    """依赖服务通不通、多快。随便打个 GET，只看连不连得上，不管状态码"""
    if not url:
        return {"url": "", "ok": None, "ms": None, "error": "没配置"}
    t0 = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=3) as c:
            r = await c.get(url.rstrip("/") + "/docs")
        return {"url": url, "ok": r.status_code < 500, "ms": round((time.perf_counter() - t0) * 1000), "error": None}
    except Exception as e:  # noqa: BLE001 —— 连不上就是连不上，原样报给人看
        return {"url": url, "ok": False, "ms": None, "error": f"{type(e).__name__}: {e}"[:200]}


async def _gpu() -> dict:
    """GPU 在视觉服务那台机器上（后端容器里没卡），问它的 /api/v1/gpu：
    gpus = nvidia-smi 每张卡的利用率 / 显存 / 温度；models = 视觉服务里每个模型常驻占了多少显存"""
    url = settings.vision_service_url
    if not url:
        return {"error": "没配置视觉服务"}
    try:
        async with httpx.AsyncClient(timeout=3) as c:
            r = await c.get(url.rstrip("/") + "/api/v1/gpu")
        if r.status_code != 200:
            return {"error": f"视觉服务返回 {r.status_code}"}
        d = r.json()
    except Exception as e:  # noqa: BLE001
        return {"error": f"{type(e).__name__}: {e}"[:200]}
    return {"gpus": d.get("gpus") or [], "models": d.get("models") or {},
            "torch_reserved_mib": d.get("torch_reserved_mib"), "cached_idle_mib": d.get("cached_idle_mib"),
            "why": d.get("why")}


@status_router.get("/status")
async def get_status():
    # CPU 占用：隔 0.3 秒采两次 /proc/stat
    a = _cpu_times()
    await asyncio.sleep(0.3)
    b = _cpu_times()
    cpu_pct = None
    iowait_pct = None
    if a and b and b[0] > a[0]:
        total_d = b[0] - a[0]
        cpu_pct = round(100 * (1 - (b[1] - a[1]) / total_d), 1)
        iowait_pct = round(100 * (b[2] - a[2]) / total_d, 1)
    load = _read("/proc/loadavg").split()[:3]
    mem = _meminfo()
    up = _read("/proc/uptime").split()
    blocked_n = _procs_blocked()

    # 磁盘容量 + NAS 元数据响应耗时：全部丢到线程池并加超时，避免 NAS 堵塞时拖死监控接口本身
    def _collect_disks() -> list[dict]:
        out, seen_dev, seen_cap = [], set(), set()
        for p in (settings.nas_root, "/", settings.log_dir):
            try:
                dev = os.stat(p).st_dev
            except OSError:
                continue
            if dev in seen_dev:
                continue
            d = _disk(p)
            if not d:
                continue
            # Docker 里 overlayfs(/) 和 bind mount(logs) 的 st_dev 不同，
            # 但底层其实是同一块物理盘，按 (总容量, 可用GB) 去重，只留一个 NAS + 一个服务器盘
            cap_key = (d["total"], d["free"] // (1024 ** 3))
            if cap_key in seen_cap:
                continue
            seen_dev.add(dev)
            seen_cap.add(cap_key)
            out.append(d)
        return out

    try:
        nas_ok, nas_ms, nas_err = await asyncio.wait_for(
            asyncio.to_thread(_nas_probe_sync, settings.nas_root), timeout=2.5
        )
    except asyncio.TimeoutError:
        nas_ok, nas_ms, nas_err = False, 2500, "NAS stat 超过 2.5s 未响应"

    try:
        disks = await asyncio.wait_for(asyncio.to_thread(_collect_disks), timeout=2.5)
    except asyncio.TimeoutError:
        disks = []

    # 后端进程自己占多少内存
    rss = None
    m = re.search(r"VmRSS:\s+(\d+) kB", _read("/proc/self/status"))
    if m:
        rss = int(m.group(1)) * 1024

    # 数据库：连一下多快、连接数、正在跑 / 等锁的查询、连接池（页面卡住时多半是它）。
    # 带超时：库卡死了这一页照样能打开，并且直接说「数据库 3 秒没回应」
    from app.core import perf
    dbinfo = await perf.db_snapshot(3.0)
    perf._hit_rate(dbinfo)
    dbinfo["history"] = perf.db_history()
    web = perf.web_summary()
    # 卡在哪：后端现在手上还没返回的请求（超过 1 秒的），按等了多久排
    web["inflight"] = perf.inflight_list(1.0)
    web["inflight_total"] = len(perf.INFLIGHT)
    # 后端整个被堵住过的记录：堵了多久、当时在处理哪些请求、卡在哪一行（看门狗线程记的）
    web["blocked"] = list(perf.BLOCKED)[-10:][::-1]

    # 依赖服务 1 分钟探一次就够：页面 5 秒刷一次，每次都探的话 httpx 往日志里每 5 秒打两行
    global _svc_cache
    if _svc_cache is None or time.monotonic() - _svc_cache[0] > 60:
        _svc_cache = (time.monotonic(), await asyncio.gather(
            _probe(settings.algo_service_url),
            _probe(settings.vision_service_url),
        ))
    services = _svc_cache[1]
    gpu = await _gpu()
    return ok({
        "cpu": {"percent": cpu_pct, "count": os.cpu_count(), "load": [float(x) for x in load] if load else None},
        "mem": {"total": mem.get("MemTotal"), "available": mem.get("MemAvailable"),
                "swap_total": mem.get("SwapTotal"), "swap_free": mem.get("SwapFree")},
        "disks": disks,
        "io": {
            "iowait_pct": iowait_pct,
            "procs_blocked": blocked_n,
            "nas_ok": nas_ok,
            "nas_stat_ms": nas_ms,
            "nas_error": nas_err,
        },
        "uptime_sec": float(up[0]) if up else None,
        "api_rss": rss,
        "db": dbinfo,
        "web": web,
        "gpu": gpu,
        "services": [{"name": "algo_service（训练 / 推理）", **services[0]},
                     {"name": "vision_service（SAM）", **services[1]}],
    })


def _tail(path: str, n: int) -> list[str]:
    """读文件最后 n 行，从末尾往前按块读，大文件也快"""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            block, data = 64 * 1024, b""
            while size > 0 and data.count(b"\n") <= n:
                step = min(block, size)
                size -= step
                f.seek(size)
                data = f.read(step) + data
    except OSError:
        return []
    return data.decode("utf-8", errors="replace").splitlines()[-n:]


@router.get("/logs")
async def get_logs(file: str = "api.log", lines: int = 500, q: str | None = None, level: str | None = None,
                   date: str | None = None):
    """看日志最后 N 行。q = 关键字（不分大小写）；level = ERROR / WARNING（含更严重的）；
    date = YYYY-MM-DD 看那天切出去的旧文件（不给就是今天这份）"""
    if file not in LOG_FILES:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, f"只能看 {' / '.join(LOG_FILES)}")
    name = file if not date else f"{file}.{date}"
    if date and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "date 要是 YYYY-MM-DD")
    path = os.path.join(settings.log_dir, name)
    n = max(1, min(lines, 5000))
    # 有筛选时多读一些再筛，不然最后 500 行里可能一条都没有
    raw = _tail(path, n if not (q or level) else n * 20)
    levels = {"ERROR": ("ERROR", "CRITICAL"), "WARNING": ("WARNING", "ERROR", "CRITICAL")}.get((level or "").upper())
    out: deque[str] = deque(maxlen=n)
    keep_tb = False   # 异常堆栈的后续行（没有时间戳开头）跟着上一条走
    for line in raw:
        head = re.match(r"\d{4}-\d{2}-\d{2} [\d:,]+ (\w+) ", line)
        if head:
            ok_ = (not levels or head.group(1) in levels) and (not q or q.lower() in line.lower())
            keep_tb = ok_
            if ok_:
                out.append(line)
        elif keep_tb or not (q or level):
            out.append(line)
    files = sorted(f for f in os.listdir(settings.log_dir) if f.startswith(file)) if os.path.isdir(settings.log_dir) else []
    dates = sorted({f[len(file) + 1:] for f in files if f != file}, reverse=True)
    return ok({"file": name, "exists": os.path.exists(path), "lines": list(out), "dates": dates})


@router.post("/db/kill/{query_id}", dependencies=[Depends(require_role(UserRole.super_admin))])
async def kill_query(query_id: int, db: AsyncSession = Depends(get_db)):
    """终止一条卡住的查询（KILL QUERY：只停这条语句，连接留着）。只给超级管理员。
    典型用法：一条长查询 / 长事务锁着表，后面所有页面都在排队——停掉它，后面的就都动了"""
    try:
        await db.execute(text(f"KILL QUERY {int(query_id)}"))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"停不掉：{type(e).__name__}: {e}"[:300]) from e
    return ok({"killed": query_id})

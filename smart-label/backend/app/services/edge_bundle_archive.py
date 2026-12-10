"""端侧编译包 / 源码包历史归档 & 全局端侧交付台账（持久化于 NAS 元数据目录）。"""
from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any

NAS_ROOT = os.getenv("NAS_ROOT", "/home/toky/ai_data")
ARCHIVE_ROOT = Path(NAS_ROOT) / "_smart_label_meta" / "edge_bundles"
LEDGER_PATH = Path(NAS_ROOT) / "_smart_label_meta" / "edge_deliveries.json"
TZ_CN = datetime.timezone(datetime.timedelta(hours=8))


def _vdir(version_id: int) -> Path:
    return ARCHIVE_ROOT / str(int(version_id))


def _idx_path(version_id: int) -> Path:
    return _vdir(version_id) / "index.json"


def _load_index(version_id: int) -> list[dict[str, Any]]:
    p = _idx_path(version_id)
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _save_index(version_id: int, items: list[dict[str, Any]]) -> None:
    d = _vdir(version_id)
    d.mkdir(parents=True, exist_ok=True)
    tmp = _idx_path(version_id).with_suffix(".json.tmp")
    tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, _idx_path(version_id))


def _default_deliveries() -> list[dict[str, Any]]:
    return [
        {
            "id": "dlv-20261204-v82",
            "delivered_at": "2026-12-04 23:12",
            "version_id": 82,
            "algo_job_id": 82,
            "model_type": "cnn",
            "kind": "lib",
            "filename": "edge_cnn_train82_v82_lib_20261204_2312.zip",
            "size_bytes": 592885,
            "status": "delivered",
            "recipient": "刘工（嵌入式）",
            "summary": "【现役最新】4.9KB 1D-CNN + 1s 步长（算力砍半）+ 30s 兜底唤醒 + 开放 pb_set_runtime 自由调长 FIFO（2s~30s+ 不误判断档），24.05Hz 实测 197 段准确率 90.9% / 逐秒 94.3%",
            "has_archive": True,
        },
        {
            "id": "dlv-20261203-v82",
            "delivered_at": "2026-12-03 12:22",
            "version_id": 82,
            "algo_job_id": 82,
            "model_type": "cnn",
            "kind": "lib",
            "filename": "train82_bin_kd_v2b_lib_O3_1s.zip",
            "size_bytes": 592009,
            "status": "superseded",
            "recipient": "刘工（嵌入式）",
            "summary": "基于 #79 校准未佩戴/静止门限（notworn_g=0.00048g, still_g=0.007g），-O3 编译；因调度库写死 1s 定时唤醒已被 12.04 灵活版替代",
            "has_archive": False,
        },
        {
            "id": "dlv-20261129-v79",
            "delivered_at": "2026-11-29 23:58",
            "version_id": 79,
            "algo_job_id": 79,
            "model_type": "cnn",
            "kind": "lib",
            "filename": "train79_bin_kd_lib_O3_1s.zip",
            "size_bytes": 582777,
            "status": "baseline",
            "recipient": "内部候选",
            "summary": "【4.8KB 超轻量里程碑】25Hz 3 轴二分类专精蒸馏 CNN（101K MACs），反超 50.9KB #75，是 #82 的基础模型",
            "has_archive": False,
        },
        {
            "id": "dlv-20261129-v78",
            "delivered_at": "2026-11-29 20:44",
            "version_id": 78,
            "algo_job_id": 78,
            "model_type": "xgb",
            "kind": "lib",
            "filename": "",
            "size_bytes": 0,
            "status": "baseline",
            "recipient": "ML 对照基准",
            "summary": "【XGBoost 端侧对照基准】25Hz 3 轴 4 类，200 树 / 88.1KB，79 维特征，11-27 测试集窗口 F1 90.3%；后续若切 XGB 路线直接基于此版迭代",
            "has_archive": False,
        },
        {
            "id": "dlv-20261129-v77",
            "delivered_at": "2026-11-29 20:44",
            "version_id": 77,
            "algo_job_id": 77,
            "model_type": "rf",
            "kind": "lib",
            "filename": "",
            "size_bytes": 0,
            "status": "baseline",
            "recipient": "ML 对照基准",
            "summary": "【RF 随机森林最新对照基准】25Hz 3 轴 4 类随机森林，后续若回头改进 RF 路线可直接参考此版与 #20(train16)",
            "has_archive": False,
        },
        {
            "id": "dlv-20261129-v74",
            "delivered_at": "2026-11-29 15:54",
            "version_id": 74,
            "algo_job_id": 74,
            "model_type": "cnn",
            "kind": "lib",
            "filename": "",
            "size_bytes": 0,
            "status": "delivered",
            "recipient": "刘工（嵌入式）",
            "summary": "【首版 1D-CNN 交付】28Hz 3 轴 4 类（51.5KB / 1.67M MACs），GR5515 评估 Flash 58.6KB / RAM 12.1KB，11-27 测试集窗口 F1 91.6% / 准确率 92.4%",
            "has_archive": False,
        },
        {
            "id": "dlv-20261102-v22",
            "delivered_at": "2026-11-02 15:29",
            "version_id": 22,
            "algo_job_id": 18,
            "model_type": "rf",
            "kind": "lib",
            "filename": "",
            "size_bytes": 0,
            "status": "delivered",
            "recipient": "刘工（嵌入式）",
            "summary": "【RF 调度联调版】适配 31.25Hz 与 RTC 校时调度库，打通蓝牙上报三轴 IMU 与推理结果联调",
            "has_archive": False,
        },
        {
            "id": "dlv-20261030-v20",
            "delivered_at": "2026-10-30 15:15",
            "version_id": 20,
            "algo_job_id": 16,
            "model_type": "rf",
            "kind": "lib",
            "filename": "",
            "size_bytes": 0,
            "status": "delivered",
            "recipient": "刘工（嵌入式）",
            "summary": "【首版 RF 端侧交付】3 轴方向无关随机森林 + Keil ARMCC5 保密编译包 + 调度库首版，板上自检 17/17、静置 784/784 & 动态 62/62 逐窗对齐",
            "has_archive": False,
        },
    ]


def _load_ledger() -> list[dict[str, Any]]:
    if LEDGER_PATH.exists():
        try:
            data = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
            if isinstance(data, list) and data:
                return data
        except Exception:
            pass
    items = _default_deliveries()
    _save_ledger(items)
    return items


def _save_ledger(items: list[dict[str, Any]]) -> None:
    LEDGER_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = LEDGER_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, LEDGER_PATH)


def list_deliveries() -> list[dict[str, Any]]:
    items = _load_ledger()
    for it in items:
        vid = it.get("version_id")
        fn = it.get("filename")
        it["has_archive"] = bool(vid and fn and (_vdir(int(vid)) / os.path.basename(fn)).exists())
    return items


def add_delivery(rec: dict[str, Any]) -> dict[str, Any]:
    items = _load_ledger()
    now = datetime.datetime.now(TZ_CN)
    item = {
        "id": rec.get("id") or f"dlv-{int(time.time() * 1000)}",
        "delivered_at": rec.get("delivered_at") or now.strftime("%Y-%m-%d %H:%M"),
        "version_id": int(rec["version_id"]),
        "algo_job_id": int(rec.get("algo_job_id") or rec["version_id"]),
        "model_type": str(rec.get("model_type") or "cnn").lower(),
        "kind": str(rec.get("kind") or "lib"),
        "filename": str(rec.get("filename") or ""),
        "size_bytes": int(rec.get("size_bytes") or 0),
        "status": str(rec.get("status") or "archived"),
        "recipient": str(rec.get("recipient") or "待标记"),
        "summary": str(rec.get("summary") or ""),
    }
    items.insert(0, item)
    _save_ledger(items)
    return item


def update_delivery(delivery_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
    items = _load_ledger()
    found = None
    for it in items:
        if it.get("id") == delivery_id:
            for k in ("status", "recipient", "summary", "delivered_at", "filename"):
                if k in patch and patch[k] is not None:
                    it[k] = str(patch[k]).strip()
            found = it
            break
    if found is not None:
        _save_ledger(items)
    return found


def delete_delivery(delivery_id: str) -> bool:
    items = _load_ledger()
    nxt = [it for it in items if it.get("id") != delivery_id]
    if len(nxt) == len(items):
        return False
    _save_ledger(nxt)
    return True


def make_timestamped_filename(model_type: str, algo_job_id: int | None, version_id: int, kind: str) -> str:
    now = datetime.datetime.now(TZ_CN)
    stamp = now.strftime("%Y%m%d_%H%M")
    mtype = re.sub(r"[^a-zA-Z0-9_-]", "", model_type or "rf") or "rf"
    suffix = "_lib" if kind == "lib" else ""
    base = f"edge_{mtype}_train{algo_job_id or version_id}_v{version_id}{suffix}_{stamp}"
    d = _vdir(version_id)
    cand = f"{base}.zip"
    if (d / cand).exists():
        cand = f"{base}_{now.strftime('%S')}.zip"
    return cand


def archive_bundle(
    version_id: int,
    filename: str,
    data: bytes,
    kind: str,
    post_params: dict[str, Any] | None = None,
    note: str = "",
    model_type: str = "",
    algo_job_id: int | None = None,
    record_ledger: bool = True,
) -> dict[str, Any]:
    safe_name = os.path.basename(filename)
    d = _vdir(version_id)
    d.mkdir(parents=True, exist_ok=True)
    fpath = d / safe_name
    tmp = fpath.with_suffix(".zip.tmp")
    tmp.write_bytes(data)
    os.replace(tmp, fpath)

    now = datetime.datetime.now(TZ_CN)
    rec = {
        "filename": safe_name,
        "kind": kind,
        "size_bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest()[:12],
        "created_at": now.strftime("%Y-%m-%d %H:%M:%S"),
        "post_params": {k: v for k, v in (post_params or {}).items() if v is not None},
        "note": note,
    }
    items = [x for x in _load_index(version_id) if x.get("filename") != safe_name]
    items.insert(0, rec)
    _save_index(version_id, items)

    if record_ledger:
        ledger = _load_ledger()
        if not any(x.get("filename") == safe_name and x.get("version_id") == version_id for x in ledger):
            ledger.insert(0, {
                "id": f"dlv-{int(time.time() * 1000)}",
                "delivered_at": now.strftime("%Y-%m-%d %H:%M"),
                "version_id": int(version_id),
                "algo_job_id": int(algo_job_id or version_id),
                "model_type": (model_type or "cnn").lower(),
                "kind": kind,
                "filename": safe_name,
                "size_bytes": len(data),
                "status": "archived",
                "recipient": "待标记",
                "summary": note or ("Web 端导出编译库" if kind == "lib" else "Web 端导出源码包"),
            })
            _save_ledger(ledger)
    return rec


def list_bundles(version_id: int) -> list[dict[str, Any]]:
    d = _vdir(version_id)
    items = _load_index(version_id)
    out = []
    for it in items:
        fn = it.get("filename")
        if fn and (d / os.path.basename(fn)).exists():
            out.append(it)
    return out


def read_bundle(version_id: int, filename: str) -> bytes | None:
    safe_name = os.path.basename(filename)
    p = _vdir(version_id) / safe_name
    if not p.exists() or not p.is_file():
        return None
    return p.read_bytes()


def update_note(version_id: int, filename: str, note: str) -> dict[str, Any] | None:
    safe_name = os.path.basename(filename)
    items = _load_index(version_id)
    found = None
    for it in items:
        if it.get("filename") == safe_name:
            it["note"] = note.strip()
            found = it
            break
    if found is not None:
        _save_index(version_id, items)
    return found

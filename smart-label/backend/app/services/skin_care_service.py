"""宠物皮肤护理 / 治疗干预记录服务：
记录洗澡、药浴、驱虫、用药/注射、送医等事件（支持按整个场地批量记录或按单只/多只狗记录），
用于在皮肤病热力日历与单狗抓挠趋势曲线上叠加标注，自动对比干预前后几天的抓挠变化。
"""
from __future__ import annotations

import json
import os
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SUITE_DIR = Path(os.environ.get("NAS_ROOT", "/home/toky/ai_data")) / ".skin_suite"
CARE_FILE = SUITE_DIR / "care_events.json"

DEFAULT_SEED_EVENTS: list[dict[str, Any]] = [
    {
        "id": "care_seed_1203_medbath",
        "date": "2026-12-03",
        "category": "med_bath",
        "title": "统一药浴（双甲脒+碘伏+妇炎洁）",
        "scope_type": "site",
        "site": "佛山博朗旺",
        "dogs": [],
        "note": "广东朗博旺训犬学校统一药浴",
        "created_at": "2026-12-05 15:00:00",
    },
    {
        "id": "care_seed_1130_cepha",
        "date": "2026-11-30",
        "category": "medicine",
        "title": "统一注射头孢",
        "scope_type": "site",
        "site": "佛山博朗旺",
        "dogs": [],
        "note": "广东朗博旺训犬学校统一注射头孢",
        "created_at": "2026-12-05 15:00:00",
    },
    {
        "id": "care_seed_1129_deworm",
        "date": "2026-11-29",
        "category": "deworm",
        "title": "统一驱虫（滴剂）",
        "scope_type": "site",
        "site": "佛山博朗旺",
        "dogs": [],
        "note": "广东朗博旺训犬学校统一驱虫",
        "created_at": "2026-12-05 15:00:00",
    },
    {
        "id": "care_seed_1127_jiujiu_hosp",
        "date": "2026-11-27",
        "category": "hospital",
        "title": "送医住院治疗",
        "scope_type": "dog",
        "site": "",
        "dogs": ["久久"],
        "note": "11月27日送去医院治疗，已有好转",
        "created_at": "2026-12-05 15:00:00",
    },
    {
        "id": "care_seed_1123_bath",
        "date": "2026-11-23",
        "category": "bath",
        "title": "普通沐浴露洗澡（未吹毛、自然风干）",
        "scope_type": "site",
        "site": "佛山博朗旺",
        "dogs": [],
        "note": "11月23日左右普通宠物沐浴露洗澡，未吹毛自然风干；在此之前未用过药仅做过驱虫",
        "created_at": "2026-12-05 15:00:00",
    },
]


def _ensure_file() -> None:
    SUITE_DIR.mkdir(parents=True, exist_ok=True)
    if not CARE_FILE.exists():
        CARE_FILE.write_text(
            json.dumps(DEFAULT_SEED_EVENTS, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


def _read_events() -> list[dict[str, Any]]:
    _ensure_file()
    try:
        data = json.loads(CARE_FILE.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return data
    except Exception:
        pass
    return []


def _write_events(events: list[dict[str, Any]]) -> None:
    SUITE_DIR.mkdir(parents=True, exist_ok=True)
    CARE_FILE.write_text(json.dumps(events, ensure_ascii=False, indent=2), encoding="utf-8")


def list_care_events() -> list[dict[str, Any]]:
    events = _read_events()
    return sorted(events, key=lambda e: (str(e.get("date") or ""), str(e.get("created_at") or "")), reverse=True)


def create_care_event(
    *,
    event_date: str,
    category: str,
    title: str,
    scope_type: str = "site",
    site: str = "",
    dogs: list[str] | None = None,
    note: str = "",
) -> dict[str, Any]:
    event_date = (event_date or "").strip()
    title = (title or "").strip()
    if not event_date or not title:
        raise ValueError("请填写日期和护理/治疗内容")
    scope_type = "dog" if scope_type == "dog" else "site"
    dogs_clean = [d.strip() for d in (dogs or []) if d and d.strip()]
    site_clean = (site or "").strip()
    if scope_type == "site" and not site_clean:
        raise ValueError("按场地批量记录时请选择场地")
    if scope_type == "dog" and not dogs_clean:
        raise ValueError("按狗记录时请至少选择 1 只狗")

    item: dict[str, Any] = {
        "id": f"care_{datetime.now(timezone.utc).strftime('%m%d_%H%M%S')}_{uuid.uuid4().hex[:4]}",
        "date": event_date,
        "category": (category or "other").strip(),
        "title": title,
        "scope_type": scope_type,
        "site": site_clean if scope_type == "site" else "",
        "dogs": dogs_clean if scope_type == "dog" else [],
        "note": (note or "").strip(),
        "created_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
    }
    events = _read_events()
    events.insert(0, item)
    _write_events(events)
    return item


def delete_care_event(event_id: str) -> bool:
    events = _read_events()
    nxt = [e for e in events if e.get("id") != event_id]
    if len(nxt) == len(events):
        return False
    _write_events(nxt)
    return True

"""宠物健康档案（《宠物健康管理表》xlsx）导入：作为日常护理识别的真值记录 + 每只狗个性化护理周期。

- 解析不依赖 openpyxl：xlsx 本质是 zip+xml，这里直接读 sharedStrings / sheet1
- 日期列是 Excel 序列号（46354 = 2026-11-28）
- 频次列是中文（每天两次及以上 / 三天一次 / 每周一次 / 三月一次）→ 换算成「几天一次」
"""
from __future__ import annotations

import io
import json
import os
import re
import threading
import zipfile
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from app.core.config import settings

PROFILE_PATH = Path(settings.nas_root) / "_smart_label_meta" / "pet_health_profiles.json"
_LOCK = threading.Lock()
_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_REL_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
_TZ_CN = timezone(timedelta(hours=8))

CAT_BREED_HINTS = ("猫", "加菲", "狸花", "渐层", "布偶", "英短", "美短", "暹罗", "缅因", "折耳", "无毛")

# 频次列 → 护理类别
FREQ_COLS = {
    "耳道护理频次": "ear_clean",
    "眼部护理频次": "eye_care",
    "口腔护理频次": "teeth_brush",
    "肛门腺清理频次": "anal_gland",
    "毛发护理频次": "brush_coat",
}
# 记录日期列 → (台账类别名, [护理类别])
RECORD_COLS = {
    "洗澡记录": ("洗澡", ["bath"]),
    "体外驱虫": ("体外驱虫", ["topical_deworm"]),
    "体内驱虫": ("体内驱虫", ["oral_med"]),
    "内外同驱": ("内外同驱", ["topical_deworm", "oral_med"]),
}
# 下次日期列 → 对应记录列（两者相减得到个性化周期）
NEXT_COLS = {
    "下一次洗澡": "洗澡记录",
    "下一次外驱": "体外驱虫",
    "下一次内驱": "体内驱虫",
    "下一次内外驱": "内外同驱",
}
CONDITION_COLS = ("耳朵情况", "眼睛", "口腔", "肛门", "毛发", "皮肤", "四肢关节", "体况评分", "健康状态", "免疫情况", "绝育情况")

_CN_NUM = {"一": 1, "两": 2, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10, "半": 0.5}
_UNIT_DAYS = {"天": 1, "日": 1, "周": 7, "星期": 7, "月": 30, "年": 365}


def parse_freq_days(txt: str | None) -> float | None:
    """「每天两次及以上」→0.5，「三天一次」→3，「每周一次」→7，「三月一次」→90。"""
    s = (txt or "").strip()
    if not s:
        return None
    m = re.search(r"每(天|日|周|星期|月|年)([一两二三四五六七八九十\d]+)次", s)
    if m:
        n = _CN_NUM.get(m.group(2)) or (float(m.group(2)) if m.group(2).isdigit() else 1)
        return round(_UNIT_DAYS[m.group(1)] / max(1.0, float(n)), 2)
    m = re.search(r"([一两二三四五六七八九十半\d]+)个?(天|日|周|星期|月|年)一次", s)
    if m:
        n = _CN_NUM.get(m.group(1)) or (float(m.group(1)) if m.group(1).isdigit() else 1)
        return round(_UNIT_DAYS[m.group(2)] * float(n), 2)
    m = re.search(r"每(天|日|周|星期|月|年)", s)
    if m:
        return float(_UNIT_DAYS[m.group(1)])
    return None


def _excel_date(v: Any) -> str | None:
    if v is None or v == "":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        s = str(v).strip()
        m = re.match(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", s)
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}" if m else None
    if f < 20000 or f > 80000:
        return None
    return (date(1899, 12, 30) + timedelta(days=int(f))).isoformat()


def _read_xlsx_rows(data: bytes) -> list[dict[str, str]]:
    z = zipfile.ZipFile(io.BytesIO(data))
    ss: list[str] = []
    if "xl/sharedStrings.xml" in z.namelist():
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(f"{_NS}si"):
            ss.append("".join(t.text or "" for t in si.iter(f"{_NS}t")))
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    rmap = {r.get("Id"): r.get("Target") for r in rels}
    first = wb.find(f"{_NS}sheets")[0]
    tgt = rmap[first.get(f"{_REL_NS}id")].lstrip("/")
    if not tgt.startswith("xl/"):
        tgt = "xl/" + tgt
    root = ET.fromstring(z.read(tgt))
    table: list[dict[str, str]] = []
    for row in root.iter(f"{_NS}row"):
        cells: dict[str, str] = {}
        for c in row.findall(f"{_NS}c"):
            v = c.find(f"{_NS}v")
            t = c.get("t")
            if t == "s" and v is not None:
                s = ss[int(v.text)]
            elif t == "inlineStr":
                s = "".join(x.text or "" for x in c.iter(f"{_NS}t"))
            else:
                s = v.text if v is not None else ""
            cells[re.sub(r"\d", "", c.get("r") or "")] = (s or "").strip()
        if any(cells.values()):
            table.append(cells)
    if not table:
        return []
    header = table[0]
    out = []
    for r in table[1:]:
        out.append({header[col]: val for col, val in r.items() if col in header and header[col]})
    return out


def build_profiles(rows: list[dict[str, str]]) -> list[dict[str, Any]]:
    profiles = []
    for r in rows:
        name = (r.get("宠物姓名") or "").strip()
        if not name:
            continue
        breed = (r.get("品种") or "").strip()
        species = "cat" if any(h in breed for h in CAT_BREED_HINTS) else "dog"
        cycles: dict[str, float] = {}
        freq_text: dict[str, str] = {}
        for col, cat in FREQ_COLS.items():
            d = parse_freq_days(r.get(col))
            if d is not None:
                cycles[cat] = d
                freq_text[cat] = r.get(col) or ""
        records: list[dict[str, Any]] = []
        rec_dates: dict[str, str] = {}
        for col, (cname, cats) in RECORD_COLS.items():
            dt = _excel_date(r.get(col))
            if dt:
                rec_dates[col] = dt
                records.append({"date": dt, "category": cname, "cats": cats, "source_col": col})
        next_due: dict[str, str] = {}
        for ncol, rcol in NEXT_COLS.items():
            nd = _excel_date(r.get(ncol))
            if not nd:
                continue
            for cat in RECORD_COLS[rcol][1]:
                next_due[cat] = nd
            if rcol in rec_dates:
                gap = (date.fromisoformat(nd) - date.fromisoformat(rec_dates[rcol])).days
                if gap > 0:
                    for cat in RECORD_COLS[rcol][1]:
                        cycles[cat] = float(gap)
                        freq_text[cat] = f"{rec_dates[rcol][5:]}→{nd[5:]} 共{gap}天"
        profiles.append({
            "name": name,
            "species": species,
            "breed": breed,
            "sex": r.get("性别") or "",
            "age": r.get("年龄") or "",
            "weight": r.get("体重") or "",
            "cycles": cycles,
            "freq_text": freq_text,
            "records": sorted(records, key=lambda x: x["date"]),
            "next_due": next_due,
            "conditions": {k: r.get(k) for k in CONDITION_COLS if r.get(k)},
        })
    return profiles


def import_profiles_xlsx(data: bytes, filename: str = "") -> dict[str, Any]:
    profiles = build_profiles(_read_xlsx_rows(data))
    payload = {
        "imported_at": datetime.now(_TZ_CN).strftime("%Y-%m-%d %H:%M:%S"),
        "source": filename,
        "profiles": profiles,
    }
    with _LOCK:
        PROFILE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = PROFILE_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(tmp, PROFILE_PATH)
    return payload


def load_profiles_sync() -> dict[str, Any]:
    with _LOCK:
        if not PROFILE_PATH.is_file():
            return {"imported_at": None, "source": "", "profiles": []}
        try:
            d = json.loads(PROFILE_PATH.read_text(encoding="utf-8"))
            if isinstance(d, dict) and isinstance(d.get("profiles"), list):
                return d
        except Exception:
            pass
        return {"imported_at": None, "source": "", "profiles": []}

"""
狗档案。样本扫描时按文件名里的 dog 编号自动建档（见 sample_import_service.py），
这里再补一套手动管理：新建/改名字品种备注/删除，以及在样本页手动把一个样本
关联到某只狗（采集端还没在文件名里带 dog 编号之前，只能靠这个手动关联）。
"""

import asyncio
import os
import re

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile, status
from pydantic import BaseModel
from sqlalchemy import BigInteger, cast, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from datetime import date

from app.core.deps import get_current_user, require_feature, require_role
from app.db.session import get_db
from app.models.dog import Dog
from app.models.dog_care import DogCareEntry, DogCareEvent
from app.models.dog_measurement import DogMeasurement
from app.models.sample import Sample
from app.models.user import User, UserRole
from app.schemas.dog import DogCreate, DogOut, DogUpdate, MeasurementIn, MeasurementOut
from app.schemas.envelope import ok
from app.services import dog_photo_service as dog_photos
from app.services.range_stream import stream_file

# 管理员，或单独开了「狗档案」的账号（见 app/core/permissions.py）。只读接口挂在这层；
# 改东西的接口再要求 dogs_edit，删狗只给管理员
router = APIRouter(prefix="/dogs", tags=["dogs"], dependencies=[Depends(require_feature("dogs_view"))])
# 图片流不能挂在需要 Bearer 的路由上：<img src> 带不了请求头，靠 URL 里的签名 token
stream_router = APIRouter(prefix="/dogs", tags=["dogs"])

_CONTENT_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
                  ".webp": "image/webp", ".bmp": "image/bmp",
                  # 视频要报对类型，浏览器才肯用 <video> 播而不是当附件下载
                  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm"}


def age_text(birth: date | None, today: date | None = None) -> str | None:
    """
    出生日期 → 「2岁3个月」。年龄不存数字存生日，就是为了它能自己长——
    存「3岁」的话第二年就错了，而且没人会记得回来改。
    """
    if birth is None:
        return None
    today = today or date.today()
    if birth > today:
        return None
    months = (today.year - birth.year) * 12 + (today.month - birth.month)
    if today.day < birth.day:
        months -= 1
    months = max(0, months)
    y, m = divmod(months, 12)
    if y and m:
        return f"{y}岁{m}个月"
    if y:
        return f"{y}岁"
    return f"{m}个月" if m else "不足1个月"



_VET_GRADE_RANK = {"S0": 0, "S1": 1, "S2": 2}


def _folder_site_name(folder: str) -> str | None:
    if "博朗旺" in folder:
        return "佛山博朗旺狗场"
    if "雷诺" in folder or "雷喏" in folder:
        return "深圳雷诺狗场"
    if "影棚" in folder or "公司" in folder:
        return "公司影棚"
    return None


def _folder_date_str(folder: str) -> str | None:
    m = re.search(r"(20\d{2})[-_]?(\d{2})[-_]?(\d{2})", folder)
    if not m:
        return None
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"


async def _latest_vet_skin_map(db: AsyncSession, dogs: list[Dog]) -> dict[int, dict]:
    """从 skin_photo_ratings 取每只狗最新一次兽医/看图皮肤评级（同日多人不一致取最重档）。"""
    if not dogs:
        return {}
    from app.models.skin_photo_rating import SkinPhotoRating

    rows = (
        await db.execute(
            select(
                SkinPhotoRating.folder,
                SkinPhotoRating.dog_folder,
                SkinPhotoRating.grade,
                User.display_name,
                User.username,
            )
            .join(User, User.id == SkinPhotoRating.user_id)
            .where(SkinPhotoRating.album == "skin", SkinPhotoRating.grade.in_(("S0", "S1", "S2")))
        )
    ).all()

    by_pair: dict[tuple[str, str], dict] = {}
    for folder, dfolder, grade, dn, un in rows:
        rater = dn or un or ""
        k = (folder, dfolder)
        cur = by_pair.get(k)
        if cur is None:
            by_pair[k] = {"grade": grade, "raters": [rater] if rater else []}
        else:
            if _VET_GRADE_RANK[grade] > _VET_GRADE_RANK[cur["grade"]]:
                cur["grade"] = grade
            if rater and rater not in cur["raters"]:
                cur["raters"].append(rater)

    out: dict[int, dict] = {}
    for d in dogs:
        tokens: list[str] = []
        if d.name:
            nm = d.name.strip()
            tokens.append(nm)
            if nm.endswith("1") and len(nm) > 1:
                tokens.append(nm[:-1])
        for a in (d.aliases or "").replace("，", ",").split(","):
            a = a.strip()
            if a and not a.endswith("号笼"):
                tokens.append(a)
        tokens = [t.lower() for t in tokens if t]
        if not tokens:
            continue

        best: dict | None = None
        for (folder, dfolder), info in by_pair.items():
            fsite = _folder_site_name(folder)
            if fsite and d.site and fsite != d.site:
                continue
            if not fsite and d.site != "公司影棚":
                continue
            fdate = _folder_date_str(folder)
            if not fdate:
                continue
            dfl = dfolder.lower()
            if any(t in dfl for t in tokens):
                if best is None or fdate > best["date"]:
                    best = {
                        "grade": info["grade"],
                        "date": fdate,
                        "raters": info["raters"],
                    }
        if best:
            out[d.id] = best
    return out


async def _decorate(db: AsyncSession, dogs: list[Dog]) -> list[dict]:
    """给每只狗补上算出来的年龄和最新一次的体重/颈围。

    体重是按次记录的（会变），列表里显示最新那条 + 量的日期；一只狗的记录
    一次查完，不要每行一次查询。
    """
    out: list[dict] = []
    latest: dict[int, DogMeasurement] = {}
    counts: dict[int, int] = {}
    if dogs:
        rows = (
            await db.execute(
                select(DogMeasurement)
                .where(DogMeasurement.dog_id.in_([d.id for d in dogs]))
                .order_by(DogMeasurement.measured_on.asc(), DogMeasurement.id.asc())
            )
        ).scalars().all()
        for r in rows:
            counts[r.dog_id] = counts.get(r.dog_id, 0) + 1
            latest[r.dog_id] = r  # 按日期升序遍历，最后留下的就是最新那条
    # NAS 上数一遍照片：走线程池，别让 listdir 卡住事件循环
    n_photos = await asyncio.to_thread(dog_photos.count_photos, [d.dog_code for d in dogs]) if dogs else {}
    vet_skin = await _latest_vet_skin_map(db, dogs)
    for d in dogs:
        item = DogOut.model_validate(d).model_dump()
        m = latest.get(d.id)
        vs = vet_skin.get(d.id)
        item.update(
            age_text=age_text(d.birth_date),
            latest_weight_kg=m.weight_kg if m else None,
            latest_neck_cm=m.neck_cm if m else None,
            latest_measured_on=m.measured_on if m else None,
            n_measurements=counts.get(d.id, 0),
            n_photos=n_photos.get(d.dog_code, 0),
            vet_skin_level=vs["grade"] if vs else None,
            vet_skin_date=vs["date"] if vs else None,
            vet_skin_raters=vs["raters"] if vs else [],
        )
        out.append(item)
    return out



# ---------- 日常护理 / 治疗记录专项 ----------


class CareEventCreate(BaseModel):
    site: str
    event_date: date | None = None
    date_label: str | None = None
    category: str | None = None
    title: str
    note: str | None = None
    dog_ids: list[int] = []


class CareEventUpdate(BaseModel):
    event_date: date | None = None
    date_label: str | None = None
    category: str | None = None
    title: str | None = None
    note: str | None = None


class CareEntryToggle(BaseModel):
    done: bool
    note: str | None = None


def _fmt_date_label(ev: DogCareEvent) -> str:
    if ev.date_label and ev.date_label.strip():
        return ev.date_label.strip()
    if ev.event_date:
        return f"{ev.event_date.month}.{ev.event_date.day}"
    return "未定日期"


@router.get("/care-logs")
async def get_care_logs(site: str = "佛山博朗旺狗场", db: AsyncSession = Depends(get_db)):
    """按场所返回护理矩阵：该场所的狗（列）+ 护理事项列表（行）+ 执行状态（单元格）。"""
    dogs = (
        await db.execute(
            select(Dog).where(Dog.site == site).order_by(cast(Dog.dog_code, BigInteger).asc(), Dog.id.asc())
        )
    ).scalars().all()

    events = (
        await db.execute(
            select(DogCareEvent)
            .where(DogCareEvent.site == site)
            .order_by(
                DogCareEvent.event_date.is_not(None).asc(),
                DogCareEvent.event_date.asc(),
                DogCareEvent.sort_order.asc(),
                DogCareEvent.id.asc(),
            )
        )
    ).scalars().all()

    ev_ids = [e.id for e in events]
    entry_map: dict[int, dict[str, dict]] = {eid: {} for eid in ev_ids}
    if ev_ids:
        entries = (
            await db.execute(select(DogCareEntry).where(DogCareEntry.event_id.in_(ev_ids)))
        ).scalars().all()
        for en in entries:
            entry_map.setdefault(en.event_id, {})[str(en.dog_id)] = {
                "done": bool(en.done),
                "note": en.note,
            }

    sc_rows = (
        await db.execute(select(DogCareEvent.site, func.count()).group_by(DogCareEvent.site))
    ).all()
    site_counts = {str(s): int(cnt) for s, cnt in sc_rows}

    return ok({
        "site": site,
        "site_counts": site_counts,
        "dogs": [
            {
                "id": d.id,
                "dog_code": d.dog_code,
                "name": d.name or f"狗{d.dog_code}",
                "intake_skin_level": d.intake_skin_level,
                "intake_skin_date": d.intake_skin_date.isoformat() if d.intake_skin_date else None,
                "intake_skin_note": d.intake_skin_note,
                "skin_level": d.skin_level,
                "imu": d.imu,
                "imu_start_date": d.imu_start_date.isoformat() if d.imu_start_date else None,
                "imu_end_date": d.imu_end_date.isoformat() if d.imu_end_date else None,
                "remark": d.remark,
            }
            for d in dogs
        ],
        "events": [
            {
                "id": e.id,
                "site": e.site,
                "event_date": e.event_date.isoformat() if e.event_date else None,
                "date_label": _fmt_date_label(e),
                "category": e.category,
                "title": e.title,
                "note": e.note,
                "entries": entry_map.get(e.id, {}),
            }
            for e in events
        ],
    })


@router.post("/care-logs/events", dependencies=[Depends(require_feature("dogs_edit"))])
async def create_care_event(
    body: CareEventCreate,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    title = (body.title or "").strip()
    if not title:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "请填写具体事项")
    ev = DogCareEvent(
        site=body.site,
        event_date=body.event_date,
        date_label=(body.date_label or "").strip() or None,
        category=(body.category or "").strip() or None,
        title=title,
        note=(body.note or "").strip() or None,
        created_by=user.id,
    )
    db.add(ev)
    await db.flush()
    for did in set(body.dog_ids or []):
        db.add(DogCareEntry(event_id=ev.id, dog_id=did, done=True, updated_by=user.id))
    await db.commit()
    await db.refresh(ev)
    return ok({"id": ev.id, "date_label": _fmt_date_label(ev), "title": ev.title})


@router.patch("/care-logs/events/{event_id}", dependencies=[Depends(require_feature("dogs_edit"))])
async def update_care_event(
    event_id: int,
    body: CareEventUpdate,
    db: AsyncSession = Depends(get_db),
):
    ev = await db.get(DogCareEvent, event_id)
    if ev is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "护理记录不存在")
    data = body.model_dump(exclude_unset=True)
    if "title" in data:
        t = (data["title"] or "").strip()
        if not t:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "具体事项不能为空")
        ev.title = t
    if "event_date" in data:
        ev.event_date = data["event_date"]
    if "date_label" in data:
        ev.date_label = (data["date_label"] or "").strip() or None
    if "category" in data:
        ev.category = (data["category"] or "").strip() or None
    if "note" in data:
        ev.note = (data["note"] or "").strip() or None
    await db.commit()
    return ok({"id": ev.id})


@router.delete("/care-logs/events/{event_id}", dependencies=[Depends(require_feature("dogs_edit"))])
async def delete_care_event(event_id: int, db: AsyncSession = Depends(get_db)):
    ev = await db.get(DogCareEvent, event_id)
    if ev is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "护理记录不存在")
    await db.delete(ev)
    await db.commit()
    return ok(msg="已删除")


@router.put("/care-logs/events/{event_id}/dogs/{dog_id}", dependencies=[Depends(require_feature("dogs_edit"))])
async def toggle_care_entry(
    event_id: int,
    dog_id: int,
    body: CareEntryToggle,
    db: AsyncSession = Depends(get_db),
    user: User = Depends(get_current_user),
):
    ev = await db.get(DogCareEvent, event_id)
    if ev is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "护理记录不存在")
    row = (
        await db.execute(
            select(DogCareEntry).where(DogCareEntry.event_id == event_id, DogCareEntry.dog_id == dog_id)
        )
    ).scalar_one_or_none()
    if row is None:
        if body.done or (body.note and body.note.strip()):
            row = DogCareEntry(
                event_id=event_id,
                dog_id=dog_id,
                done=body.done,
                note=(body.note or "").strip() or None,
                updated_by=user.id,
            )
            db.add(row)
    else:
        row.done = body.done
        if body.note is not None:
            row.note = body.note.strip() or None
        row.updated_by = user.id
    await db.commit()
    return ok({"event_id": event_id, "dog_id": dog_id, "done": body.done})


@router.get("/{dog_id}/care-logs")
async def list_dog_care_logs(dog_id: int, db: AsyncSession = Depends(get_db)):
    """单只狗的护理/治疗时间线（供狗档案展开行查看）。"""
    rows = (
        await db.execute(
            select(DogCareEvent, DogCareEntry)
            .join(DogCareEntry, DogCareEntry.event_id == DogCareEvent.id)
            .where(DogCareEntry.dog_id == dog_id, DogCareEntry.done.is_(True))
            .order_by(
                DogCareEvent.event_date.is_not(None).desc(),
                DogCareEvent.event_date.desc(),
                DogCareEvent.id.desc(),
            )
        )
    ).all()
    return ok([
        {
            "event_id": ev.id,
            "event_date": ev.event_date.isoformat() if ev.event_date else None,
            "date_label": _fmt_date_label(ev),
            "category": ev.category,
            "title": ev.title,
            "note": en.note or ev.note,
        }
        for ev, en in rows
    ])


@router.get("/{dog_id}/photos")
async def list_dog_photos(dog_id: int, db: AsyncSession = Depends(get_db)):
    """这只狗的照片和视频。每条带一个签名 token，前端直接拿去请求媒体流。"""
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    return ok(await asyncio.to_thread(dog_photos.list_photos, dog.dog_code))


@router.post("/{dog_id}/photos", dependencies=[Depends(require_feature("dogs_edit"))])
async def upload_dog_photo(dog_id: int, file: UploadFile = File(...), db: AsyncSession = Depends(get_db)):
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    try:
        full, name, limit = await asyncio.to_thread(
            dog_photos.prepare_target, dog.dog_code, file.filename or "photo.jpg"
        )
    except dog_photos.DogPhotoError as e:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e

    # 视频能到几百 MB，不能整个读进内存再写，边收边落盘；超限了就把半截文件删掉
    written = 0
    try:
        with open(full, "wb") as f:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if written > limit:
                    raise dog_photos.DogPhotoError(dog_photos.too_big(written, limit))
                await asyncio.to_thread(f.write, chunk)
    except dog_photos.DogPhotoError as e:
        await asyncio.to_thread(_unlink_quietly, full)
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(e)) from e
    except BaseException:
        # 传到一半断了也不要留半截文件在 NAS 上——列表里会显示成一个放不了的文件
        await asyncio.to_thread(_unlink_quietly, full)
        raise
    return ok({"filename": name, "token": dog_photos.issue_token(dog.dog_code, name)})


def _unlink_quietly(path: str) -> None:
    try:
        os.remove(path)
    except OSError:
        pass


@router.delete("/{dog_id}/photos/{filename}", dependencies=[Depends(require_feature("dogs_edit"))])
async def delete_dog_photo(dog_id: int, filename: str, db: AsyncSession = Depends(get_db)):
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    try:
        await asyncio.to_thread(dog_photos.delete_photo, dog.dog_code, filename)
    except (dog_photos.DogPhotoError, OSError) as e:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(e)) from e
    return ok(msg="已删除")


@stream_router.get("/{dog_id}/photos/{filename}/stream")
async def stream_dog_photo(
    dog_id: int, filename: str, token: str, request: Request, db: AsyncSession = Depends(get_db)
):
    """<img>/<video> 直接来取，带不上登录态，所以走签名 token（跟素材库一个做法）。
    stream_file 支持 Range，视频才能拖进度条。"""
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    if not dog_photos.verify_token(dog.dog_code, filename, token):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "token 无效或已过期")
    try:
        full = await asyncio.to_thread(dog_photos.resolve, dog.dog_code, filename)
    except dog_photos.DogPhotoError as e:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(e)) from e
    ext = os.path.splitext(full)[1].lower()
    return await stream_file(request, full, _CONTENT_TYPES.get(ext, "application/octet-stream"))


@router.get("/{dog_id}/measurements")
async def list_measurements(dog_id: int, db: AsyncSession = Depends(get_db)):
    """这只狗的体重/颈围记录，新的在前。"""
    rows = (
        await db.execute(
            select(DogMeasurement)
            .where(DogMeasurement.dog_id == dog_id)
            .order_by(DogMeasurement.measured_on.desc(), DogMeasurement.id.desc())
        )
    ).scalars().all()
    return ok([MeasurementOut.model_validate(r).model_dump() for r in rows])


@router.post("/{dog_id}/measurements", dependencies=[Depends(require_feature("dogs_edit"))])
async def add_measurement(
    dog_id: int, body: MeasurementIn, db: AsyncSession = Depends(get_db), user: User = Depends(get_current_user)
):
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    fields = body.model_dump(exclude_unset=True)
    if "weight_kg" not in fields and "neck_cm" not in fields:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "体重和颈围至少填一个")

    # 同一天同一只狗只留一条：列表页可以直接在「体重」格子里改，改一次就调一次
    # 这个接口，不合并的话今天调三次体重就多出三条一模一样日期的记录，展开行里
    # 的曲线全是同一天的点。有则更新（只覆盖这次带上来的字段，另一个数留着）。
    row = (
        await db.execute(
            select(DogMeasurement).where(
                DogMeasurement.dog_id == dog_id, DogMeasurement.measured_on == body.measured_on
            )
        )
    ).scalar_one_or_none()
    if row is None:
        row = DogMeasurement(dog_id=dog_id, created_by=user.id, **fields)
        db.add(row)
    else:
        for field, value in fields.items():
            setattr(row, field, value)
    await db.commit()
    await db.refresh(row)
    return ok(MeasurementOut.model_validate(row).model_dump())


@router.delete("/{dog_id}/measurements/{measurement_id}", dependencies=[Depends(require_feature("dogs_edit"))])
async def delete_measurement(dog_id: int, measurement_id: int, db: AsyncSession = Depends(get_db)):
    row = await db.get(DogMeasurement, measurement_id)
    if row is None or row.dog_id != dog_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "记录不存在")
    await db.delete(row)
    await db.commit()
    return ok(msg="已删除")


@router.get("")
async def list_dogs(db: AsyncSession = Depends(get_db)):
    # dog_code 是字符串列，直接按它排会得到 1,10,2,3…；先按数值排、再按文本排，
    # 纯数字编号就是自然顺序，带字母的编号（CAST 成 0）会归到最前面并按文本排
    result = await db.execute(select(Dog).order_by(cast(Dog.dog_code, BigInteger), Dog.dog_code))
    return ok(await _decorate(db, list(result.scalars().all())))


@router.post("", dependencies=[Depends(require_feature("dogs_edit"))])
async def create_dog(body: DogCreate, db: AsyncSession = Depends(get_db)):
    exists = await db.execute(select(Dog).where(Dog.dog_code == body.dog_code))
    if exists.scalar_one_or_none() is not None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "该编号已存在")
    dog = Dog(**body.model_dump())
    # 建档时填的「皮肤」就是入档时的样子：入档皮肤没单独填就用它（以后皮肤变了，入档那份不跟着变）
    if dog.intake_skin_level is None:
        dog.intake_skin_level = dog.skin_level
    db.add(dog)
    await db.commit()
    await db.refresh(dog)
    from app.services.dog_name_service import invalidate_dog_map_cache
    invalidate_dog_map_cache()
    return ok(DogOut.model_validate(dog).model_dump())


class CareFocusIn(BaseModel):
    on: bool


@router.put("/{dog_id}/care-focus", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def set_care_focus(dog_id: int, body: CareFocusIn, db: AsyncSession = Depends(get_db)):
    """标 / 取消「重点护理」（皮肤跟踪重点盯的几只）"""
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    dog.care_focus = body.on
    await db.commit()
    return ok({"id": dog.id, "care_focus": dog.care_focus})


@router.patch("/{dog_id}", dependencies=[Depends(require_feature("dogs_edit"))])
async def update_dog(dog_id: int, body: DogUpdate, db: AsyncSession = Depends(get_db)):
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    for field, value in body.model_dump(exclude_unset=True).items():
        setattr(dog, field, value)
    await db.commit()
    await db.refresh(dog)
    from app.services.dog_name_service import invalidate_dog_map_cache
    invalidate_dog_map_cache()
    return ok(DogOut.model_validate(dog).model_dump())


@router.delete("/{dog_id}", dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))])
async def delete_dog(dog_id: int, db: AsyncSession = Depends(get_db)):
    dog = await db.get(Dog, dog_id)
    if dog is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "狗不存在")
    linked = (
        await db.execute(select(func.count()).select_from(Sample).where(Sample.dog_id == dog_id))
    ).scalar_one()
    if linked:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"还有 {linked} 个样本关联着这只狗，不能删除")
    await db.delete(dog)
    await db.commit()
    from app.services.dog_name_service import invalidate_dog_map_cache
    invalidate_dog_map_cache()
    return ok(msg="已删除")

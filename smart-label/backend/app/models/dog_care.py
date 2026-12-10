from datetime import date as _date
from datetime import datetime

from sqlalchemy import BigInteger, Boolean, Date, DateTime, ForeignKey, Integer, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class DogCareEvent(Base):
    """一次群体或个体日常护理/治疗事项（如药浴、驱虫、注射头孢、洗澡）。"""

    __tablename__ = "dog_care_events"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    site: Mapped[str] = mapped_column(String(50), nullable=False, index=True, comment="场所，如 佛山博朗旺狗场")
    event_date: Mapped[_date | None] = mapped_column(Date, nullable=True, comment="执行日期，不确定时间可为空")
    date_label: Mapped[str | None] = mapped_column(String(40), nullable=True, comment="显示日期文案，如 11.23左右 / 不确定时间")
    category: Mapped[str | None] = mapped_column(String(30), nullable=True, comment="类别：药浴 / 驱虫 / 打针用药 / 洗澡 / 其他")
    title: Mapped[str] = mapped_column(String(200), nullable=False, comment="具体事项，如 药浴（双甲米+碘伏+妇炎洁）")
    note: Mapped[str | None] = mapped_column(String(500), nullable=True, comment="补充说明")
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")

    created_by: Mapped[int | None] = mapped_column(BigInteger, ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now())


class DogCareEntry(Base):
    """某次护理事项对某只狗的执行情况（是否执行 + 单狗备注）。"""

    __tablename__ = "dog_care_entries"
    __table_args__ = (UniqueConstraint("event_id", "dog_id", name="uq_dog_care_event_dog"),)

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    event_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("dog_care_events.id", ondelete="CASCADE"), nullable=False, index=True
    )
    dog_id: Mapped[int] = mapped_column(
        BigInteger, ForeignKey("dogs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    done: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True, server_default="1")
    note: Mapped[str | None] = mapped_column(String(200), nullable=True)

    updated_by: Mapped[int | None] = mapped_column(BigInteger, ForeignKey("users.id"), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), onupdate=func.now())

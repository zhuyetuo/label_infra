"""每个视频文件有没有画面（黑屏检测）。

摄像头没插好、被拔了、或者采集端起了录像进程却没拿到画面时，照样会录出一个
完整时长的 mp4——全黑，只有角上的时间水印。文件名、时长、大小（几 MB）看着都正常，
标注员要点进去才发现，于是项目任务列表上提前标出来（2026-12-10）。

按**文件**存，不按样本存：狗场一台俯拍 cam7 同一个文件会挂给好几只狗的样本，
按文件存一次检测就够，样本那边按路径查。文件还在录（大小在变）时重查。
"""

from datetime import datetime

from sqlalchemy import BigInteger, DateTime, Integer, String, Text, func
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

#: ok = 抽的帧都有画面；partial = 有几帧是黑的（中途掉线/中途才接上）；
#: blank = 抽的帧全黑；broken = 文件读不出来（没写完、损坏）
VERDICTS = ("ok", "partial", "blank", "broken")


class VideoCheck(Base):
    __tablename__ = "video_checks"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    path: Mapped[str] = mapped_column(String(500), nullable=False, unique=True, comment="跟 samples.video_camN_path 一样的相对路径")
    file_size: Mapped[int | None] = mapped_column(BigInteger, nullable=True, comment="检测时的大小；变了就重查（还在录）")
    verdict: Mapped[str] = mapped_column(String(10), nullable=False, comment=str(VERDICTS))
    dark_frames: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    sampled: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    duration_sec: Mapped[int | None] = mapped_column(Integer, nullable=True)
    frames: Mapped[str | None] = mapped_column(Text, nullable=True, comment="JSON [[秒, 亮度均值, 亮度标准差], ...]，阈值以后要调时不用重扫")
    error: Mapped[str | None] = mapped_column(String(300), nullable=True)
    checked_at: Mapped[datetime] = mapped_column(DateTime, server_default=func.now(), onupdate=func.now())

"""黑屏检测结果：项目任务列表上提前标出哪一路视频没画面。"""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import get_current_user
from app.db.session import get_db
from app.schemas.envelope import ok
from app.services import video_check_service

router = APIRouter(prefix="/video-checks", tags=["video-checks"], dependencies=[Depends(get_current_user)])


@router.get("/sample/{sample_id}")
async def sample_video_health(sample_id: int, db: AsyncSession = Depends(get_db)):
    return ok(await video_check_service.sample_video_health(db, sample_id))


@router.get("/project/{project_id}")
async def project_video_health(project_id: int, db: AsyncSession = Depends(get_db)):
    return ok(await video_check_service.project_video_health(db, project_id))

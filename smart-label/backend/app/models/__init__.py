"""导入全部模型，供 alembic autogenerate 和 Base.metadata.create_all 发现表结构。"""

from app.models.ai_candidate import AiCandidate
from app.models.annotation import AnnotationLabelItem, AnnotationRecord
from app.models.audit_log import AuditLog
from app.models.background_job import BackgroundJob
from app.models.cam_region import CamRegion
from app.models.clip import ClipJob
from app.models.dog import Dog
from app.models.dog_care import DogCareEntry, DogCareEvent
from app.models.dog_measurement import DogMeasurement
from app.models.inference_run import SampleInferenceRun
from app.models.label import LabelDefinition
from app.models.label_template import LabelTemplate, LabelTemplateItem
from app.models.llm_call import LlmCall
from app.models.local_model_stat import LocalModelSnapshot, LocalModelStat
from app.models.llm_provider import LlmProvider
from app.models.media_file import MediaFile
from app.models.model_version import ModelVersion
from app.models.model_test import ModelTestItem, ModelTestSet
from app.models.project import Project
from app.models.review import ReviewRecord
from app.models.sample import Sample
from app.models.sample_vision_scan import SampleVisionScan
from app.models.session_cam_map import SessionCamMap
from app.models.skin import SkinRecord, SkinWeeklyRow
from app.models.skin_daily import SkinDailyStat
from app.models.skin_photo_rating import SkinPhotoRating
from app.models.photo_flag import PhotoFlag
from app.models.task import Task
from app.models.tooth_photo import ToothPhotoResult
from app.models.user import User
from app.models.vision_annotation import VisionAnnotation, VisionAssignment, VisionAsset

__all__ = [
    "SkinPhotoRating",
    "PhotoFlag",
    "AiCandidate",
    "DogCareEvent",
    "DogCareEntry",
    "DogMeasurement",
    "SampleInferenceRun",
    "SkinDailyStat",
    "User",
    "Project",
    "Dog",
    "Sample",
    "SampleVisionScan",
    "SessionCamMap",
    "Task",
    "LabelDefinition",
    "LabelTemplate",
    "LabelTemplateItem",
    "LlmCall",
    "LocalModelSnapshot",
    "LocalModelStat",
    "LlmProvider",
    "MediaFile",
    "AnnotationRecord",
    "AnnotationLabelItem",
    "ReviewRecord",
    "ClipJob",
    "BackgroundJob",
    "CamRegion",
    "AuditLog",
    "ModelVersion",
    "ToothPhotoResult",
    "SkinRecord",
    "SkinWeeklyRow",
    "VisionAsset",
    "VisionAnnotation",
    "VisionAssignment",
]

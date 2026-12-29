import json
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.models.annotation import LabelItemSource
from app.models.task import TaskStatus, TaskType


class TaskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    project_id: int
    sample_id: int
    task_type: TaskType
    status: TaskStatus
    round_no: int
    segment_start_ms: int | None
    segment_end_ms: int | None
    parent_task_id: int | None
    assigned_to: int | None
    reviewer_id: int | None
    locked_by: int | None
    lock_expires_at: datetime | None
    # 超时收回前指派给谁、什么时候收回的（重新认领 / 指派后清空）
    reclaimed_from: int | None = None
    reclaimed_at: datetime | None = None
    created_at: datetime
    # 下面两个都只有 GET /tasks 列表接口会算，单条任务接口懒得为了这一两个
    # 字段多查一次
    has_draft: bool = False
    # 当前轮草稿里已经有多少段，0 = 认领了但还没动手
    draft_item_count: int = 0
    # 当前轮各类别的段数 {label_id: {n, ai_pending}}，ai_pending = AI 给的还没人确认/改过的
    label_counts: dict[int, dict[str, int]] = {}
    # 「疑似抓挠」候选：不在 annotation_records 里，label_counts 统计不到，
    # 单独给两个数，否则一个"抓挠 0 段"的任务看着像没事干，其实压着十几条待判断的
    cand_count: int = 0
    cand_pending: int = 0
    # 「抽查」来源（reason=spot）还没判的条数：任务行上标红「抽查 待判 n」
    cand_spot_pending: int = 0
    # 「补标」来源（reason=unl_fill）还没判的条数：任务行上蓝色「补标·抓挠 待判 n」
    cand_fill_pending: int = 0
    # 同一轨上有重叠的片段数（只有列表接口会算）
    overlap_count: int = 0
    overlap_by_label: dict[int, int] = {}
    # 候选按类别分 {类别名: {n, pending}}。候选存的是名字，不是 label_id。
    # 没有它，项目页按「舔」筛就只能筛片段——一句话找画面刚给某个任务写的那条
    # 「舔-后爪」候选，在项目页上根本找不着
    # {类别名: {n, pending, max_conf}}；max_conf = 待判的里置信度最高多少（0~1，没有就是 null）
    cand_labels: dict[str, dict[str, int | float | None]] = {}
    # 被驳回时审核员写的意见，方便标注员知道要改什么
    review_comment: str | None = None
    # 样本编号和指派人名字：标注员/审核员拿不到 /samples 和 /users，列表里只能看
    # 到一串 ID，按 imu 归目录也没法算，所以列表接口直接把这两个带出来
    sample_code: str | None = None
    video_duration_sec: int | None = None
    # IMU CSV 数据行数，0 = 文件是空的，打开工作台会报"CSV 没有数据行"，这种任务管理员该删掉
    imu_row_count: int | None = None
    assigned_to_name: str | None = None
    reclaimed_from_name: str | None = None
    # 审核队列带：这一轮什么时候交的、开始动手到提交用了多久、几段。别的列表不算
    submitted_at: datetime | None = None
    started_at: datetime | None = None
    work_seconds: int | None = None
    item_count: int | None = None
    project_name: str | None = None
    # 抓挠片段几段、其中 AI 给的还没人确认的几段；疑似候选几条、还没判的几条
    scratch_items: int | None = None
    scratch_pending: int | None = None
    cand_total: int | None = None
    cand_pending: int | None = None
    # 指派人角色，列表里按角色上色（超管/管理员/标注员/审核员一眼分开）
    assigned_to_role: str | None = None


class LabelItemIn(BaseModel):
    label_id: int
    start_time_ms: int
    end_time_ms: int
    # 若这条标签是在编辑一条已存在的记录（AI生成或之前保存过的），前端带上原记录id；
    # 留空代表这是本次新增的标签。用于正确计算 source_type/is_modified（AI标签修改比例统计依赖这个）。
    origin_item_id: int | None = None
    # 新增条目的来源：前端点"AI预标注"填进来的传 ai_generated（带置信度），
    # 人手画的不传。只对新增条目生效，已存在条目的来源不会被改写。
    source_type: LabelItemSource | None = None
    ai_confidence: float | None = None
    # AI 片段人工确认状态。不传 = 保持库里原值（但类别/起止被改动时会自动清成 False）
    ai_confirmed: bool | None = None
    # 待定：拿不准，保留记录但不参与训练。不传 = 保持库里原值
    uncertain: bool | None = None
    # 待定原因：no_view（画面里没拍到狗）/ ambiguous（拍到了但看不准）/
    # needs_split（是抓挠但混了别的动作，起止要调、要拆细，暂时没时间）
    uncertain_reason: str | None = None
    # 标记（逗号分开的代码）和备注。不传 = 保持库里原值；传空串 = 清掉
    marks: str | None = None
    mark_note: str | None = None


class LabelItemOut(LabelItemIn):
    model_config = ConfigDict(from_attributes=True)

    id: int
    source_type: str
    is_modified: bool
    ai_confidence: float | None
    ai_model_label: str | None = None
    ai_confirmed: bool
    uncertain: bool
    uncertain_reason: str | None
    marks: str | None = None
    mark_note: str | None = None
    from_candidate_id: int | None
    created_by: int | None
    # AI 原始判断（见模型上的说明）；从疑似片段确认来的，附上那条候选的类别和来源
    ai_label_id: int | None = None
    ai_start_ms: int | None = None
    ai_end_ms: int | None = None
    cand_label_name: str | None = None
    cand_reason: str | None = None
    # 审核标的「这条有问题」（原因），没有就是 None
    review_note: str | None = None
    review_flag_by: int | None = None
    # 起止调整记录，最早的在前（见模型上的说明）
    boundary_edits: list[dict] = []
    # 片段审核：None = 待审 / approved = 通过 / returned = 退回（原因在 review_note）
    seg_status: str | None = None
    seg_reviewed_by: int | None = None
    # 什么时候审的（通过 / 退回）
    seg_reviewed_at: datetime | None = None

    @field_validator("boundary_edits", mode="before")
    @classmethod
    def _parse_edits(cls, v):
        # 库里存的是 JSON 文本
        if v is None or v == "":
            return []
        if isinstance(v, str):
            try:
                v = json.loads(v)
            except ValueError:
                return []
        return v if isinstance(v, list) else []

    @model_validator(mode="after")
    def _origin_is_self(self):
        """读出去的每一条，origin_item_id 就是它自己的 id。

        **这是个必须补的洞**：origin_item_id 只是入参字段，库里没有这一列，
        所以 `model_validate(ORM对象)` 取不到、落回默认值 None。前端原样带回来
        存草稿时，后端就把每一条都当成新增——老行删掉、建一批新行，
        `is_modified` 硬编码成 False。

        后果是人改过的 AI 片段，存完草稿再进来又变回「AI 待确认」，改了等于白改；
        顺带每次存草稿所有片段的 id 都会变一轮。
        """
        if self.origin_item_id is None:
            self.origin_item_id = self.id
        return self


class DraftSaveRequest(BaseModel):
    items: list[LabelItemIn]
    # 前端上次拉草稿时服务器给的 server_time：这之后别人改过的片段不被这次保存覆盖
    loaded_at: datetime | None = None


class DraftOut(BaseModel):
    round_no: int
    items: list[LabelItemOut]
    server_time: str | None = None


class TaskCreate(BaseModel):
    project_id: int
    sample_id: int
    task_type: TaskType
    # 留空 = 整段样本的长任务；都填 = 样本内子时间段的短任务（决策②，两者可并存）
    segment_start_ms: int | None = None
    segment_end_ms: int | None = None
    assigned_to: int | None = None  # 预指派给某标注员；留空 = 开放任务池


class BulkTaskCreate(BaseModel):
    """
    批量建任务：给一批样本一次性各建一个长任务（覆盖整个样本），不用逐个点。
    典型用法是把某一天的样本一次性导进项目里（样本页按日期分组，一天一批）。
    """

    project_id: int
    sample_ids: list[int]
    task_type: TaskType
    assigned_to: int | None = None
    # ai_assisted 时自动跑预标注用哪个版本：stable / viterbi / raw，留空用配置默认
    infer_mode: str | None = None
    # 辅补漏模型：主模型跑完后按顺序再跑，只补主模型漏掉的前景行为（不覆盖主模型的片段）
    aux_infer_modes: list[str] = []


class BulkTaskCreateResult(BaseModel):
    created: int
    skipped: int
    skipped_sample_ids: list[int]


class ReviewNoteIn(BaseModel):
    """给一条片段标「有问题」：note 是原因；传 null 或空串 = 清掉（已改好 / 标错了）。"""

    note: str | None = Field(None, max_length=300)


class ReopenRequest(BaseModel):
    """退回重标时可以附一句原因，记进 audit_logs 方便追溯。"""

    comment: str | None = None


class TaskIdsRequest(BaseModel):
    task_ids: list[int]


class ProjectScopeRequest(BaseModel):
    """全部认领 / 全部放弃：只要一个项目 id"""

    project_id: int

"""ONES.cn 算法项目管理集成 API（对接 Everami-算法 项目 + 总体计划/甘特图/周目标）。"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel

from app.core.deps import require_role
from app.models.user import UserRole
from app.schemas.envelope import ok
from app.services import ones_service, project_plan_service

router = APIRouter(
    prefix="/ones",
    tags=["ones"],
    dependencies=[Depends(require_role(UserRole.admin, UserRole.super_admin))],
)


class IssueCreateIn(BaseModel):
    title: str
    issue_type_id: str
    assignee: str
    description: str = ""


class IssueUpdateIn(BaseModel):
    title: str | None = None
    assignee: str | None = None


class WorkflowExecIn(BaseModel):
    workflow_id: str


class CommentIn(BaseModel):
    text: str


class PlanSaveIn(BaseModel):
    timeline_start: str = "2026-05-01"
    timeline_end: str = "2027-01-31"
    phases: list[dict[str, Any]]
    gantt: list[dict[str, Any]]
    weeks: list[dict[str, Any]]


@router.get("/plan")
async def get_plan():
    return ok(project_plan_service.get_plan())


@router.put("/plan")
async def save_plan(body: PlanSaveIn):
    return ok(project_plan_service.save_plan(body.model_dump()))


@router.get("/overview")
async def get_overview(refresh: bool = Query(False)):
    try:
        return ok(await ones_service.get_overview(refresh=refresh))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@router.get("/issues/{issue_id}")
async def get_issue_detail(issue_id: str):
    try:
        return ok(await ones_service.get_issue_detail(issue_id))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@router.post("/issues")
async def create_issue(body: IssueCreateIn):
    if not body.title.strip():
        raise HTTPException(status_code=400, detail="标题不能为空")
    try:
        return ok(
            await ones_service.create_issue(
                title=body.title,
                issue_type_id=body.issue_type_id,
                assignee=body.assignee,
                description=body.description,
            )
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@router.put("/issues/{issue_id}")
async def update_issue(issue_id: str, body: IssueUpdateIn):
    try:
        return ok(await ones_service.update_issue(issue_id, title=body.title, assignee=body.assignee))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@router.post("/issues/{issue_id}/transition")
async def transition_issue(issue_id: str, body: WorkflowExecIn):
    try:
        return ok(await ones_service.execute_workflow(issue_id, body.workflow_id))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))


@router.post("/issues/{issue_id}/comments")
async def add_comment(issue_id: str, body: CommentIn):
    if not body.text.strip():
        raise HTTPException(status_code=400, detail="评论内容不能为空")
    try:
        return ok(await ones_service.add_comment(issue_id, body.text))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc))

"""ONES.cn OpenAPI v2 客户端：专用于对接「Everami-算法」项目（实时读写同步）。"""
from __future__ import annotations

import asyncio
import os
import time
from typing import Any

import httpx

ONES_BASE_URL = os.environ.get("ONES_BASE_URL", "https://sz.ones.cn").rstrip("/")
ONES_WEB_BASE = os.environ.get("ONES_WEB_BASE", "https://ones.cn").rstrip("/")
ONES_TEAM_ID = os.environ.get("ONES_TEAM_ID", "YMVYvtpy").strip()
ONES_PROJECT_ID = os.environ.get("ONES_PROJECT_ID", "FwYaFr4Z9Urvnco1").strip()
ONES_PROJECT_KEY = os.environ.get("ONES_PROJECT_KEY", "IMU").strip()

_CACHE_TTL_S = 45.0
_overview_cache: dict[str, Any] | None = None
_overview_cached_at: float = 0.0
_rate_lock = asyncio.Lock()
_last_req_ts: float = 0.0


def _token() -> str:
    return os.environ.get("ONES_API_TOKEN", "").strip()


def invalidate_cache() -> None:
    global _overview_cached_at
    _overview_cached_at = 0.0


async def _ones_request(
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: dict[str, Any] | None = None,
) -> dict[str, Any]:
    tok = _token()
    if not tok:
        raise RuntimeError("未配置 ONES_API_TOKEN，请在 deploy/.env 中配置后重启后端")

    url = f"{ONES_BASE_URL}/openapi/v2{path}"
    headers = {
        "Authorization": f"Bearer {tok}",
        "Accept": "application/json",
    }
    if json_body is not None:
        headers["Content-Type"] = "application/json"

    last_err = ""
    for attempt in range(4):
        async with _rate_lock:
            global _last_req_ts
            gap = 0.38 - (time.monotonic() - _last_req_ts)
            if gap > 0:
                await asyncio.sleep(gap)
            _last_req_ts = time.monotonic()

        async with httpx.AsyncClient(timeout=20.0) as client:
            resp = await client.request(method, url, params=params, json=json_body, headers=headers)

        if resp.status_code in (418, 429, 502, 503):
            last_err = f"ONES 限流或网关忙 (HTTP {resp.status_code})"
            await asyncio.sleep(0.9 * (attempt + 1))
            continue

        if resp.status_code >= 400:
            raise RuntimeError(f"ONES API HTTP {resp.status_code}: {resp.text[:240]}")

        data = resp.json()
        if isinstance(data, dict) and data.get("result") == "FAIL":
            raise RuntimeError(f"ONES API 错误: {data.get('errorCode')} - {data.get('errorMsg')}")
        return data

    raise RuntimeError(last_err or "ONES API 请求失败")


async def get_overview(refresh: bool = False) -> dict[str, Any]:
    global _overview_cache, _overview_cached_at
    now = time.monotonic()
    if not refresh and _overview_cache is not None and (now - _overview_cached_at) < _CACHE_TTL_S:
        return _overview_cache

    # 1. Fetch project info
    proj_resp = await _ones_request("GET", "/project/projects", params={"teamID": ONES_TEAM_ID})
    proj_list = (proj_resp.get("data") or {}).get("list") or []
    project = next((p for p in proj_list if p.get("id") == ONES_PROJECT_ID), None)
    if project is None:
        project = {"id": ONES_PROJECT_ID, "name": "Everami-算法", "status": {"name": "进行中"}}

    # 2. Fetch issue types bound to Everami-算法
    types_resp = await _ones_request("GET", "/project/issueTypes", params={"teamID": ONES_TEAM_ID})
    all_types = (types_resp.get("data") or {}).get("list") or []
    alg_types = [
        {"id": t["id"], "name": t["name"], "isSub": bool(t.get("isSubIssueType"))}
        for t in all_types
        if any(p.get("id") == ONES_PROJECT_ID for p in (t.get("projects") or []))
    ]

    # 3. Fetch all issues for each issue type of Everami-算法
    issues: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    members_map: dict[str, str] = {}
    sprints_map: dict[str, str] = {}

    for t in alg_types:
        cursor = ""
        for _page in range(5):
            params: dict[str, Any] = {
                "teamID": ONES_TEAM_ID,
                "projectID": ONES_PROJECT_ID,
                "issueTypeID": t["id"],
                "limit": 100,
            }
            if cursor:
                params["cursor"] = cursor
            res = await _ones_request("GET", "/project/issues", params=params)
            data = res.get("data") or {}
            lst = data.get("list") or []
            for item in lst:
                iid = str(item.get("id") or "")
                if not iid or iid in seen_ids:
                    continue
                seen_ids.add(iid)
                assignee = item.get("assignee") or {}
                creator = item.get("creator") or {}
                sprint = item.get("sprint") or {}
                if assignee.get("id") and assignee.get("name"):
                    members_map[assignee["id"]] = assignee["name"]
                if creator.get("id") and creator.get("name"):
                    members_map[creator["id"]] = creator["name"]
                if sprint.get("id") and sprint.get("name"):
                    sprints_map[sprint["id"]] = sprint["name"]
                issues.append({
                    "id": iid,
                    "display_id": item.get("displayId") or f"{ONES_PROJECT_KEY}-{item.get('number', '')}",
                    "number": item.get("number") or 0,
                    "title": item.get("title") or "",
                    "issue_type": item.get("issueType") or {"id": t["id"], "name": t["name"]},
                    "status": item.get("status") or {"id": "", "name": "", "category": "to_do"},
                    "priority": item.get("priority") or {"id": "", "name": ""},
                    "assignee": assignee,
        "watchers": [assignee] if assignee else [],
                    "creator": creator,
                    "sprint": sprint,
                    "parent": item.get("parent") or {},
                    "due_date": item.get("dueDate") or "",
                    "create_time": item.get("createTime") or 0,
                    "sub_count": item.get("subIssueCount") or 0,
                    "sub_done": item.get("subIssueDoneCount") or 0,
                    "web_url": f"{ONES_WEB_BASE}/project/#/team/{ONES_TEAM_ID}/project/{ONES_PROJECT_ID}/issue/{item.get('displayId') or iid}",
                })
            page_info = data.get("pageInfo") or {}
            if not page_info.get("hasNextPage") or not page_info.get("endCursor"):
                break
            cursor = page_info["endCursor"]

    issues.sort(key=lambda x: (x.get("number") or 0, x.get("create_time") or 0), reverse=True)

    # Ensure project owner is always in members list
    owner = project.get("owner") or {}
    if owner.get("id") and owner.get("name"):
        members_map.setdefault(owner["id"], owner["name"])

    total = len(issues)
    done_cnt = sum(1 for x in issues if (x.get("status") or {}).get("category") == "done")
    in_prog_cnt = sum(1 for x in issues if (x.get("status") or {}).get("category") == "in_progress")
    todo_cnt = total - done_cnt - in_prog_cnt

    result = {
        "synced_at": round(time.time(), 1),
        "team_id": ONES_TEAM_ID,
        "project": {
            "id": project.get("id") or ONES_PROJECT_ID,
            "name": project.get("name") or "Everami-算法",
            "key": ONES_PROJECT_KEY,
            "owner": owner,
            "status": project.get("status") or {},
            "web_url": f"{ONES_WEB_BASE}/project/#/team/{ONES_TEAM_ID}/project/{ONES_PROJECT_ID}",
        },
        "stats": {
            "total": total,
            "todo": todo_cnt,
            "in_progress": in_prog_cnt,
            "done": done_cnt,
            "progress_pct": round(100.0 * done_cnt / total, 1) if total else 0.0,
        },
        "issue_types": alg_types,
        "members": [{"id": k, "name": v} for k, v in sorted(members_map.items(), key=lambda kv: kv[1])],
        "sprints": [{"id": k, "name": v} for k, v in sorted(sprints_map.items(), key=lambda kv: kv[1])],
        "issues": issues,
    }
    _overview_cache = result
    _overview_cached_at = time.monotonic()
    return result


async def get_issue_detail(issue_id: str) -> dict[str, Any]:
    detail_resp = await _ones_request("GET", f"/project/issues/{issue_id}", params={"teamID": ONES_TEAM_ID})
    wf_resp = await _ones_request(
        "GET",
        f"/project/issues/{issue_id}",
        params={"teamID": ONES_TEAM_ID, "action": "executableWorkflow"},
    )
    cm_resp = await _ones_request("GET", f"/project/issues/{issue_id}/comments", params={"teamID": ONES_TEAM_ID})

    item = detail_resp.get("data") or {}
    workflows = wf_resp.get("data") or []
    comments = ((cm_resp.get("data") or {}).get("list") or []) if isinstance(cm_resp.get("data"), dict) else []

    return {
        "id": item.get("id") or issue_id,
        "display_id": item.get("displayId") or "",
        "title": item.get("title") or "",
        "description": item.get("description") or "",
        "status": item.get("status") or {},
        "priority": item.get("priority") or {},
        "issue_type": item.get("issueType") or {},
        "assignee": item.get("assignee") or {},
        "creator": item.get("creator") or {},
        "sprint": item.get("sprint") or {},
        "due_date": item.get("dueDate") or "",
        "create_time": item.get("createTime") or 0,
        "web_url": f"{ONES_WEB_BASE}/project/#/team/{ONES_TEAM_ID}/project/{ONES_PROJECT_ID}/issue/{item.get('displayId') or issue_id}",
        "workflows": [
            {"id": w.get("id"), "name": w.get("name"), "target_status": (w.get("targetStatus") or {}).get("name", "")}
            for w in (workflows if isinstance(workflows, list) else [])
        ],
        "comments": [
            {
                "id": c.get("id"),
                "text": c.get("text") or "",
                "owner": c.get("owner") or {},
                "create_time": c.get("createTime") or 0,
            }
            for c in comments
        ],
    }


async def create_issue(
    title: str,
    issue_type_id: str,
    assignee: str,
    description: str = "",
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "title": title.strip(),
        "projectID": ONES_PROJECT_ID,
        "issueTypeID": issue_type_id,
        "assignee": assignee,
        "fieldValues": [],
    }
    if description.strip():
        body["description"] = description.strip()
    res = await _ones_request("POST", "/project/issues", params={"teamID": ONES_TEAM_ID}, json_body=body)
    invalidate_cache()
    return res.get("data") or {}


async def update_issue(
    issue_id: str,
    *,
    title: str | None = None,
    assignee: str | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {}
    if title is not None and title.strip():
        body["title"] = title.strip()
    if assignee is not None and assignee.strip():
        body["assignee"] = assignee.strip()
    if not body:
        return {"updated": False}
    res = await _ones_request("PUT", f"/project/issues/{issue_id}", params={"teamID": ONES_TEAM_ID}, json_body=body)
    invalidate_cache()
    return res.get("data") or {"updated": True}


async def execute_workflow(issue_id: str, workflow_id: str) -> dict[str, Any]:
    res = await _ones_request(
        "POST",
        f"/project/issues/{issue_id}",
        params={"teamID": ONES_TEAM_ID, "action": "executeWorkflow"},
        json_body={"id": workflow_id, "fieldValues": []},
    )
    invalidate_cache()
    return res.get("data") or {"ok": True}


async def add_comment(issue_id: str, text: str) -> dict[str, Any]:
    res = await _ones_request(
        "POST",
        f"/project/issues/{issue_id}/comments",
        params={"teamID": ONES_TEAM_ID},
        json_body={"text": text.strip()},
    )
    return res.get("data") or {"ok": True}

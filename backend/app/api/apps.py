import ast
import json
import asyncio
from fastapi import Depends, HTTPException
from sqlalchemy.orm import Session

from app.database import get_db
from app.models.apps import get_app_configs, get_one_app_sources
from app.utils.js_apps import validate_js_source
from app.utils.repo_apps import REPO_APP_PREFIX, repo_app_configs, repo_app_sources
from app.utils.scene_guide_gen import SCENE_GUIDE, SCENE_GUIDE_SECTIONS
from app.schemas.apps import (
 AppsListResponse,
 AppsSourceResponse,
 ValidateSourceRequest,
 ValidateSourceResponse,
)
from . import api_project, api_user

from typing import Optional

@api_project.get("/apps", response_model=AppsListResponse)
async def api_apps_list(include_repo: bool = False, db: Session = Depends(get_db)):
    # include_repo adds the JS app templates (repo/apps/<folder>/<name>) for the MCP
    # and the AI; the editor lists those from its own bundle.
    apps = get_app_configs()
    if include_repo:
        apps = {**apps, **repo_app_configs()}
    return {"apps": apps}


@api_project.get("/apps/source", response_model=AppsSourceResponse)
async def api_apps_source(keyword: Optional[str] = None, db: Session = Depends(get_db)):
    if keyword and keyword.startswith(REPO_APP_PREFIX):
        sources = repo_app_sources(keyword)
    else:
        sources = get_one_app_sources(keyword)
    if not sources:
        raise HTTPException(status_code=404, detail="App sources not found")
    return sources


@api_user.get("/scene_guide")
async def api_scene_guide(section: Optional[str] = None):
    """How to write a scene (docs/scene-guide.md, the same text the cloud
    serves): the whole guide, or one `## ` section by its id."""
    sections = [{"id": entry["id"], "title": entry["title"]} for entry in SCENE_GUIDE_SECTIONS]
    if not section:
        return {"guide": SCENE_GUIDE, "sections": sections}
    for entry in SCENE_GUIDE_SECTIONS:
        if entry["id"] == section:
            return {"guide": entry["text"], "sections": sections}
    raise HTTPException(
        status_code=404,
        detail=f"No section {section!r}; the sections are " + ", ".join(entry["id"] for entry in sections),
    )


@api_project.post("/apps/validate_source", response_model=ValidateSourceResponse)
async def validate_python_frame_source(data: ValidateSourceRequest):
    file = data.file
    source = data.source

    if file.endswith('.py'):
        errors = validate_python(source)
    elif file.endswith(('.js', '.ts', '.jsx', '.tsx')):
        # A 30 s subprocess, and on a cold cache a Nim build of the checker
        # under a lock: off the event loop.
        errors = await asyncio.to_thread(validate_js_source, file, source)
    elif file.endswith('.nim'):
        errors = [{"line": 1, "column": 1, "error": NIM_NOT_RUN_ERROR}]
    elif file.endswith('.json'):
        errors = validate_json(source)
    else:
        raise HTTPException(
            status_code=400,
            detail=f"Don't know how to validate files of this extension: {file}"
        )

    return {"errors": errors}


def validate_python(source: str):
    try:
        ast.parse(source)
        return []
    except SyntaxError as e:
        return [{"line": e.lineno, "column": e.offset, "error": str(e)}]


# Nim is no longer checked: FrameOS 2026.12.0 removed compiled scenes, so a
# .nim file is what the converter reads, never what a frame runs.
NIM_NOT_RUN_ERROR = (
    "FrameOS no longer runs Nim (compiled scenes were removed in 2026.12.0): "
    "convert this scene in the editor (Convert scene) or at https://scenes.frameos.net/nim-converter"
)


def validate_json(source: str):
    try:
        json.loads(source)
        return []
    except json.JSONDecodeError as e:
        return [{"line": e.lineno, "column": e.colno, "error": str(e)}]

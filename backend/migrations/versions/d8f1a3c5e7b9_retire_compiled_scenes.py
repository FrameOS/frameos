"""scenes: compiled scenes are gone (FrameOS 2026.12.0), every scene is interpreted

Revision ID: d8f1a3c5e7b9
Revises: f2a6c8e0b4d7
Create Date: 2026-12-04 12:00:00.000000

FrameOS 2026.12.0 builds no per-frame binary and compiles no scene: every
frame runs the released binary and every scene its interpreter
(docs/convergence-todo.md, "Delete the compiler"). For every frame's and
template's scenes:

- a converted scene (``settings.convertedFrom``) loses the Nim its JavaScript
  replaced (``data.code`` beside ``data.codeJS``; ``app.nim``/``config.nim``
  beside an app.ts/js/tsx/jsx);
- a scene stamped ``compiled`` is stamped ``interpreted``, and each node that
  carries Nim nothing runs gets ``data.needsConversion`` - the scene renders
  what the interpreter can, and the editor offers the converter. Its Nim
  stays: the converter needs it.

Every frame's ``rpios`` / ``buildroot`` settings also lose
``compilationMode`` (the release is the only installation mode left).

A frozen copy of ``retire_compiled_scene`` (app/utils/scene_execution.py),
which every ingest path keeps applying to scenes from older exports.
"""
from __future__ import annotations

from datetime import datetime, timezone

import sqlalchemy as sa
from alembic import op

# revision identifiers, used by Alembic.
revision = "d8f1a3c5e7b9"
down_revision = "f2a6c8e0b4d7"
branch_labels = None
depends_on = None

NIM_SOURCE_FILES = ("app.nim", "config.nim")
JS_SOURCE_FILES = ("app.ts", "app.js", "app.tsx", "app.jsx")
NEEDS_CONVERSION_REASON = (
    "Compiled scenes were removed in FrameOS 2026.12.0: convert this scene to run this node"
)


def _has_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _has_js_source(sources: dict) -> bool:
    return any(sources.get(name) is not None for name in JS_SOURCE_FILES)


def _sources_carry_nim(sources) -> bool:
    if not isinstance(sources, dict):
        return False
    if not any(_has_text(sources.get(name)) for name in NIM_SOURCE_FILES):
        return False
    return not _has_js_source(sources)


def _node_data(node: dict) -> dict:
    data = node.get("data")
    return data if isinstance(data, dict) else {}


def _node_carries_nim(node: dict, apps: dict) -> bool:
    node_type = node.get("type")
    data = _node_data(node)
    if node_type == "source":
        return True
    if node_type == "code":
        return _has_text(data.get("code")) and not _has_text(data.get("codeJS"))
    if node_type == "app":
        if _sources_carry_nim(data.get("sources")):
            return True
        keyword = data.get("keyword")
        scene_app = apps.get(keyword) if isinstance(keyword, str) else None
        return isinstance(scene_app, dict) and _sources_carry_nim(scene_app.get("sources"))
    return False


def _drop_nim_siblings(sources) -> bool:
    if not isinstance(sources, dict) or not _has_js_source(sources):
        return False
    changed = False
    for name in NIM_SOURCE_FILES:
        if name in sources:
            del sources[name]
            changed = True
    return changed


def retire_compiled_scene(scene, at: str) -> bool:
    if not isinstance(scene, dict):
        return False
    changed = False
    settings = scene.get("settings")
    if not isinstance(settings, dict):
        settings = {}
        scene["settings"] = settings
    apps = scene.get("apps") if isinstance(scene.get("apps"), dict) else {}
    nodes = [node for node in scene.get("nodes") or [] if isinstance(node, dict)]

    if isinstance(settings.get("convertedFrom"), dict):
        for app in apps.values():
            if isinstance(app, dict) and _drop_nim_siblings(app.get("sources")):
                changed = True
        for node in nodes:
            data = _node_data(node)
            if node.get("type") == "code" and _has_text(data.get("codeJS")) and "code" in data:
                del data["code"]
                changed = True
            elif node.get("type") == "app" and _drop_nim_siblings(data.get("sources")):
                changed = True

    if settings.get("execution") == "compiled":
        for node in nodes:
            if _node_carries_nim(node, apps):
                if not isinstance(node.get("data"), dict):
                    node["data"] = {}
                if not isinstance(node["data"].get("needsConversion"), dict):
                    node["data"]["needsConversion"] = {"reason": NEEDS_CONVERSION_REASON, "at": at}
                    changed = True

    if settings.get("execution") != "interpreted":
        settings["execution"] = "interpreted"
        changed = True
    return changed


def _retire(connection, table_name: str, id_type, at: str) -> None:
    table = sa.Table(
        table_name,
        sa.MetaData(),
        sa.Column("id", id_type, primary_key=True),
        sa.Column("scenes", sa.JSON()),
    )
    rows = connection.execute(sa.select(table.c.id, table.c.scenes)).all()
    for row_id, scenes in rows:
        if not isinstance(scenes, list):
            continue
        changed = False
        for scene in scenes:
            if retire_compiled_scene(scene, at):
                changed = True
        if changed:
            connection.execute(table.update().where(table.c.id == row_id).values(scenes=scenes))


def _drop_compilation_mode(connection) -> None:
    """The frame's installation mode (``rpios``/``buildroot``
    ``compilationMode``) chose between the release and a source build; only
    the release is left."""
    table = sa.Table(
        "frame",
        sa.MetaData(),
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("rpios", sa.JSON()),
        sa.Column("buildroot", sa.JSON()),
    )
    rows = connection.execute(sa.select(table.c.id, table.c.rpios, table.c.buildroot)).all()
    for row_id, rpios, buildroot in rows:
        values = {}
        for key, value in (("rpios", rpios), ("buildroot", buildroot)):
            if isinstance(value, dict) and "compilationMode" in value:
                values[key] = {k: v for k, v in value.items() if k != "compilationMode"}
        if values:
            connection.execute(table.update().where(table.c.id == row_id).values(**values))


def upgrade():
    connection = op.get_bind()
    at = datetime.now(timezone.utc).isoformat()
    _retire(connection, "frame", sa.Integer, at)
    # A template's id is a UUID string.
    _retire(connection, "template", sa.String(36), at)
    _drop_compilation_mode(connection)


def downgrade():
    pass

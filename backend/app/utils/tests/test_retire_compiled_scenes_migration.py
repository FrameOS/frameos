"""The d8f1a3c5e7b9 data migration: compiled scenes are gone (FrameOS
2026.12.0). Every frame's and template's scenes are stamped interpreted, the
Nim nothing runs is flagged for the converter and kept, the Nim a conversion
replaced is dropped, and the frames lose their installation mode. Its frozen
retire_compiled_scene must agree with the one every ingest path runs."""
from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.utils.scene_execution import NEEDS_CONVERSION_REASON, retire_compiled_scene

ROOT = Path(__file__).resolve().parents[4]
MIGRATION = ROOT / "backend" / "migrations" / "versions" / "d8f1a3c5e7b9_retire_compiled_scenes.py"
AT = "2026-12-04T12:00:00+00:00"


def _load_migration():
    spec = importlib.util.spec_from_file_location("retire_compiled_scenes_migration", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


migration = _load_migration()

NIM_APP = {"sources": {"app.nim": "proc run*() = discard", "config.json": "{}"}}
COMPILED = {
    "id": "compiled",
    "name": "Heat timer",
    "settings": {"execution": "compiled"},
    "apps": {"custom": NIM_APP},
    "nodes": [
        {"id": "app", "type": "app", "data": {"keyword": "custom"}},
        {"id": "code", "type": "code", "data": {"code": "1 + 1"}},
        {"id": "src", "type": "source"},
        {"id": "text", "type": "app", "data": {"keyword": "render/text"}},
    ],
}
CONVERTED = {
    "id": "converted",
    "settings": {"execution": "interpreted", "convertedFrom": {"execution": "compiled"}},
    "apps": {"custom": {"sources": {"app.nim": "x", "app.ts": "export function run() {}"}}},
    "nodes": [{"id": "code", "type": "code", "data": {"code": "1 + 1", "codeJS": "1 + 1"}}],
}
PLAIN = {"id": "plain", "nodes": []}


def _corpus() -> list[dict]:
    fixtures = json.loads((ROOT / "docs" / "scene-nim-fixtures.json").read_text(encoding="utf-8"))["scenes"]
    return [COMPILED, CONVERTED, PLAIN, {"settings": "junk"}, *[case["scene"] for case in fixtures]]


def test_the_frozen_copy_agrees_with_the_ingest_paths():
    from datetime import datetime

    now = datetime.fromisoformat(AT)
    for scene in _corpus():
        frozen = copy.deepcopy(scene)
        live = copy.deepcopy(scene)
        assert migration.retire_compiled_scene(frozen, AT) == retire_compiled_scene(live, now=now)
        assert frozen == live


def _run(frames: list[dict], templates: list[dict]):
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.execute(sa.text("CREATE TABLE frame (id INTEGER PRIMARY KEY, scenes JSON, rpios JSON, buildroot JSON)"))
        # As the real table: a template's id is a UUID string.
        connection.execute(sa.text("CREATE TABLE template (id VARCHAR(36) PRIMARY KEY, scenes JSON)"))
        for row in frames:
            connection.execute(
                sa.text("INSERT INTO frame (id, scenes, rpios, buildroot) VALUES (:id, :s, :r, :b)"),
                {
                    "id": row["id"],
                    "s": json.dumps(row.get("scenes")),
                    "r": json.dumps(row.get("rpios")),
                    "b": json.dumps(row.get("buildroot")),
                },
            )
        for row in templates:
            connection.execute(
                sa.text("INSERT INTO template (id, scenes) VALUES (:id, :s)"),
                {"id": row["id"], "s": json.dumps(row.get("scenes"))},
            )
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        stored_frames = connection.execute(sa.text("SELECT id, scenes, rpios, buildroot FROM frame ORDER BY id")).fetchall()
        stored_templates = connection.execute(sa.text("SELECT id, scenes FROM template ORDER BY id")).fetchall()
    return (
        {row.id: (json.loads(row.scenes), json.loads(row.rpios), json.loads(row.buildroot)) for row in stored_frames},
        {row.id: json.loads(row.scenes) for row in stored_templates},
    )


def test_upgrade_retires_frames_and_templates():
    frames, templates = _run(
        [
            {
                "id": 1,
                "scenes": [COMPILED, CONVERTED, PLAIN],
                "rpios": {"compilationMode": "static", "other": 1},
                "buildroot": {"platform": "raspberry-pi-64", "compilationMode": "precompiled"},
            },
            {"id": 2, "scenes": None, "rpios": None, "buildroot": None},
        ],
        [{"id": "0b9e7c1e-4d2a-4f57-9a43-2f1d5c3b8e10", "scenes": [COMPILED]}],
    )
    scenes, rpios, buildroot = frames[1]
    compiled, converted, plain = scenes
    assert {scene["settings"]["execution"] for scene in scenes} == {"interpreted"}
    flagged = {node["id"] for node in compiled["nodes"] if "needsConversion" in node.get("data", {})}
    assert flagged == {"app", "code", "src"}
    assert compiled["nodes"][1]["data"]["needsConversion"]["reason"] == NEEDS_CONVERSION_REASON
    assert compiled["nodes"][1]["data"]["code"] == "1 + 1"
    assert compiled["apps"]["custom"]["sources"]["app.nim"]
    assert converted["apps"]["custom"]["sources"] == {"app.ts": "export function run() {}"}
    assert converted["nodes"][0]["data"] == {"codeJS": "1 + 1"}
    assert plain["settings"] == {"execution": "interpreted"}
    assert rpios == {"other": 1}
    assert buildroot == {"platform": "raspberry-pi-64"}
    assert frames[2] == (None, None, None)
    template = templates["0b9e7c1e-4d2a-4f57-9a43-2f1d5c3b8e10"]
    assert template[0]["settings"]["execution"] == "interpreted"
    assert "needsConversion" in template[0]["nodes"][1]["data"]

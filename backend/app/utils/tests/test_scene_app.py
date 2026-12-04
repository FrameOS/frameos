"""docs/scene-app-fixtures.json, replayed against app/utils/scene_app.py."""

import copy
import json

import pytest

from app.utils.retired_apps import REPO_ROOT, scenes_for_runtime
from app.utils.scene_app import (
    FIRST_RUNTIME,
    collapse,
    expand,
    lower_scene_fields,
    scene_app_edges,
    scene_app_key,
    scene_app_nodes,
    scene_edges,
    scene_nodes,
    scenes_for_scene_app_runtime,
)

FIXTURES = json.loads((REPO_ROOT / "docs" / "scene-app-fixtures.json").read_text())


def test_first_runtime():
    assert FIRST_RUNTIME == FIXTURES["firstRuntime"]


def test_graph():
    graph = json.loads(json.dumps(FIXTURES["graph"]).replace("$app", "clockFace"))
    assert scene_app_nodes("clockFace") == graph["nodes"]
    assert scene_app_edges() == graph["edges"]


@pytest.mark.parametrize("case", FIXTURES["key"], ids=[case["name"] for case in FIXTURES["key"]])
def test_key(case):
    assert scene_app_key(case["scene"]) == case["app"]
    if case["app"]:
        assert scene_nodes(case["scene"]) == scene_app_nodes(case["app"])
        assert scene_edges(case["scene"]) == scene_app_edges()
        assert "app" not in expand(case["scene"])


@pytest.mark.parametrize("case", FIXTURES["collapse"], ids=[case["name"] for case in FIXTURES["collapse"]])
def test_collapse(case):
    original = copy.deepcopy(case["scene"])
    result = collapse(case["scene"])
    assert case["scene"] == original
    assert result == (case["result"] if case["result"] is not None else original)
    if case["result"] is not None:
        # Collapsed and expanded again, it is the canonical graph, and that
        # collapses to the same scene.
        assert collapse(expand(result)) == result


@pytest.mark.parametrize("case", FIXTURES["runtime"], ids=[case["name"] for case in FIXTURES["runtime"]])
def test_runtime(case):
    scenes = [copy.deepcopy(case["scene"])]
    assert scenes_for_scene_app_runtime(scenes, case["runtimeVersion"]) == [case["result"]]
    # The one path to a device does the same, and leaves what is stored alone.
    assert scenes_for_runtime(scenes, case["runtimeVersion"]) == [case["result"]]
    assert scenes == [case["scene"]]


@pytest.mark.parametrize("case", FIXTURES["fields"], ids=lambda case: case["name"])
def test_fields(case):
    stored = copy.deepcopy(case["scene"])
    assert scenes_for_scene_app_runtime([stored], case["runtimeVersion"]) == [case["result"]]
    assert scenes_for_runtime([stored], case["runtimeVersion"]) == [case["result"]]
    assert stored == case["scene"]
    if "app" not in case["scene"] and case["runtimeVersion"] == "2026.12.0":
        assert lower_scene_fields(copy.deepcopy(case["scene"])) == case["result"]

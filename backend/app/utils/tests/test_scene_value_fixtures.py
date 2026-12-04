"""Typed values in scenes.json (docs/greenfield.md step 1.3): the converter's
rule (frameos/tools/convert_scene_fields.py) replays docs/scene-value-fixtures.json,
as the SPA's frontend/src/utils/sceneValues.ts does."""

import copy
import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
FIXTURES = json.loads((ROOT / "docs" / "scene-value-fixtures.json").read_text())

_spec = importlib.util.spec_from_file_location("convert_scene_fields", ROOT / "frameos" / "tools" / "convert_scene_fields.py")
convert = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(convert)


@pytest.mark.parametrize("case", FIXTURES["value"], ids=lambda case: case["name"])
def test_value(case):
    result = convert.typed(case["in"], case["type"])
    assert result == case["out"] and type(result) is type(case["out"])


@pytest.mark.parametrize("case", FIXTURES["scene"], ids=lambda case: case["name"])
def test_scene(case):
    scene = copy.deepcopy(case["in"])
    convert.type_values(scene)
    assert json.dumps(scene, sort_keys=True) == json.dumps(case["out"], sort_keys=True)


def test_the_samples_are_typed():
    """Every sample's values are written typed: run the converter with --no-fields."""
    pending = []
    for path in sorted((ROOT / "repo" / "scenes").glob("**/scenes.json")):
        scenes = json.loads(path.read_text())
        for scene in scenes if isinstance(scenes, list) else []:
            if convert.type_values(scene):
                pending.append(str(path.relative_to(ROOT)))
                break
    assert pending == [], f"run python3 frameos/tools/convert_scene_fields.py: {pending[:5]}"

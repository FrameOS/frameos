"""Replays docs/scene-nim-fixtures.json: the one scene rule left after
compiled scenes were removed (FrameOS 2026.12.0). The cloud's runner is
cloud/apps/auth-web/src/test/shared-spa/scene-nim-fixtures.test.ts."""
import copy
import json
from pathlib import Path

import pytest

from app.utils.scene_execution import normalize_scene_execution, scene_carries_nim

FIXTURES = Path(__file__).resolve().parents[4] / "docs" / "scene-nim-fixtures.json"
CASES = json.loads(FIXTURES.read_text(encoding="utf-8"))["scenes"]


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_scene_nim_fixture(case):
    scene = case["scene"]
    assert scene_carries_nim(scene) is case["carriesNim"]
    normalized = copy.deepcopy(scene)
    normalize_scene_execution(normalized)
    assert normalized["settings"]["execution"] == case["execution"]


def test_the_corpus_covers_both_answers():
    assert any(case["carriesNim"] for case in CASES)
    assert any(not case["carriesNim"] for case in CASES)

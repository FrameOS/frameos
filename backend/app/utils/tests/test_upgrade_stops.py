"""docs/upgrade-stops-fixtures.json, replayed by the backend's port
(app/utils/upgrade_stops.py). The Nim runtime and the SPA/cloud replay it too."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from app.utils.upgrade_stops import (
    compiled_upgrade_stops,
    merge_upgrade_stops,
    next_upgrade_version,
    parse_upgrade_stops,
    upgrade_stops_between,
)
from app.utils.upgrade_stops_gen import UPGRADE_STOP_COMPONENTS

REPO_ROOT = Path(__file__).resolve().parents[4]
CONTRACT = json.loads((REPO_ROOT / "docs" / "upgrade-stops.json").read_text())
FIXTURES = json.loads((REPO_ROOT / "docs" / "upgrade-stops-fixtures.json").read_text())


def test_generated_copies_are_current():
    generator = REPO_ROOT / "frameos" / "tools" / "generate_upgrade_stops.py"
    result = subprocess.run(["python3", str(generator), "--check"], capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_compiled_table_is_the_contract():
    assert compiled_upgrade_stops() == parse_upgrade_stops(CONTRACT)
    assert list(UPGRADE_STOP_COMPONENTS) == list(CONTRACT["components"])


@pytest.mark.parametrize("case", FIXTURES["next"], ids=[case["name"] for case in FIXTURES["next"]])
def test_next(case):
    stops = parse_upgrade_stops({"stops": case["stops"]})
    assert next_upgrade_version(case["from"], case["to"], case["component"], stops) == case["next"]
    between = upgrade_stops_between(case["from"], case["to"], case["component"], stops)
    assert [stop["version"] for stop in between] == case["between"]


@pytest.mark.parametrize("case", FIXTURES["merge"], ids=[case["name"] for case in FIXTURES["merge"]])
def test_merge(case):
    a = parse_upgrade_stops({"stops": case["a"]})
    b = parse_upgrade_stops({"stops": case["b"]})
    assert merge_upgrade_stops(a, b) == case["merged"]


@pytest.mark.parametrize("case", FIXTURES["parse"], ids=[case["name"] for case in FIXTURES["parse"]])
def test_parse(case):
    assert parse_upgrade_stops(case["document"]) == case["stops"]

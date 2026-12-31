"""The fourth walker against the corpus the other three run."""
import json
from pathlib import Path

import pytest

from app.utils.cloud_frames_contract import check_contract_settings, check_verb, supports_setting, validate_rule

FIXTURES = json.loads((Path(__file__).resolve().parents[4] / "docs" / "cloud-frames-fixtures.json").read_text())


@pytest.mark.parametrize("case", FIXTURES["settings"], ids=lambda case: case["name"])
def test_settings_fixture(case):
    for profile, expected in case["expect"].items():
        assert (check_contract_settings(profile, case["settings"]) or "ok") == expected, profile


@pytest.mark.parametrize("case", FIXTURES["verbs"], ids=lambda case: case["name"])
def test_verb_fixture(case):
    # A payload check (`invalid_event`, `invalid_lan_access`) is the device's:
    # for the sender those verbs exist and need no scope.
    sender_tokens = {"unknown_verb", "unsupported_verb", "insufficient_scope"}
    expected = case["expect"] if case["expect"] in sender_tokens else ""
    assert check_verb("linux", case["type"], case.get("scopes", [])) == expected


def test_a_key_is_held_back_from_a_runtime_that_does_not_know_it():
    assert supports_setting("linux", "rotate", None)
    assert not supports_setting("linux", "volume", None)
    assert not supports_setting("linux", "volume", "2026.12.6")
    assert supports_setting("linux", "volume", "2026.12.7")
    assert not supports_setting("linux", "touch", "2099.1.1")


def test_python_traps():
    assert not validate_rule({"type": "int"}, True)
    assert not validate_rule({"type": "number"}, float("nan"))
    assert not validate_rule({"type": "string", "format": "html_hex_color"}, "#ffffff\n")

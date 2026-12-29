"""The backend's walker of the cloud verb contract.

docs/cloud-frames-contract.json says which `set_settings` keys a device takes,
from which firmware, with which values, and which verbs exist;
frameos/tools/generate_cloud_contract.py writes it into
cloud_frames_contract_gen.py. The Linux runtime (contract.nim), the ESP32
firmware (fos_cloud_contract.c) and the cloud (cloud-frames-contract.ts) walk
the same table, and docs/cloud-frames-fixtures.json holds all four to one
verdict per case (tests/test_cloud_frames_contract.py).
"""
from __future__ import annotations

import math
import re
from typing import Any

from app.utils.cloud_frames_contract_gen import CLOUD_FRAMES_CONTRACT
from app.utils.versions import version_tuple

LINUX_PROFILE = "linux"

_SETTINGS: dict[str, dict[str, Any]] = CLOUD_FRAMES_CONTRACT["settings"]
_VERBS: dict[str, dict[str, Any]] = {verb["type"]: verb for verb in CLOUD_FRAMES_CONTRACT["verbs"]}
_PATTERNS = {name: re.compile(CLOUD_FRAMES_CONTRACT["formats"][name]) for name in ("iana_zone", "html_hex_color", "driver_key")}


def _matches_format(name: str | None, value: str) -> bool:
    if name is None:
        return True
    if name == "gpio_label":
        return 1 <= len(value.strip()) <= 32 and ":" not in value and "\n" not in value
    # fullmatch: Python's `$` also matches before a trailing newline.
    return _PATTERNS[name].fullmatch(value) is not None


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _in_range(rule: dict[str, Any], value: float) -> bool:
    return not (("min" in rule and value < rule["min"]) or ("max" in rule and value > rule["max"]))


def validate_rule(rule: dict[str, Any], value: Any) -> bool:
    """Does `value` satisfy `rule`? Structure alone: the extra checks are
    validate_contract_setting's."""
    if "anyOf" in rule:
        return any(validate_rule(alternative, value) for alternative in rule["anyOf"])
    kind = rule.get("type")
    if kind == "bool":
        return isinstance(value, bool)
    if kind == "null":
        return value is None
    if kind == "int":
        return (
            isinstance(value, int)
            and not isinstance(value, bool)
            and _in_range(rule, value)
            and ("enum" not in rule or value in rule["enum"])
        )
    if kind == "number":
        return _is_number(value) and _in_range(rule, value)
    if kind == "string":
        return (
            isinstance(value, str)
            and rule.get("minLen", 0) <= len(value) <= rule.get("maxLen", len(value))
            and ("enum" not in rule or value in rule["enum"])
            and _matches_format(rule.get("format"), value)
        )
    if kind == "object":
        if not isinstance(value, dict) or len(value) < rule.get("minKeys", 0):
            return False
        keys = rule.get("keys") or {}
        for key, item in value.items():
            if key in keys:
                if not validate_rule(keys[key], item):
                    return False
            elif not rule.get("open"):
                return False
        return all(required in value for required in rule.get("required") or [])
    if kind == "array":
        return (
            isinstance(value, list)
            and len(value) <= rule.get("maxItems", len(value))
            and all(validate_rule(rule["items"], item) for item in value)
        )
    if kind == "map":
        return (
            isinstance(value, dict)
            and len(value) <= rule.get("maxEntries", len(value))
            and all(
                isinstance(key, str)
                and rule.get("keyMinLen", 0) <= len(key) <= rule.get("keyMaxLen", len(key))
                and validate_rule(rule["values"], item)
                for key, item in value.items()
            )
        )
    return False


def _extra_checks(key: str, value: Any) -> bool:
    """The contract's `extraChecks`: rules across fields, by hand in every walker."""
    if key == "palette":
        return "colorNames" not in value or len(value["colorNames"]) == len(value["colors"])
    if key == "gpio_buttons":
        pins = [button["pin"] for button in value]
        return len(pins) == len(set(pins))
    return True


def _profile_spec(key: str, profile: str) -> dict[str, Any] | None:
    return (_SETTINGS.get(key) or {}).get("profiles", {}).get(profile)


def validate_contract_setting(profile: str, key: str, value: Any) -> bool:
    """False too for a key the profile does not take at all."""
    spec = _profile_spec(key, profile)
    if spec is None:
        return False
    return validate_rule(spec.get("rule") or _SETTINGS[key]["rule"], value) and _extra_checks(key, value)


def check_contract_settings(profile: str, settings: Any) -> str:
    """The verdict a device gives a whole push: "" or its error token. One
    unknown key or one bad value refuses everything."""
    if not isinstance(settings, dict) or not settings:
        return "invalid_settings"
    if any(_profile_spec(key, profile) is None for key in settings):
        return "setting_not_allowed"
    for key, value in settings.items():
        companion = _SETTINGS[key].get("companion")
        if not validate_contract_setting(profile, key, value) or (companion and companion not in settings):
            return "invalid_settings"
    return ""


def supports_setting(profile: str, key: str, frameos_version: str | None) -> bool:
    """Whether a frame on this FrameOS knows the key: a device refuses the
    whole push for one it does not, so it is not sent. An unknown version
    gets the keys every version has."""
    spec = _profile_spec(key, profile)
    if spec is None:
        return False
    if spec.get("since") is None:
        return True
    reported, since = version_tuple(frameos_version), version_tuple(spec["since"])
    return reported is not None and since is not None and reported >= since


def check_verb(profile: str, verb: str, scopes: list[str]) -> str:
    """"" when a provider may send `verb` to a link that holds `scopes`, else
    the token the device would answer with."""
    spec = _VERBS.get(verb)
    if spec is None:
        return "unknown_verb"
    if profile not in spec["profiles"]:
        return "unsupported_verb"
    if spec["scope"] and spec["scope"] not in scopes:
        return "insufficient_scope"
    return ""


def contract_limit(name: str, profile: str) -> int:
    return int(CLOUD_FRAMES_CONTRACT["limits"][name][profile])

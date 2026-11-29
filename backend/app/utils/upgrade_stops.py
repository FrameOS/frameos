"""Required upgrade stops (docs/upgrade-stops.md): releases nothing may be
upgraded past without having run them first.

The table is docs/upgrade-stops.json, generated into upgrade_stops_gen.py:
what this backend knew when it was built. Whatever picks a release newer than
this backend (the ESP32 OTA manifest relays GitHub's latest) also reads the
latest release's `upgrade-stops.json` asset and merges it in
(app/api/firmware_release.py `latest_release_upgrade_stops`), so a stop
declared after this backend was built still holds.

The rules are pinned by docs/upgrade-stops-fixtures.json, which the Nim
runtime (frameos/upgrade_stops.nim) and the SPA/cloud
(frontend/src/utils/upgradeStops.ts) replay too.
"""
from __future__ import annotations

from typing import Any, Iterable, TypedDict

from app.utils.upgrade_stops_gen import UPGRADE_STOPS


class UpgradeStop(TypedDict):
    version: str
    components: list[str]
    reason: str


# The version a backend database with no version history is treated as:
# older than every stop, so it passes through each one (docs/upgrade-stops.md
# "The backend's database").
BEFORE_ANY_RELEASE = "0.0.0"


def normalize_version(value: Any) -> str | None:
    """``"v2026.9.3+ced9"`` -> ``"2026.9.3"``; ``None`` for anything that is
    not dotted numbers (a developer's build, "unknown", "")."""
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if cleaned.startswith("v"):
        cleaned = cleaned[1:]
    cleaned = cleaned.split("+", 1)[0]
    if not cleaned:
        return None
    parts = cleaned.split(".")
    if not all(part.isdigit() for part in parts):
        return None
    return ".".join(str(int(part)) for part in parts)


def _key(version: str) -> tuple[int, ...]:
    parts = [int(part) for part in version.split(".")]
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def compare_versions(left: str, right: str) -> int:
    a, b = _key(left), _key(right)
    width = max(len(a), len(b))
    a = a + (0,) * (width - len(a))
    b = b + (0,) * (width - len(b))
    return (a > b) - (a < b)


def parse_upgrade_stops(document: Any) -> list[UpgradeStop]:
    """The stops of an upgrade-stops.json document, normalized and oldest
    first. What is not a stop is left out, never an error: the document may
    come from a newer release than this code."""
    if not isinstance(document, dict):
        return []
    raw = document.get("stops")
    if not isinstance(raw, list):
        return []
    stops: list[UpgradeStop] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        version = normalize_version(entry.get("version"))
        components = entry.get("components")
        if version is None or not isinstance(components, list):
            continue
        names = sorted({name for name in components if isinstance(name, str) and name})
        if not names:
            continue
        reason = entry.get("reason")
        stops.append({"version": version, "components": names, "reason": reason if isinstance(reason, str) else ""})
    return merge_upgrade_stops(stops, [])


def merge_upgrade_stops(first: Iterable[UpgradeStop], second: Iterable[UpgradeStop]) -> list[UpgradeStop]:
    """Both tables in one, by version: a version in both gets the components
    of both and the first's reason (the second's when the first has none)."""
    merged: dict[str, UpgradeStop] = {}
    for stop in [*first, *second]:
        version = stop["version"]
        known = merged.get(version)
        if known is None:
            merged[version] = {
                "version": version,
                "components": sorted(set(stop["components"])),
                "reason": stop["reason"],
            }
            continue
        known["components"] = sorted(set(known["components"]) | set(stop["components"]))
        if not known["reason"]:
            known["reason"] = stop["reason"]
    return sorted(merged.values(), key=lambda stop: _key(stop["version"]))


def compiled_upgrade_stops() -> list[UpgradeStop]:
    return parse_upgrade_stops({"stops": UPGRADE_STOPS})


def upgrade_stops_between(
    current: Any, target: Any, component: str, stops: Iterable[UpgradeStop] | None = None
) -> list[UpgradeStop]:
    """The stops of `component` strictly between `current` and `target`,
    oldest first: each must run before the next one, and the last before
    `target`. None when either is no release number, or it is no upgrade."""
    current_version = normalize_version(current)
    target_version = normalize_version(target)
    if current_version is None or target_version is None:
        return []
    if compare_versions(target_version, current_version) <= 0:
        return []
    table = compiled_upgrade_stops() if stops is None else merge_upgrade_stops(stops, [])
    return [
        stop
        for stop in table
        if component in stop["components"]
        and compare_versions(current_version, stop["version"]) < 0
        and compare_versions(stop["version"], target_version) < 0
    ]


def next_upgrade_version(
    current: Any, target: Any, component: str, stops: Iterable[UpgradeStop] | None = None
) -> Any:
    """The release to install next on the way from `current` to `target`:
    the oldest stop between them, else `target` itself, as given."""
    between = upgrade_stops_between(current, target, component, stops)
    return between[0]["version"] if between else target


def upgrade_step(
    current: Any, target: Any, component: str, stops: Iterable[UpgradeStop] | None = None
) -> dict[str, Any]:
    """What an API says about one update: ``next`` (the release an update
    installs now), ``target`` and the ``stops`` still ahead (each its version
    and reason). The SPA reads it as ``{next_version, latest_version,
    upgrade_stops}`` — docs/upgrade-stops.md "What the planes report"."""
    between = upgrade_stops_between(current, target, component, stops)
    return {
        "next": between[0]["version"] if between else target,
        "target": target,
        "stops": [{"version": stop["version"], "reason": stop["reason"]} for stop in between],
    }


def linux_deploy_upgrade_stop(
    frame_version: Any, backend_version: Any, stops: Iterable[UpgradeStop] | None = None
) -> dict[str, str] | None:
    """The required stop a backend's full deploy of `backend_version` to a
    Linux frame running `frame_version` would skip, as ``{version, reason,
    message}``, or None. The deploy installs this backend's own release and
    no other, so it waits; the frame's own FrameOS update stops there."""
    between = upgrade_stops_between(frame_version, backend_version, "linux", stops)
    if not between:
        return None
    stop = between[0]
    target = normalize_version(backend_version)
    message = (
        f"This frame runs FrameOS {normalize_version(frame_version)}. FrameOS {stop['version']} has to run on it "
        f"before FrameOS {target} can."
    )
    if stop["reason"].strip():
        message += f" {stop['reason'].strip()}"
    message += (
        f" A full deploy installs {target}, so it waits: update FrameOS on the frame first (its own update "
        f"installs {stop['version']} before anything newer), then deploy again."
    )
    return {"version": stop["version"], "reason": stop["reason"], "message": message}

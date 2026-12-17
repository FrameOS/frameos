"""The data migrations that follow the button standard: a frame whose stored
event map is still the one the standard gave its board gets today's, where the
standard changed (a7e3c5d9f1b4: no second Home key, the XTEINK X4 Pro's page
keys and light; b4d9f2a6e8c1: its Home key only ever goes home); any other map,
and any other board, stays as it is."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS

ROOT = Path(__file__).resolve().parents[4]
VERSIONS = ROOT / "backend" / "migrations" / "versions"


def _load_migration(name: str):
    spec = importlib.util.spec_from_file_location(name, VERSIONS / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


migration = _load_migration("a7e3c5d9f1b4_home_key_and_light_maps")
home_stays = _load_migration("b4d9f2a6e8c1_x4_pro_home_key_stays")
NEW = {key: preset.get("eventMap") for key, preset in EMBEDDED_HARDWARE_PRESETS.items()}


def _frames(rows: list[dict], migration=migration) -> dict[int, object]:
    """Run upgrade() against a SQLite `frame` table holding these rows, and
    hand back every row's event map after it."""
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.execute(
            sa.text("CREATE TABLE frame (id INTEGER PRIMARY KEY, embedded JSON, device_config JSON, event_map JSON)")
        )
        for row in rows:
            connection.execute(
                sa.text("INSERT INTO frame (id, embedded, device_config, event_map) VALUES (:id, :e, :d, :m)"),
                {
                    "id": row["id"],
                    "e": json.dumps(row.get("embedded")),
                    "d": json.dumps(row.get("device_config")),
                    "m": None if row.get("event_map") is None else json.dumps(row["event_map"]),
                },
            )
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        stored = connection.execute(sa.text("SELECT id, event_map FROM frame ORDER BY id")).fetchall()
    return {row.id: None if row.event_map is None else json.loads(row.event_map) for row in stored}


def _without(rules: list[dict], *gone: dict) -> list[dict]:
    assert all(rule in rules for rule in gone)
    return [rule for rule in rules if rule not in gone]


def _held(match: dict, emit: str, as_: dict | None = None) -> dict:
    return {"event": "button", "match": {**match, "action": "longPress"}, "emit": emit, "as": as_ or {}}


def _home(as_: dict) -> dict:
    return {"event": "button", "match": {"label": "HOME", "action": "press"}, "emit": "sceneSwitcher", "as": as_}


def test_the_new_maps_are_the_old_ones_without_a_second_home_key():
    for preset, action in (("elecrow_crowpanel_5in79", "OK"), ("pimoroni_inky_frame_4", "A")):
        assert NEW[preset] == _without(
            migration.OLD_PRESET_MAPS[preset], _held({"label": action}, "sceneSwitcher")
        )


def test_the_x4_pro_keeps_its_page_keys_for_the_scene_and_gets_its_light():
    light = {"event": "button", "match": {"label": "LEFT+RIGHT", "action": "press"}, "emit": "toggleLight", "as": {}}
    # The lock is drawn beside the keys, above the middle of the glass.
    old_lock, lock = (_held({"label": "LEFT+RIGHT"}, "screenLock", {"keys": [[x, 1], [x, 0]]}) for x in (0.5, 0.32))
    old_home, home = _home({}), _home({"stay": True})
    assert _without(NEW["xteink_x4_pro"], home, light, lock) == _without(
        migration.OLD_PRESET_MAPS["xteink_x4_pro"],
        old_home,
        old_lock,
        _held({"label": "POWER"}, "sceneSwitcher"),
        _held({"role": "prev"}, "setCurrentScene", {"direction": "prev"}),
        _held({"role": "next"}, "setCurrentScene", {"direction": "next"}),
    )


def test_the_x4_pro_s_home_key_only_ever_goes_home():
    old = home_stays.OLD_PRESET_MAPS["xteink_x4_pro"]
    assert NEW["xteink_x4_pro"] == [_home({"stay": True}) if rule == _home({}) else rule for rule in old]
    assert _home({}) in old


@pytest.mark.parametrize("migration", [migration, home_stays], ids=["a7e3c5d9f1b4", "b4d9f2a6e8c1"])
def test_upgrade_moves_every_frame_still_on_its_preset_s_old_map_and_keeps_the_rest(migration):
    for preset, old in migration.OLD_PRESET_MAPS.items():
        after = _frames([
            {"id": 1, "embedded": {"hardwarePreset": preset}, "event_map": old},
            {"id": 2, "embedded": {"hardwarePreset": preset}, "event_map": old[:-1]},
            {"id": 3, "device_config": {"hardware_preset": preset.replace("_", "-")}, "event_map": old},
            {"id": 4, "embedded": {"hardwarePreset": "seeed_reterminal_sticky"}, "event_map": old},
            {"id": 5, "embedded": {"hardwarePreset": preset}, "event_map": None},
        ], migration)
        assert after == {1: NEW[preset], 2: old[:-1], 3: NEW[preset], 4: old, 5: None}, preset

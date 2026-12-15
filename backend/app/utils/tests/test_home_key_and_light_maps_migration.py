"""The a7e3c5d9f1b4 data migration: a frame whose stored event map is still the
one the button standard gave its board gets today's, where the standard
changed (no second Home key, the XTEINK X4 Pro's page keys and light); any
other map, and any other board, stays as it is."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS

ROOT = Path(__file__).resolve().parents[4]
MIGRATION = ROOT / "backend" / "migrations" / "versions" / "a7e3c5d9f1b4_home_key_and_light_maps.py"


def _load_migration():
    spec = importlib.util.spec_from_file_location("home_key_and_light_maps_migration", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


migration = _load_migration()
NEW = {key: preset.get("eventMap") for key, preset in EMBEDDED_HARDWARE_PRESETS.items()}


def _frames(rows: list[dict]) -> dict[int, object]:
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


def test_the_new_maps_are_the_old_ones_without_a_second_home_key():
    for preset, action in (("elecrow_crowpanel_5in79", "OK"), ("pimoroni_inky_frame_4", "A")):
        assert NEW[preset] == _without(
            migration.OLD_PRESET_MAPS[preset], _held({"label": action}, "sceneSwitcher")
        )


def test_the_x4_pro_keeps_its_page_keys_for_the_scene_and_gets_its_light():
    light = {"event": "button", "match": {"label": "LEFT+RIGHT", "action": "press"}, "emit": "toggleLight", "as": {}}
    # The lock is drawn beside the keys, above the middle of the glass.
    old_lock, lock = (_held({"label": "LEFT+RIGHT"}, "screenLock", {"keys": [[x, 1], [x, 0]]}) for x in (0.5, 0.32))
    assert _without(NEW["xteink_x4_pro"], light, lock) == _without(
        migration.OLD_PRESET_MAPS["xteink_x4_pro"],
        old_lock,
        _held({"label": "POWER"}, "sceneSwitcher"),
        _held({"role": "prev"}, "setCurrentScene", {"direction": "prev"}),
        _held({"role": "next"}, "setCurrentScene", {"direction": "next"}),
    )


def test_upgrade_moves_every_frame_still_on_its_preset_s_old_map_and_keeps_the_rest():
    for preset, old in migration.OLD_PRESET_MAPS.items():
        after = _frames([
            {"id": 1, "embedded": {"hardwarePreset": preset}, "event_map": old},
            {"id": 2, "embedded": {"hardwarePreset": preset}, "event_map": old[:-1]},
            {"id": 3, "device_config": {"hardware_preset": preset.replace("_", "-")}, "event_map": old},
            {"id": 4, "embedded": {"hardwarePreset": "seeed_reterminal_sticky"}, "event_map": old},
            {"id": 5, "embedded": {"hardwarePreset": preset}, "event_map": None},
        ])
        assert after == {1: NEW[preset], 2: old[:-1], 3: NEW[preset], 4: old, 5: None}, preset

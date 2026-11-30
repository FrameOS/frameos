"""The f2a6c8e0b4d7 data migration: a frame whose stored event map is its
preset's map as the button standard made it before the swipe down from the
top opened the frame page (docs/buttons.md) gets the new map; a map anyone
changed stays."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS

ROOT = Path(__file__).resolve().parents[4]
MIGRATION = ROOT / "backend" / "migrations" / "versions" / "f2a6c8e0b4d7_swipe_down_frame_settings.py"


def _load_migration():
    spec = importlib.util.spec_from_file_location("swipe_down_frame_settings_migration", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


migration = _load_migration()


def _frames(rows: list[dict]) -> dict[int, object]:
    engine = sa.create_engine("sqlite:///:memory:")
    with engine.begin() as connection:
        connection.execute(
            sa.text("CREATE TABLE frame (id INTEGER PRIMARY KEY, embedded JSON, device_config JSON, event_map JSON)")
        )
        for row in rows:
            connection.execute(
                sa.text(
                    "INSERT INTO frame (id, embedded, device_config, event_map)"
                    " VALUES (:id, :embedded, :device_config, :event_map)"
                ),
                {
                    "id": row["id"],
                    **{
                        key: None if row.get(key) is None else json.dumps(row[key])
                        for key in ("embedded", "device_config", "event_map")
                    },
                },
            )
        with Operations.context(MigrationContext.configure(connection)):
            migration.upgrade()
        stored = connection.execute(sa.text("SELECT id, event_map FROM frame ORDER BY id")).fetchall()
    return {row.id: None if row.event_map is None else json.loads(row.event_map) for row in stored}


def _new(preset: str) -> list[dict]:
    return EMBEDDED_HARDWARE_PRESETS[preset]["eventMap"]


def _old(preset: str) -> list[dict]:
    return [migration.OLD_SWIPE if rule == migration.NEW_SWIPE else rule for rule in _new(preset)]


def test_every_touch_preset_swipes_down_to_the_frame_page():
    touch = [key for key, preset in EMBEDDED_HARDWARE_PRESETS.items() if preset.get("touchPins")]
    assert touch
    for key in touch:
        assert migration.NEW_SWIPE in _new(key), key
        assert migration.OLD_SWIPE not in _new(key), key


def test_upgrade_moves_the_standard_s_map_and_keeps_what_anyone_changed():
    sensecap = "seeed_sensecap_indicator_d1"
    changed = [dict(rule) for rule in _old(sensecap)[:-1]] + [migration.OLD_SWIPE]
    after = _frames([
        {"id": 1, "embedded": {"hardwarePreset": sensecap}, "event_map": _old(sensecap)},
        # The owner's own map that happens to hold the old swipe: theirs.
        {"id": 2, "embedded": {"hardwarePreset": sensecap}, "event_map": changed[1:]},
        {"id": 3, "embedded": {"hardwarePreset": sensecap}, "event_map": None},
        {"id": 4, "embedded": {"hardwarePreset": sensecap}, "event_map": []},
        # Already new.
        {"id": 5, "embedded": {"hardwarePreset": sensecap}, "event_map": _new(sensecap)},
        # A board with no glass, and a frame with no preset.
        {"id": 6, "device_config": {"hardware_preset": "Seeed-Reterminal-E1004"},
         "event_map": _new("seeed_reterminal_e1004")},
        {"id": 7, "embedded": {}, "event_map": _old(sensecap)},
    ])
    assert after[1] == _new(sensecap)
    assert after[2] == changed[1:]
    assert after[3] is None
    assert after[4] == []
    assert after[5] == _new(sensecap)
    assert after[6] == _new("seeed_reterminal_e1004")
    assert after[7] == _old(sensecap)

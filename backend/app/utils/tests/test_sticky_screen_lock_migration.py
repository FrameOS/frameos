"""The e4c2a8f6b1d3 data migration: a reTerminal Sticky whose stored event map
is still the one the button standard gave it gets the preset's map with the
screen lock (docs/buttons.md "The screen lock"); any other map, and any other
board, stays as it is."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS

ROOT = Path(__file__).resolve().parents[4]
MIGRATION = ROOT / "backend" / "migrations" / "versions" / "e4c2a8f6b1d3_sticky_screen_lock.py"


def _load_migration():
    spec = importlib.util.spec_from_file_location("sticky_screen_lock_migration", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


migration = _load_migration()
NEW = EMBEDDED_HARDWARE_PRESETS["seeed_reterminal_sticky"]["eventMap"]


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


def test_the_new_map_is_the_old_one_with_the_lock_for_the_pair_back():
    # The pair of keys was Back (pressed) and Home (held); now it is the lock.
    pair_back = [rule for rule in migration.OLD_STICKY_MAP if rule["match"].get("role") == "back"]
    assert len(pair_back) == 2
    # And since f2a6c8e0b4d7 the swipe down opens the frame page (`{page: "frame"}`).
    old_swipe = {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {}}
    new_swipe = {**old_swipe, "as": {"page": "frame"}}
    assert [rule for rule in NEW if rule["emit"] != "screenLock"] == [
        new_swipe if rule == old_swipe else rule for rule in migration.OLD_STICKY_MAP if rule not in pair_back
    ]
    assert [rule["emit"] for rule in NEW].count("screenLock") == 1


def test_upgrade_gives_a_sticky_on_the_standard_s_map_the_lock_and_keeps_everything_else():
    old = migration.OLD_STICKY_MAP
    changed = old[:-1]
    sticky = {"hardwarePreset": "seeed_reterminal_sticky"}
    after = _frames([
        {"id": 1, "embedded": sticky, "event_map": old},
        {"id": 2, "embedded": sticky, "event_map": changed},
        {"id": 3, "device_config": {"hardware_preset": "seeed-reterminal-sticky"}, "event_map": old},
        {"id": 4, "embedded": {"hardwarePreset": "seeed_reterminal_e1002"}, "event_map": old},
        {"id": 5, "embedded": sticky, "event_map": None},
    ])
    assert after[1] == NEW
    assert after[2] == changed
    assert after[3] == NEW
    assert after[4] == old
    assert after[5] is None

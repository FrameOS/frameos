"""frames: a swipe down from the top opens the frame's settings (docs/buttons.md)

Revision ID: f2a6c8e0b4d7
Revises: e4c2a8f6b1d3
Create Date: 2026-11-30 12:00:00.000000

The button standard's swipe down from the top emits `sceneSettings {page:
"frame"}` now: the frame page, whose first row ("Current scene") is the
scene's settings. A frame whose stored map is still its preset's map as the
standard made it before (the same rules with the old swipe, `sceneSettings`
with nothing in `as`) gets the new one. A map anyone changed stays as it is.
"""
import json

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = 'f2a6c8e0b4d7'
down_revision = 'e4c2a8f6b1d3'
branch_labels = None
depends_on = None


PRESET_KEYS = ("hardwarePreset", "hardware_preset", "boardPreset", "board_preset")
OLD_SWIPE = {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {}}
NEW_SWIPE = {"event": "edgeSwipe", "match": {"edge": "top"}, "emit": "sceneSettings", "as": {"page": "frame"}}


def _json(value):
    if isinstance(value, str):
        try:
            return json.loads(value)
        except ValueError:
            return None
    return value


def _preset_of(*sources) -> str:
    """The frame's embedded hardware preset, the way embedded_firmware.py reads it."""
    for source in sources:
        source = _json(source)
        if isinstance(source, dict):
            for key in PRESET_KEYS:
                if key in source:
                    return str(source.get(key) or "").strip().replace("-", "_").replace(".", "_").lower()
    return ""


def upgrade():
    from app.tasks.embedded_firmware import EMBEDDED_HARDWARE_PRESETS

    connection = op.get_bind()
    table = sa.Table(
        "frame",
        sa.MetaData(),
        sa.Column("id", sa.Integer, primary_key=True),
        sa.Column("embedded", sa.JSON()),
        sa.Column("device_config", sa.JSON()),
        sa.Column("event_map", sa.JSON()),
    )
    rows = connection.execute(
        sa.select(table.c.id, table.c.embedded, table.c.device_config, table.c.event_map)
    ).fetchall()
    for row in rows:
        new = (EMBEDDED_HARDWARE_PRESETS.get(_preset_of(row.embedded, row.device_config)) or {}).get("eventMap")
        if not isinstance(new, list) or NEW_SWIPE not in new:
            continue
        old = [OLD_SWIPE if rule == NEW_SWIPE else rule for rule in new]
        if _json(row.event_map) != old:
            continue
        connection.execute(table.update().where(table.c.id == row.id).values(event_map=json.loads(json.dumps(new))))


def downgrade():
    # The new maps are the presets' own from here on; nothing to put back.
    pass

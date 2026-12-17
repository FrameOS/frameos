"""frames: the XTEINK X4 Pro's Home key only ever goes home (docs/buttons.md)

Revision ID: b4d9f2a6e8c1
Revises: a7e3c5d9f1b4
Create Date: 2026-12-17 02:30:00.000000

Its Home pad is easily touched twice, and the second touch closed the scene
list the first had opened: its rule is `sceneSwitcher {stay: true}` now, the
list from anywhere and nothing once it shows. A frame whose stored map is still
its preset's map as it was (OLD_PRESET_MAPS, frozen here) gets the new one; a
map anyone changed stays as it is. Firmware from before `stay` reads the rule
as the one it was.
"""
import json

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = 'b4d9f2a6e8c1'
down_revision = 'a7e3c5d9f1b4'
branch_labels = None
depends_on = None


PRESET_KEYS = ("hardwarePreset", "hardware_preset", "boardPreset", "board_preset")
OLD_PRESET_MAPS = {
    "xteink_x4_pro": json.loads('[{"event":"button","match":{"label":"HOME","action":"press"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"HOME","action":"longPress"},"emit":"sceneSettings","as":{}},{"event":"button","match":{"label":"LEFT+RIGHT","action":"press"},"emit":"toggleLight","as":{}},{"event":"button","match":{"label":"LEFT+RIGHT","action":"longPress"},"emit":"screenLock","as":{"keys":[[0.32,1],[0.32,0]]}},{"event":"edgeSwipe","match":{"edge":"right"},"emit":"forward","as":{}},{"event":"edgeSwipe","match":{"edge":"left"},"emit":"back","as":{}},{"event":"edgeSwipe","match":{"edge":"bottom"},"emit":"sceneSwitcher","as":{}},{"event":"edgeSwipe","match":{"edge":"top"},"emit":"sceneSettings","as":{"page":"frame"}}]'),
}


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
    rows = connection.execute(sa.select(table.c.id, table.c.embedded, table.c.device_config, table.c.event_map)).fetchall()
    for row in rows:
        preset = _preset_of(row.embedded, row.device_config)
        if preset not in OLD_PRESET_MAPS or _json(row.event_map) != OLD_PRESET_MAPS[preset]:
            continue
        new = EMBEDDED_HARDWARE_PRESETS[preset]["eventMap"]
        connection.execute(table.update().where(table.c.id == row.id).values(event_map=json.loads(json.dumps(new))))


def downgrade():
    # The new map is the preset's own from here on; nothing to put back.
    pass

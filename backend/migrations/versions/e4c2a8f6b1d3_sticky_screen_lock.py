"""frames: the reTerminal Sticky's screen lock (docs/buttons.md "The screen lock")

Revision ID: e4c2a8f6b1d3
Revises: e4b2c6d8f0a1
Create Date: 2026-11-29 12:00:00.000000

The Sticky's preset map: UP and DOWN held together lock the screen and
unlock it (`screenLock`), and no pair of keys is Back (pressed) or Home
(held) any more: the glass has the swipes for those. A Sticky whose stored map is still the
preset's map as the button standard made it (OLD_STICKY_MAP, frozen here)
gets the new one; a map anyone changed stays as it is. On firmware from
before the lock no pair of keys does anything, and the rest of the map runs
as before.
"""
import json

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = 'e4c2a8f6b1d3'
down_revision = 'e4b2c6d8f0a1'
branch_labels = None
depends_on = None


PRESET = "seeed_reterminal_sticky"
PRESET_KEYS = ("hardwarePreset", "hardware_preset", "boardPreset", "board_preset")
OLD_STICKY_MAP = json.loads('[{"event":"button","match":{"label":"AI","action":"longPress"},"emit":"voiceChat","as":{}},{"event":"button","match":{"role":"prev","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"prev"}},{"event":"button","match":{"role":"next","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"next"}},{"event":"button","match":{"role":"back","action":"press"},"emit":"back","as":{}},{"event":"button","match":{"role":"back","action":"longPress"},"emit":"sceneSwitcher","as":{}},{"event":"edgeSwipe","match":{"edge":"right"},"emit":"forward","as":{}},{"event":"edgeSwipe","match":{"edge":"left"},"emit":"back","as":{}},{"event":"edgeSwipe","match":{"edge":"bottom"},"emit":"sceneSwitcher","as":{}},{"event":"edgeSwipe","match":{"edge":"top"},"emit":"sceneSettings","as":{}}]')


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
    new = EMBEDDED_HARDWARE_PRESETS[PRESET]["eventMap"]
    rows = connection.execute(sa.select(table.c.id, table.c.embedded, table.c.device_config, table.c.event_map)).fetchall()
    for row in rows:
        if _preset_of(row.embedded, row.device_config) != PRESET or _json(row.event_map) != OLD_STICKY_MAP:
            continue
        connection.execute(table.update().where(table.c.id == row.id).values(event_map=json.loads(json.dumps(new))))


def downgrade():
    # The new map is the preset's own from here on; nothing to put back.
    pass

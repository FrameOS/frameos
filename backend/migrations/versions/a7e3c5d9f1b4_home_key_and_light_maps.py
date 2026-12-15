"""frames: no second Home key, and the X4 Pro's light (docs/buttons.md)

Revision ID: a7e3c5d9f1b4
Revises: f3b8d2a6c9e1
Create Date: 2026-12-15 12:00:00.000000

The button standard changed for the boards with a Home key and no microphone
(the XTEINK X4 Pro, the CrowPanel e-papers, the Inky Frames): their Action key
held is no longer the scene list, which their Home key is. On the X4 Pro LEFT
and RIGHT held alone stay the scene's, and pressed together turn its light off
and on (`toggleLight`); the lock screen's tabs stand beside them, higher than
they were drawn. A frame whose stored map is still its preset's map as
it was (OLD_PRESET_MAPS, frozen here) gets the new one; a map anyone changed
stays as it is. On firmware from before `toggleLight` that press does nothing,
and the rest of the map runs as before.
"""
import json

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = 'a7e3c5d9f1b4'
down_revision = 'f3b8d2a6c9e1'
branch_labels = None
depends_on = None


PRESET_KEYS = ("hardwarePreset", "hardware_preset", "boardPreset", "board_preset")
OLD_X4_PRO_MAP = json.loads('[{"event":"button","match":{"label":"POWER","action":"longPress"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"HOME","action":"press"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"HOME","action":"longPress"},"emit":"sceneSettings","as":{}},{"event":"button","match":{"role":"prev","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"prev"}},{"event":"button","match":{"role":"next","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"next"}},{"event":"button","match":{"label":"LEFT+RIGHT","action":"longPress"},"emit":"screenLock","as":{"keys":[[0.5,1],[0.5,0]]}},{"event":"edgeSwipe","match":{"edge":"right"},"emit":"forward","as":{}},{"event":"edgeSwipe","match":{"edge":"left"},"emit":"back","as":{}},{"event":"edgeSwipe","match":{"edge":"bottom"},"emit":"sceneSwitcher","as":{}},{"event":"edgeSwipe","match":{"edge":"top"},"emit":"sceneSettings","as":{"page":"frame"}}]')
OLD_CROWPANEL_MAP = json.loads('[{"event":"button","match":{"label":"HOME","action":"press"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"HOME","action":"longPress"},"emit":"sceneSettings","as":{}},{"event":"button","match":{"label":"EXIT","action":"press"},"emit":"back","as":{}},{"event":"button","match":{"label":"EXIT","action":"longPress"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"OK","action":"longPress"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"role":"prev","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"prev"}},{"event":"button","match":{"role":"next","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"next"}}]')
OLD_INKY_FRAME_MAP = json.loads('[{"event":"button","match":{"label":"A","action":"longPress"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"D","action":"press"},"emit":"back","as":{}},{"event":"button","match":{"label":"D","action":"longPress"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"E","action":"press"},"emit":"sceneSwitcher","as":{}},{"event":"button","match":{"label":"E","action":"longPress"},"emit":"sceneSettings","as":{}},{"event":"button","match":{"role":"prev","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"prev"}},{"event":"button","match":{"role":"next","action":"longPress"},"emit":"setCurrentScene","as":{"direction":"next"}}]')
OLD_PRESET_MAPS = {
    "xteink_x4_pro": OLD_X4_PRO_MAP,
    "elecrow_crowpanel_5in79": OLD_CROWPANEL_MAP,
    "elecrow_crowpanel_epd_4in2": OLD_CROWPANEL_MAP,
    "pimoroni_inky_frame_4": OLD_INKY_FRAME_MAP,
    "pimoroni_inky_frame_5_7": OLD_INKY_FRAME_MAP,
    "pimoroni_inky_frame_7_3": OLD_INKY_FRAME_MAP,
    "pimoroni_inky_frame_7_3_pico2": OLD_INKY_FRAME_MAP,
    "pimoroni_inky_frame_7_3_spectra": OLD_INKY_FRAME_MAP,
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
    # The new maps are the presets' own from here on; nothing to put back.
    pass

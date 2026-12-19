"""frames: what a frame says of its sound outputs (docs/audio.md)

Revision ID: c9e4a2f7b1d3
Revises: b4d9f2a6e8c1
Create Date: 2026-12-19 12:00:00.000000

A Linux frame lists the outputs it can sound through (HDMI, the headphone
jack, a HAT, a USB card) and where each kind of sound goes now, in a
`sound:outputs` log line: the row keeps the last one, `{outputs, route, at}`,
for the settings' output pickers. A report, not a setting: the volume, the
mute and the choice of output are `device_config`'s like every device setting.
"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = 'c9e4a2f7b1d3'
down_revision = 'b4d9f2a6e8c1'
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table('frame', schema=None) as batch_op:
        batch_op.add_column(sa.Column('sound', sa.JSON(), nullable=True))


def downgrade():
    with op.batch_alter_table('frame', schema=None) as batch_op:
        batch_op.drop_column('sound')

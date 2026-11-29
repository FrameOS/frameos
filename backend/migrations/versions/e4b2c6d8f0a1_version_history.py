"""version_history: which FrameOS releases have run on this database

Revision ID: e4b2c6d8f0a1
Revises: d1b5e7a9c3f2
Create Date: 2026-11-29 21:00:00.000000

Required upgrade stops (docs/upgrade-stops.md): a release refuses to start on
a database whose last release is below a stop of the `backend` component it
is past. migrations/env.py adds a row for the running release after every
`alembic upgrade`; a database with no rows comes from before this table.
"""
from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = 'e4b2c6d8f0a1'
down_revision = 'd1b5e7a9c3f2'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'version_history',
        sa.Column('id', sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column('version', sa.String(length=64), nullable=False),
        sa.Column('started_at', sa.DateTime(), nullable=False),
    )


def downgrade():
    op.drop_table('version_history')

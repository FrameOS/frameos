"""frame_link, frame_claim_token, frame.linked: the backend as a provider

Revision ID: d7a1c5e9f3b2
Revises: c9e4a2f7b1d3
Create Date: 2026-12-29 12:00:00.000000

A frame may enroll with this backend the way it enrolls with FrameOS Cloud
and hold a management WebSocket to it (docs/convergence-todo.md item 7).
"""
from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision = 'd7a1c5e9f3b2'
down_revision = 'c9e4a2f7b1d3'
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        'frame_link',
        sa.Column('frame_id', sa.Integer(), sa.ForeignKey('frame.id'), primary_key=True, autoincrement=False),
        sa.Column('project_id', sa.Integer(), sa.ForeignKey('project.id'), nullable=False),
        sa.Column('public_key', sa.String(length=64), nullable=False),
        sa.Column('token_hash', sa.String(length=64), nullable=False, unique=True),
        sa.Column('scope', sa.Text(), nullable=False),
        sa.Column('frameos_version', sa.String(length=64), nullable=True),
        sa.Column('hardware', sa.JSON(), nullable=True),
        sa.Column('scenes_checksum', sa.String(length=128), nullable=True),
        sa.Column('assigned_checksum', sa.String(length=128), nullable=True),
        sa.Column('acked_settings', sa.JSON(), nullable=True),
        sa.Column('acked_schedule', sa.JSON(), nullable=True),
        sa.Column('last_state', sa.JSON(), nullable=True),
        sa.Column('connected_at', sa.DateTime(), nullable=True),
        sa.Column('last_seen_at', sa.DateTime(), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
    )
    op.create_index('ix_frame_link_project_id', 'frame_link', ['project_id'])
    op.create_table(
        'frame_claim_token',
        sa.Column('id', sa.String(length=36), primary_key=True),
        sa.Column('project_id', sa.Integer(), sa.ForeignKey('project.id'), nullable=False),
        sa.Column('token_hash', sa.String(length=64), nullable=False, unique=True),
        sa.Column('name', sa.String(length=256), nullable=True),
        sa.Column('created_at', sa.DateTime(), nullable=False),
        sa.Column('expires_at', sa.DateTime(), nullable=False),
        sa.Column('used_at', sa.DateTime(), nullable=True),
        sa.Column('frame_id', sa.Integer(), nullable=True),
    )
    op.create_index('ix_frame_claim_token_project_id', 'frame_claim_token', ['project_id'])
    with op.batch_alter_table('frame', schema=None) as batch_op:
        batch_op.add_column(sa.Column('linked', sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade():
    with op.batch_alter_table('frame', schema=None) as batch_op:
        batch_op.drop_column('linked')
    op.drop_table('frame_claim_token')
    op.drop_table('frame_link')

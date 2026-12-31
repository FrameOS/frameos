"""A frame that speaks the cloud's protocol to this backend
(docs/cloud-frames.md; docs/convergence-todo.md item 7).

`frame_link` is the device half of a frame row: the key it enrolled with, the
bearer it dials the management WebSocket with, and what it last said of
itself. `frame.linked` is the flag the rest of the backend and the SPA read.
`frame_claim_token` is what a frame trades for a link, once.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, ForeignKey, Integer, String, Text
from sqlalchemy.dialects.sqlite import JSON
from sqlalchemy.orm import mapped_column

from app.database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


class FrameLink(Base):
    __tablename__ = "frame_link"

    frame_id = mapped_column(ForeignKey("frame.id"), primary_key=True, autoincrement=False)
    project_id = mapped_column(ForeignKey("project.id"), nullable=False, index=True)
    # Raw Ed25519 public key, base64: the hub's challenge is checked with it.
    public_key = mapped_column(String(64), nullable=False)
    # sha256 of the bearer; the token itself is only ever in the enroll answer.
    token_hash = mapped_column(String(64), nullable=False, unique=True)
    scope = mapped_column(Text, nullable=False)
    frameos_version = mapped_column(String(64), nullable=True)
    hardware = mapped_column(JSON, nullable=True)
    # What the frame reports holding, and what the last deploy gave it.
    scenes_checksum = mapped_column(String(128), nullable=True)
    assigned_checksum = mapped_column(String(128), nullable=True)
    # The set_settings values (and the schedule) the frame acked: a deploy
    # sends what differs, because some keys restart the runtime.
    acked_settings = mapped_column(JSON, nullable=True)
    acked_schedule = mapped_column(JSON, nullable=True)
    last_state = mapped_column(JSON, nullable=True)
    connected_at = mapped_column(DateTime, nullable=True)
    last_seen_at = mapped_column(DateTime, nullable=True)
    created_at = mapped_column(DateTime, nullable=False, default=_utcnow)


class FrameClaimToken(Base):
    __tablename__ = "frame_claim_token"

    id = mapped_column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    project_id = mapped_column(ForeignKey("project.id"), nullable=False, index=True)
    token_hash = mapped_column(String(64), nullable=False, unique=True)
    name = mapped_column(String(256), nullable=True)
    created_at = mapped_column(DateTime, nullable=False, default=_utcnow)
    expires_at = mapped_column(DateTime, nullable=False)
    used_at = mapped_column(DateTime, nullable=True)
    # Which frame it made, so the same device may repeat a lost answer.
    frame_id = mapped_column(Integer, nullable=True)

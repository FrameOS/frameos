"""Which FrameOS releases have run on this database (docs/upgrade-stops.md
"The backend's database").

One row per release, added when that release migrates the database at start
(migrations/env.py, app/utils/backend_version_history.py). The newest row is
what a required stop of the `backend` component is checked against: a
release refuses to start on a database whose last release is below a stop
it is past. A database with no rows comes from before this table existed.
"""
from __future__ import annotations

import datetime

from sqlalchemy import DateTime, Integer, String
from sqlalchemy.orm import Mapped, mapped_column

from app.database import Base

__all__ = ["VersionHistory"]


def _utcnow() -> datetime.datetime:
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


class VersionHistory(Base):
    __tablename__ = "version_history"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    version: Mapped[str] = mapped_column(String(64), nullable=False)
    started_at: Mapped[datetime.datetime] = mapped_column(DateTime, nullable=False, default=_utcnow)

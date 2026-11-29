"""The backend's own required upgrade stops (docs/upgrade-stops.md "The
backend's database").

A self-hosted backend is upgraded by whoever runs it: `frameos/frameos:latest`
under Watchtower, a Home Assistant add-on update, a `docker pull` after a
year. Nothing can stop the image from being pulled, so the release checks
the database it is about to migrate instead. migrations/env.py calls
`check_database_upgrade_stops` before `alembic upgrade` touches anything and
`record_running_version` after it finished, in the same transaction:

- the newest `version_history` row is the release that last ran here; a
  database with tables and no row comes from before the table and counts as
  older than every stop (0.0.0); an empty database has no past at all;
- a stop of the `backend` component strictly between that release and this
  one means this release refuses to start, saying which release to run
  first, and migrates nothing.

FRAMEOS_SKIP_UPGRADE_STOPS=1 starts it anyway, for someone restoring a
backup who knows better. The table checked is the one this release was
built with: a stop always comes with (or before) the release that drops what
it migrated, so the release past it knows it.
"""
from __future__ import annotations

import datetime
import logging
import os
from typing import Optional

from sqlalchemy import inspect, text
from sqlalchemy.engine import Connection

from app.utils.upgrade_stops import (
    BEFORE_ANY_RELEASE,
    UpgradeStop,
    normalize_version,
    upgrade_stops_between,
)
from app.utils.versions import current_frameos_version

SKIP_ENV = "FRAMEOS_SKIP_UPGRADE_STOPS"
TABLE = "version_history"

logger = logging.getLogger(__name__)


class UpgradeStopRequired(RuntimeError):
    """This release may not migrate this database yet; the message says why
    and what to run first."""


def last_recorded_version(connection: Connection) -> Optional[str]:
    """The release that last ran on this database: its newest
    `version_history` row; BEFORE_ANY_RELEASE for a database from before the
    table (or with no row yet); None for an empty database."""
    tables = set(inspect(connection).get_table_names())
    if not tables:
        return None
    if TABLE not in tables:
        return BEFORE_ANY_RELEASE
    row = connection.execute(text(f"SELECT version FROM {TABLE} ORDER BY id DESC LIMIT 1")).first()
    if row is None:
        return BEFORE_ANY_RELEASE
    return normalize_version(row[0]) or BEFORE_ANY_RELEASE


def upgrade_stop_problem(
    last_version: Optional[str], current_version: Optional[str], stops: Optional[list[UpgradeStop]] = None
) -> Optional[str]:
    """Why `current_version` may not migrate a database `last_version` last
    ran on, with what to run first, or None when it may."""
    if last_version is None or normalize_version(current_version) is None:
        return None
    between = upgrade_stops_between(last_version, current_version, "backend", stops)
    if not between:
        return None
    first = between[0]
    current = normalize_version(current_version)
    origin = (
        "an older FrameOS release"
        if last_version == BEFORE_ANY_RELEASE
        else f"FrameOS {last_version}"
    )
    lines = [
        f"This database was last used by {origin}. FrameOS {first['version']} has to run on it "
        f"before FrameOS {current} can."
    ]
    if first["reason"].strip():
        lines.append(first["reason"].strip())
    lines.append(
        f"Start FrameOS {first['version']} once (the Docker image frameos/frameos:{first['version']}, "
        f"or that version of the Home Assistant add-on), wait until it has started, then start "
        f"FrameOS {current} again."
    )
    if len(between) > 1:
        rest = ", ".join(stop["version"] for stop in between[1:])
        lines.append(f"After it, these releases have to run in turn too: {rest}.")
    lines.append(
        f"Nothing was changed. To start anyway, set {SKIP_ENV}=1 (the database may not survive it; "
        "docs/upgrade-stops.md)."
    )
    return " ".join(lines)


def check_database_upgrade_stops(
    connection: Connection,
    current_version: Optional[str] = None,
    stops: Optional[list[UpgradeStop]] = None,
) -> None:
    """Raise UpgradeStopRequired when this release may not migrate the
    database `connection` reads. Reads only."""
    current = current_version if current_version is not None else current_frameos_version()
    problem = upgrade_stop_problem(last_recorded_version(connection), current, stops)
    if problem is None:
        return
    if os.environ.get(SKIP_ENV, "").strip() in ("1", "true", "yes"):
        logger.warning("%s set: starting past a required upgrade stop. %s", SKIP_ENV, problem)
        return
    raise UpgradeStopRequired(problem)


def record_running_version(connection: Connection, current_version: Optional[str] = None) -> bool:
    """Add a `version_history` row for this release unless it is already the
    newest one. Returns whether a row was added. A database without the table
    (an `alembic upgrade` to an older revision) records nothing."""
    current = normalize_version(current_version if current_version is not None else current_frameos_version())
    if current is None or TABLE not in set(inspect(connection).get_table_names()):
        return False
    row = connection.execute(text(f"SELECT version FROM {TABLE} ORDER BY id DESC LIMIT 1")).first()
    if row is not None and normalize_version(row[0]) == current:
        return False
    connection.execute(
        text(f"INSERT INTO {TABLE} (version, started_at) VALUES (:version, :started_at)"),
        {
            "version": current,
            "started_at": datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None),
        },
    )
    return True

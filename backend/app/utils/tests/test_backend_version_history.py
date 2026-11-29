"""The backend's own required upgrade stops (docs/upgrade-stops.md "The
backend's database"): migrations/env.py refuses a database whose last
release is below a `backend` stop, and records every release that ran."""
from __future__ import annotations

import json
import os
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text

from app.utils.backend_version_history import (
    SKIP_ENV,
    UpgradeStopRequired,
    check_database_upgrade_stops,
    last_recorded_version,
    record_running_version,
    upgrade_stop_problem,
)
from app.utils.upgrade_stops import BEFORE_ANY_RELEASE, parse_upgrade_stops

BACKEND = Path(__file__).resolve().parents[3]
STOPS = parse_upgrade_stops({
    "stops": [
        {"version": "2026.12.1", "components": ["backend"], "reason": "Converts stored scenes."},
        {"version": "2027.1.2", "components": ["backend"], "reason": "Second."},
        {"version": "2027.1.5", "components": ["linux"], "reason": "Not the backend's."},
    ]
})


def _engine(directory: Path, *statements: str):
    directory.mkdir(parents=True, exist_ok=True)
    engine = create_engine(f"sqlite:///{directory / 'frameos.db'}")
    with engine.begin() as connection:
        for statement in statements:
            connection.execute(text(statement))
    return engine


HISTORY = "CREATE TABLE version_history (id INTEGER PRIMARY KEY AUTOINCREMENT, version VARCHAR(64) NOT NULL, started_at DATETIME NOT NULL)"


def test_last_recorded_version(tmp_path):
    with _engine(tmp_path).connect() as connection:
        assert last_recorded_version(connection) is None  # an empty database has no past
    with _engine(tmp_path / "old", "CREATE TABLE frame (id INTEGER)").connect() as connection:
        assert last_recorded_version(connection) == BEFORE_ANY_RELEASE  # from before the table
    engine = _engine(
        tmp_path / "history",
        HISTORY,
        "INSERT INTO version_history (version, started_at) VALUES ('2026.11.17', '2026-11-29')",
        "INSERT INTO version_history (version, started_at) VALUES ('v2026.12.1+abc', '2026-12-02')",
    )
    with engine.connect() as connection:
        assert last_recorded_version(connection) == "2026.12.1"


def test_problem_names_the_stop_and_what_to_run():
    assert upgrade_stop_problem(None, "2027.2.1", STOPS) is None  # a fresh install
    assert upgrade_stop_problem("2026.12.1", "2027.1.1", STOPS) is None  # on the stop
    assert upgrade_stop_problem("2026.11.20", "2026.12.1", STOPS) is None  # the stop itself
    assert upgrade_stop_problem("2026.11.20", "dev", STOPS) is None  # not a release

    problem = upgrade_stop_problem("2026.11.20", "2027.1.1", STOPS)
    assert problem is not None
    assert problem.startswith(
        "This database was last used by FrameOS 2026.11.20. FrameOS 2026.12.1 has to run on it before FrameOS 2027.1.1 can. "
        "Converts stored scenes. Start FrameOS 2026.12.1 once (the Docker image frameos/frameos:2026.12.1, "
    )
    assert "After it" not in problem
    assert f"{SKIP_ENV}=1" in problem

    older = upgrade_stop_problem(BEFORE_ANY_RELEASE, "2027.2.1", STOPS)
    assert older.startswith("This database was last used by an older FrameOS release. FrameOS 2026.12.1 ")
    assert "After it, these releases have to run in turn too: 2027.1.2." in older


def test_check_refuses_reads_only_and_can_be_skipped(tmp_path, monkeypatch):
    engine = _engine(tmp_path, HISTORY, "INSERT INTO version_history (version, started_at) VALUES ('2026.11.20', '2026-11-29')")
    monkeypatch.delenv(SKIP_ENV, raising=False)
    with engine.connect() as connection:
        with pytest.raises(UpgradeStopRequired):
            check_database_upgrade_stops(connection, "2027.1.1", STOPS)
        check_database_upgrade_stops(connection, "2026.12.1", STOPS)
    monkeypatch.setenv(SKIP_ENV, "1")
    with engine.connect() as connection:
        check_database_upgrade_stops(connection, "2027.1.1", STOPS)
        assert connection.execute(text("SELECT count(*) FROM version_history")).scalar() == 1


def test_record_adds_a_row_per_release(tmp_path):
    engine = _engine(tmp_path, HISTORY)
    with engine.connect() as connection:
        assert record_running_version(connection, "2026.12.1") is True
        assert record_running_version(connection, "v2026.12.1+abc") is False
        assert record_running_version(connection, "2027.1.1") is True
        assert record_running_version(connection, "dev") is False
        connection.commit()
        rows = connection.execute(text("SELECT version FROM version_history ORDER BY id")).scalars().all()
    assert rows == ["2026.12.1", "2027.1.1"]
    with _engine(tmp_path / "none", "CREATE TABLE frame (id INTEGER)").connect() as connection:
        assert record_running_version(connection, "2026.12.1") is False


# `alembic upgrade head` as the Docker entrypoint runs it, with a stop put in
# the table the release was built with.
DRIVER = """
import json, sys
import app.utils.upgrade_stops as stops
stops.UPGRADE_STOPS = json.loads(sys.argv[1])
import app.utils.versions as versions
versions.current_frameos_version = lambda: sys.argv[2]
from alembic.config import main
main(argv=["upgrade", "head"])
"""


def _upgrade(database: Path, current: str, stops: list, **env: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-c", DRIVER, json.dumps(stops), current],
        cwd=BACKEND,
        env={
            **{key: value for key, value in os.environ.items() if key != SKIP_ENV},
            "DATABASE_URL": f"sqlite:///{database}",
            "SECRET_KEY": "test",
            **env,
        },
        capture_output=True,
        text=True,
        timeout=120,
    )


def _history(database: Path) -> list[str]:
    with sqlite3.connect(database) as connection:
        return [row[0] for row in connection.execute("SELECT version FROM version_history ORDER BY id")]


def test_alembic_upgrade_refuses_past_a_stop_and_records_each_release(tmp_path):
    database = tmp_path / "frameos.db"
    stops = [{"version": "2026.12.1", "components": ["backend"], "reason": "Converts stored scenes."}]

    fresh = _upgrade(database, "2026.11.20", stops)
    assert fresh.returncode == 0, fresh.stderr
    assert _history(database) == ["2026.11.20"]

    refused = _upgrade(database, "2027.1.1", stops)
    assert refused.returncode != 0
    assert "FrameOS cannot start on this database yet. This database was last used by FrameOS 2026.11.20." in refused.stderr
    assert _history(database) == ["2026.11.20"]

    on_stop = _upgrade(database, "2026.12.1", stops)
    assert on_stop.returncode == 0, on_stop.stderr
    past = _upgrade(database, "2027.1.1", stops)
    assert past.returncode == 0, past.stderr
    assert _history(database) == ["2026.11.20", "2026.12.1", "2027.1.1"]

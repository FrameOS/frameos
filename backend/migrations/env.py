# migrations/env.py
from logging.config import fileConfig

from sqlalchemy import engine_from_config, pool
from alembic import context

# Import your Base from the FastAPI application
from app.database import Base
from app.models import *  # noqa
from app.config import config as app_config
from app.utils.backend_version_history import (
    UpgradeStopRequired,
    check_database_upgrade_stops,
    record_running_version,
)

# this is the Alembic Config object, which provides
# access to the values within the .ini file in use.
config = context.config

# Interpret the config file for Python logging.
fileConfig(config.config_file_name)

# Set your DB URL from environment or alembic.ini
config.set_main_option("sqlalchemy.url", app_config.DATABASE_URL)

target_metadata = Base.metadata

def run_migrations_offline():
    """Run migrations in 'offline' mode."""
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )

    with context.begin_transaction():
        context.run_migrations()

def alembic_command():
    """The alembic command running ("upgrade", "revision", ...), or None
    when alembic is driven from code."""
    cmd = getattr(getattr(config, "cmd_opts", None), "cmd", None)
    if isinstance(cmd, tuple) and cmd and callable(cmd[0]):
        return cmd[0].__name__
    return None


def run_migrations_online():
    """Run migrations in 'online' mode."""
    connectable = engine_from_config(
        config.get_section(config.config_ini_section),
        prefix='sqlalchemy.',
        poolclass=pool.NullPool,
    )

    # Required upgrade stops (docs/upgrade-stops.md "The backend's
    # database"): a release past a stop of the `backend` component refuses a
    # database whose last release is below it, before anything is migrated,
    # and every upgrade records the release that ran it.
    upgrading = alembic_command() in ("upgrade", None)
    if upgrading:
        with connectable.connect() as connection:
            try:
                check_database_upgrade_stops(connection)
            except UpgradeStopRequired as error:
                raise SystemExit(f"FrameOS cannot start on this database yet. {error}") from None

    with connectable.connect() as connection:
        context.configure(
            connection=connection,
            target_metadata=target_metadata
        )

        with context.begin_transaction():
            context.run_migrations()

        if upgrading:
            # After the migrations' own transactions (SQLite runs one per
            # migration), in one of its own: commit as you go.
            record_running_version(connection)
            connection.commit()

if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
